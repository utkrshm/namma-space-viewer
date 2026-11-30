// First-person fly controls: WASD move in the horizontal plane, E/Q up/down, arrow keys turn
// left/right and look up/down, mouse to look (click the view to capture the mouse, Esc to
// release it; touch and pen drag to look), wheel to step forward/back, Shift for faster movement. Speeds are in camera heights per
// second (one camera height ≈ 1.5 m). Moves go through `walk` (walk mode: stay on the floor),
// else `area` (stay inside the building), else the camera moves freely.

import * as THREE from "three";
import type { WalkableArea } from "./walkable";

const MOVE_SPEED = 1.3;
const FAST_MULTIPLIER = 3;
const LOOK_SPEED = 0.0032; // radians per pixel of touch/pen drag
const MOUSE_LOOK_SPEED = 0.0022; // radians per pixel of captured mouse movement
const KEY_TURN_SPEED = THREE.MathUtils.degToRad(90); // radians per second while an arrow is held
const WHEEL_STEP = 0.0016; // camera heights per wheel delta unit
const RESPONSE = 14; // higher = snappier velocity changes
const MAX_PITCH = THREE.MathUtils.degToRad(88);
const DRAG_THRESHOLD = 4; // pixels before a press counts as a look-drag (clicks stay clicks)

const MOVE_KEYS: Record<string, [number, number, number]> = {
  KeyW: [0, 0, 1],
  KeyS: [0, 0, -1],
  KeyA: [-1, 0, 0],
  KeyD: [1, 0, 0],
  KeyE: [0, 1, 0],
  KeyQ: [0, -1, 0],
};

// [turn right, look up] per key, scaled by KEY_TURN_SPEED.
const TURN_KEYS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};

/** Decides where the camera ends up when it tries to move to `target` (it edits `position`). */
export interface Mover {
  move(position: THREE.Vector3, target: THREE.Vector3): void;
}

export class FlyControls {
  /** When false, input is still observed (to report it) but the camera is not moved. */
  enabled = true;
  /** Called on any navigation input, before it is applied. */
  onInput: () => void = () => {};
  /** Where the camera may go; null lets it fly anywhere. */
  area: WalkableArea | null = null;
  /** Walk mode: when set, replaces `area` and decides every move (floor, obstacles). */
  walk: Mover | null = null;

  private yaw = 0;
  private pitch = 0;
  private readonly held = new Set<string>();
  private fast = false;
  private readonly velocity = new THREE.Vector3();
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
    document.addEventListener("mousemove", this.mouseLook);
    document.addEventListener("pointerlockchange", () => {
      this.element.classList.toggle("mouse-look", this.mouseCaptured);
    });
  }

  /** Take yaw/pitch from the camera's current orientation (roll is dropped). */
  syncFromCamera(): void {
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
    this.yaw = euler.y;
    this.pitch = THREE.MathUtils.clamp(euler.x, -MAX_PITCH, MAX_PITCH);
    this.velocity.set(0, 0, 0);
    this.applyOrientation();
  }

  get heading(): number {
    return this.yaw;
  }

  update(deltaTime: number): void {
    if (!this.enabled) return;

    let turn = 0;
    let tilt = 0;
    for (const code of this.held) {
      const keys = TURN_KEYS[code];
      if (keys) {
        turn += keys[0];
        tilt += keys[1];
      }
    }
    if (turn !== 0 || tilt !== 0) {
      const step = KEY_TURN_SPEED * deltaTime;
      this.yaw -= turn * step;
      this.pitch = THREE.MathUtils.clamp(this.pitch + tilt * step, -MAX_PITCH, MAX_PITCH);
      this.applyOrientation();
    }

    const input = new THREE.Vector3();
    for (const code of this.held) {
      const move = MOVE_KEYS[code];
      if (move) input.add(new THREE.Vector3(...move));
    }
    if (input.lengthSq() > 1) input.normalize();

    const speed = MOVE_SPEED * (this.fast ? FAST_MULTIPLIER : 1);
    const forward = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    const right = new THREE.Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const target = new THREE.Vector3()
      .addScaledVector(right, input.x)
      .addScaledVector(forward, input.z)
      .add(new THREE.Vector3(0, input.y, 0))
      .multiplyScalar(speed);

    this.velocity.lerp(target, 1 - Math.exp(-RESPONSE * deltaTime));
    this.moveBy(this.velocity.clone().multiplyScalar(deltaTime));
  }

  private moveBy(offset: THREE.Vector3): void {
    if (offset.lengthSq() === 0) return;
    const target = this.camera.position.clone().add(offset);
    if (this.walk) this.walk.move(this.camera.position, target);
    else if (this.area) this.area.move(this.camera.position, target);
    else this.camera.position.copy(target);
  }

  private get mouseCaptured(): boolean {
    return document.pointerLockElement === this.element;
  }

  private look(dx: number, dy: number, speed: number): void {
    this.onInput();
    if (!this.enabled) return;

    this.yaw -= dx * speed;
    this.pitch = THREE.MathUtils.clamp(this.pitch - dy * speed, -MAX_PITCH, MAX_PITCH);
    this.applyOrientation();
  }

  private applyOrientation(): void {
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, "YXZ"));
  }

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (isTyping(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    this.fast = event.shiftKey;
    if (!(event.code in MOVE_KEYS) && !(event.code in TURN_KEYS)) return;

    event.preventDefault();
    if (!this.held.has(event.code)) this.onInput();
    this.held.add(event.code);
  };

  private readonly keyUp = (event: KeyboardEvent): void => {
    this.fast = event.shiftKey;
    this.held.delete(event.code);
  };

  private readonly mouseLook = (event: MouseEvent): void => {
    if (!this.mouseCaptured || (event.movementX === 0 && event.movementY === 0)) return;
    this.look(event.movementX, event.movementY, MOUSE_LOOK_SPEED);
  };

  private readonly pointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.dragging) return;
    // A mouse click captures the mouse for looking around; touch and pen drag instead.
    if (event.pointerType === "mouse") {
      if (!this.mouseCaptured) void this.element.requestPointerLock();
      return;
    }
    this.dragging = { id: event.pointerId, x: event.clientX, y: event.clientY, started: false };
    this.element.setPointerCapture(event.pointerId);
  };

  private readonly pointerMove = (event: PointerEvent): void => {
    if (!this.dragging || event.pointerId !== this.dragging.id) return;
    const dx = event.clientX - this.dragging.x;
    const dy = event.clientY - this.dragging.y;
    if (dx === 0 && dy === 0) return;
    if (!this.dragging.started) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      this.dragging.started = true;
      this.element.classList.add("dragging");
    }

    this.dragging.x = event.clientX;
    this.dragging.y = event.clientY;
    this.look(dx, dy, LOOK_SPEED);
  };

  private readonly pointerUp = (event: PointerEvent): void => {
    if (!this.dragging || event.pointerId !== this.dragging.id) return;
    this.dragging = null;
    this.element.classList.remove("dragging");
  };

  private readonly wheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.onInput();
    if (!this.enabled) return;

    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const step = THREE.MathUtils.clamp(-event.deltaY * WHEEL_STEP, -0.5, 0.5);
    this.moveBy(forward.multiplyScalar(step));
  };
}

function isTyping(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  return !!target && (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName));
}
