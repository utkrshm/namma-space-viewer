// Free-fly camera controls, modelled on the captures.studio showcase viewer ("fly" mode of its
// camera-controls setup), measured on https://www.captures.studio/showcase/CoQICzAJ2MCmAoVxa91t:
//
//   - Drag (mouse, touch or pen) to look around: the view turns the way the pointer moves
//     (drag right = look right, drag down = look down). A drag across the full height of the
//     view turns the camera by one full turn (2π · pixels / view height), as camera-controls does.
//   - Click (a press that does not drag) to look with the mouse: the pointer is locked and every
//     mouse move turns the view, no button held. Click again to get the pointer back. A click
//     that something else uses (a label, the + mode, closing a menu) does not start it.
//   - W / S move forward / back, A / D sideways, Q / E straight up / down; Shift moves 2.5×
//     faster. Unlike captures.studio, forward / back stay level whatever the view's pitch (the
//     user's request): only Q / E change the height, so looking down and pressing W does not
//     dive into the floor or furniture. The wheel steps level too.
//     The arrow keys move like W A S D: ↑ / ↓ forward / back, ← / → sideways.
//   - The mouse wheel steps a fixed distance forward / back per wheel event, whatever its size.
//   - Every move and turn eases in and out: the camera follows its goal with a critically damped
//     spring (smooth time 0.1 s, 0.05 s while dragging), so it settles about 0.2 s after input stops.
//   - The on-screen joystick (src/ui/joystick.ts) gives forward / sideways input like W A S D.
//
// Units: viewer space (y up). Speeds are in camera heights per second (one camera height is
// about 1.5 m). Collision: every step of the goal and of the camera is passed through `area`.

import * as THREE from "three";
import { smoothDamp } from "./easing";
import type { Boundary } from "./walkable";

const MOVE_SPEED = 1.3;
const FAST_MULTIPLIER = 2.5;
const DRAG_TURN = 2 * Math.PI; // radians per view height of drag
/** Radians per view height of mouse movement while the pointer is locked (gentler than a drag). */
const LOOK_TURN = Math.PI;
const WHEEL_STEP = 0.06; // camera heights per wheel event
const SMOOTH_TIME = 0.1;
const DRAG_SMOOTH_TIME = 0.05;
const MAX_PITCH = THREE.MathUtils.degToRad(88);
const CLICK_SLOP = 4; // pixels a press may move and still count as a click (no turn yet)

/** Keys and their [right, up, forward] direction in camera terms. */
const MOVE_KEYS: Record<string, [number, number, number]> = {
  KeyW: [0, 0, 1],
  KeyS: [0, 0, -1],
  ArrowUp: [0, 0, 1],
  ArrowDown: [0, 0, -1],
  KeyA: [-1, 0, 0],
  KeyD: [1, 0, 0],
  ArrowLeft: [-1, 0, 0],
  ArrowRight: [1, 0, 0],
  KeyQ: [0, 1, 0],
  KeyE: [0, -1, 0],
};

export class FlyControls {
  /** When false, input is still observed (to report it) but the camera is not moved. */
  enabled = true;
  /** Called on any navigation input, before it is applied. */
  onInput: () => void = () => {};
  /** Keeps free fly out of walls (mesh) or inside the building (outline); null = unconstrained. */
  area: Boundary | null = null;
  /** When it returns true a press on the view does not turn the camera (an edit mode wants clicks). */
  blockDrag: () => boolean = () => false;
  /** Asked just after a click on the view: true when the click was used (a label, closing a menu). */
  clickTaken: () => boolean = () => false;

  private yaw = 0;
  private pitch = 0;
  private goalYaw = 0;
  private goalPitch = 0;
  private readonly goal = new THREE.Vector3();
  private readonly velocity = { yaw: { v: 0 }, pitch: { v: 0 }, x: { v: 0 }, y: { v: 0 }, z: { v: 0 } };
  private readonly held = new Set<string>();
  private fast = false;
  private stick = { forward: 0, right: 0 };
  private dragging: { id: number; x: number; y: number; started: boolean } | null = null;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    private readonly element: HTMLElement,
  ) {
    element.addEventListener("pointerdown", this.pointerDown);
    element.addEventListener("pointermove", this.pointerMove);
    element.addEventListener("pointerup", this.pointerUp);
    element.addEventListener("pointercancel", this.pointerUp);
    element.addEventListener("wheel", this.wheel, { passive: false });
    window.addEventListener("keydown", this.keyDown);
    window.addEventListener("keyup", this.keyUp);
    window.addEventListener("blur", () => this.held.clear());
    document.addEventListener("mousemove", this.lookMove);
    document.addEventListener("pointerlockchange", () => document.body.classList.toggle("looking", this.looking));
  }

  /** True while the pointer is locked and the mouse turns the view. */
  get looking(): boolean {
    return document.pointerLockElement === this.element;
  }

  /** Lock the pointer so the mouse turns the view, or give it back. */
  setLooking(on: boolean): void {
    if (on === this.looking) return;
    if (on) void Promise.resolve(this.element.requestPointerLock()).catch(() => {});
    else document.exitPointerLock();
  }

  /**
   * Take position, yaw and pitch from the camera (roll is dropped) and stop any easing. A camera
   * that was placed by something else (a fly-to, a walk, the path) and overlaps a wall or a piece
   * of furniture is pushed out first.
   */
  syncFromCamera(): void {
    if (this.area) this.area.move(this.camera.position, this.camera.position.clone());
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
    this.yaw = this.goalYaw = euler.y;
    this.pitch = this.goalPitch = THREE.MathUtils.clamp(euler.x, -MAX_PITCH, MAX_PITCH);
    this.goal.copy(this.camera.position);
    for (const v of Object.values(this.velocity)) v.v = 0;
    this.applyOrientation();
  }

  get heading(): number {
    return this.yaw;
  }

  /** True while a pointer drag is turning the camera. */
  get isDragging(): boolean {
    return this.dragging?.started ?? false;
  }

  /** Joystick input, each in [-1, 1] (forward, right). */
  setStick(forward: number, right: number): void {
    const moving = forward !== 0 || right !== 0;
    if (moving && this.stick.forward === 0 && this.stick.right === 0) this.onInput();
    this.stick = { forward, right };
  }

  update(deltaTime: number): void {
    if (!this.enabled || deltaTime <= 0) return;

    // Moving: the goal moves at a constant speed; the camera eases toward it.
    const input = new THREE.Vector3(this.stick.right, 0, this.stick.forward);
    for (const code of this.held) {
      const move = MOVE_KEYS[code];
      if (move) input.add(new THREE.Vector3(...move));
    }
    if (input.lengthSq() > 1) input.normalize();
    if (input.lengthSq() > 0) {
      const speed = MOVE_SPEED * (this.fast ? FAST_MULTIPLIER : 1) * deltaTime;
      this.moveGoal(this.direction(input).multiplyScalar(speed));
    }

    const smooth = this.isDragging ? DRAG_SMOOTH_TIME : SMOOTH_TIME;
    this.yaw = smoothDamp(this.yaw, this.goalYaw, this.velocity.yaw, smooth, deltaTime);
    this.pitch = smoothDamp(this.pitch, this.goalPitch, this.velocity.pitch, smooth, deltaTime);
    this.applyOrientation();

    const next = new THREE.Vector3(
      smoothDamp(this.camera.position.x, this.goal.x, this.velocity.x, SMOOTH_TIME, deltaTime),
      smoothDamp(this.camera.position.y, this.goal.y, this.velocity.y, SMOOTH_TIME, deltaTime),
      smoothDamp(this.camera.position.z, this.goal.z, this.velocity.z, SMOOTH_TIME, deltaTime),
    );
    if (next.distanceToSquared(this.camera.position) === 0) return;
    if (this.area) this.area.move(this.camera.position, next);
    else this.camera.position.copy(next);
  }

  /** World offset for an input in camera terms: forward is level (the heading only, no pitch). */
  private direction(input: THREE.Vector3): THREE.Vector3 {
    const forward = new THREE.Vector3(-Math.sin(this.goalYaw), 0, -Math.cos(this.goalYaw));
    const right = new THREE.Vector3(Math.cos(this.goalYaw), 0, -Math.sin(this.goalYaw));
    return new THREE.Vector3().addScaledVector(right, input.x).addScaledVector(forward, input.z).add(new THREE.Vector3(0, input.y, 0));
  }

  private moveGoal(offset: THREE.Vector3): void {
    const target = this.goal.clone().add(offset);
    if (this.area) this.area.move(this.goal, target);
    else this.goal.copy(target);
  }

  private applyOrientation(): void {
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, "YXZ"));
  }

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (isTyping(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    this.fast = event.shiftKey;
    if (!(event.code in MOVE_KEYS)) return;

    event.preventDefault();
    if (!this.held.has(event.code)) this.onInput();
    if (!this.held.has(event.code) && this.enabled && this.held.size === 0) this.syncGoalToCamera();
    this.held.add(event.code);
  };

  private readonly keyUp = (event: KeyboardEvent): void => {
    this.fast = event.shiftKey;
    this.held.delete(event.code);
  };

  /** Someone else may have moved the camera since the last input: start from where it is. */
  private syncGoalToCamera(): void {
    const settled = Math.abs(this.velocity.x.v) + Math.abs(this.velocity.y.v) + Math.abs(this.velocity.z.v) < 1e-4;
    if (settled && this.goal.distanceTo(this.camera.position) > 1e-3) this.syncFromCamera();
  }

  private readonly pointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.dragging || this.blockDrag()) return;
    this.dragging = { id: event.pointerId, x: event.clientX, y: event.clientY, started: false };
    // A locked pointer cannot be captured (and needs no capture).
    if (!this.looking) this.element.setPointerCapture(event.pointerId);
  };

  private readonly pointerMove = (event: PointerEvent): void => {
    const drag = this.dragging;
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (dx === 0 && dy === 0) return;
    if (!drag.started) {
      if (Math.hypot(dx, dy) < CLICK_SLOP) return;
      drag.started = true;
      this.element.classList.add("dragging");
      this.onInput();
      if (this.enabled) this.syncGoalToCamera();
    }

    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!this.enabled) return;
    const height = Math.max(this.element.clientHeight, 1);
    this.goalYaw -= (DRAG_TURN * dx) / height;
    this.goalPitch = THREE.MathUtils.clamp(this.goalPitch - (DRAG_TURN * dy) / height, -MAX_PITCH, MAX_PITCH);
  };

  private readonly pointerUp = (event: PointerEvent): void => {
    if (!this.dragging || event.pointerId !== this.dragging.id) return;
    const click = !this.dragging.started && event.pointerType === "mouse";
    this.dragging = null;
    this.element.classList.remove("dragging");
    // Decide after the other click handlers on the view (labels, the + mode) have run.
    if (click) window.setTimeout(() => this.toggleLooking(), 0);
  };

  private toggleLooking(): void {
    if (this.looking) this.setLooking(false);
    else if (!this.clickTaken() && !this.blockDrag()) this.setLooking(true);
  }

  /** Mouse movement while the pointer is locked: turn the view, no button needed. */
  private readonly lookMove = (event: MouseEvent): void => {
    if (!this.looking || (event.movementX === 0 && event.movementY === 0)) return;
    this.onInput();
    if (!this.enabled) return;
    if (!this.isDragging && Math.abs(this.velocity.yaw.v) + Math.abs(this.velocity.pitch.v) < 1e-4) this.syncGoalToCamera();
    const height = Math.max(this.element.clientHeight, 1);
    this.goalYaw -= (LOOK_TURN * event.movementX) / height;
    this.goalPitch = THREE.MathUtils.clamp(this.goalPitch - (LOOK_TURN * event.movementY) / height, -MAX_PITCH, MAX_PITCH);
  };

  private readonly wheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (event.deltaY === 0) return;
    this.onInput();
    if (!this.enabled) return;
    this.syncGoalToCamera();
    const step = event.deltaY < 0 ? WHEEL_STEP : -WHEEL_STEP;
    this.moveGoal(this.direction(new THREE.Vector3(0, 0, 1)).multiplyScalar(step));
  };
}

function isTyping(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  return !!target && (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName));
}
