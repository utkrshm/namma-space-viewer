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
//     dive into the floor or furniture. The wheel steps level too. On scenes whose floor is not
//     one plane (tiered seating, split levels: the boundary's `floorAt`), moves keep the
//     camera's height above the floor under it instead, so walking up or down the tiers climbs
//     or descends diagonally.
//     The arrow keys move like W A S D: ↑ / ↓ forward / back, ← / → sideways.
//   - The mouse wheel steps forward / back in proportion to how far it is turned: one notch of an
//     ordinary wheel (100 px) is WHEEL_STEP, and a single event never moves more than that, so
//     touchpads and smooth wheels that send many small events do not rush the camera along.
//   - Every move and turn eases in and out: the camera follows its goal with a critically damped
//     spring (smooth time 0.1 s, 0.05 s while dragging), so it settles about 0.2 s after input stops.
//   - The on-screen joystick (src/ui/joystick.ts) turns the view: left / right turns, up / down
//     looks up / down, faster the further the knob is pushed (a gentle curve near the centre).
//     The keys move meanwhile, so a mouse on the joystick can steer while the keyboard walks.
//   - Space (or J) jumps (this site's own): up about a metre and a little forward, under gravity. The feet
//     land on whatever is under them, a table or a bed as well as the floor, and the walker then
//     stands on it: W A S D walk on it, and stepping past its edge falls to the next surface
//     below. Back on the floor, free fly carries on as before. Q / E off the floor (in the air or
//     on something) hover: the camera rises or sinks and then holds its height, also past an
//     edge, until it comes down onto a surface (it then stands there) or hovers out over the
//     floor (free fly again). Needs the scene's mesh (a `GroundedBoundary`).
//
// Units: viewer space (y up). Speeds are in camera heights per second (one camera height is
// about 1.5 m). Collision: every step of the goal and of the camera is passed through `area`.

import * as THREE from "three";
import { smoothDamp } from "./easing";
import { isGrounded, type Boundary, type GroundedBoundary } from "./walkable";

const MOVE_SPEED = 1.3;
const FAST_MULTIPLIER = 2.5;
const DRAG_TURN = 2 * Math.PI; // radians per view height of drag
/** Radians per view height of mouse movement while the pointer is locked (gentler than a drag). */
const LOOK_TURN = Math.PI;
const WHEEL_STEP = 0.04; // camera heights per wheel notch (100 px of scroll), also the most per event
const WHEEL_NOTCH_PX = 100;
/** Turn speeds of the joystick at full push, radians per second. */
const STICK_YAW_SPEED = THREE.MathUtils.degToRad(120);
const STICK_PITCH_SPEED = THREE.MathUtils.degToRad(80);
const SMOOTH_TIME = 0.1;
const DRAG_SMOOTH_TIME = 0.05;
const MAX_PITCH = THREE.MathUtils.degToRad(88);
/**
 * Looking down stops this far below level, so there is always a little floor ahead of the feet
 * that the view cannot tip past (looking straight down at the floor is disorienting).
 */
const MIN_PITCH = -THREE.MathUtils.degToRad(70);
const CLICK_SLOP = 4; // pixels a press may move and still count as a click (no turn yet)

// Jumping, in metres and seconds (converted with the collider's units per metre).
const GRAVITY_M = 9.8;
/** Height of a jump's top above the take-off, metres: enough to land on a table or a counter. */
const JUMP_HEIGHT_M = 1.0;
/** Forward speed of a jump, metres per second: a jump carries about 1.4 m on level ground. */
const JUMP_FORWARD_M_S = 1.6;
/** Feet step up onto anything this much higher without a jump (a threshold, a rug), metres. */
const STEP_M = 0.1;
/** The eye stays this far above the feet while jumping and standing, metres. */
const EYE_MIN_M = 0.5;
const EYE_MAX_M = 1.8;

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
  /** Keeps free fly inside the scene and out of walls; null = unconstrained. */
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
  private turnStick = { up: 0, right: 0 };
  private dragging: { id: number; x: number; y: number; started: boolean } | null = null;
  /**
   * Set from a jump until the feet are back on the floor: `feet` is the viewer y of the feet,
   * `eye` the camera's height above them (lower only where a ceiling presses the camera down),
   * `vy` the vertical speed and `drift` the jump's forward speed (both viewer units per second),
   * `airborne` false while standing on something, `hover` true after Q / E (no gravity: the
   * height holds), with `lift` its eased vertical speed (viewer units per second) and
   * `liftEase` the easing's own state.
   */
  private body: {
    feet: number;
    eye: number;
    vy: number;
    drift: THREE.Vector3;
    airborne: boolean;
    hover: boolean;
    lift: number;
    liftEase: { v: number };
  } | null = null;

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
    this.body = null; // someone else placed the camera: any jump is over
    if (this.area) this.area.move(this.camera.position, this.camera.position.clone());
    const euler = new THREE.Euler().setFromQuaternion(this.camera.quaternion, "YXZ");
    this.yaw = this.goalYaw = euler.y;
    this.pitch = this.goalPitch = THREE.MathUtils.clamp(euler.x, MIN_PITCH, MAX_PITCH);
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

  /** True from a jump until the feet are back on the floor (in the air or standing on something). */
  get offFloor(): boolean {
    return this.body !== null;
  }

  /**
   * Jump: up and a little forward. Only with the scene's mesh and not already in the air; from
   * a table, the jump starts from the table.
   */
  jump(): void {
    const area = this.area;
    if (!this.enabled || !isGrounded(area) || this.body?.airborne) return;
    const unit = area.unitsPerMetre;
    const position = this.camera.position;
    if (!this.body) {
      // The eye height is kept through the jump; a camera flown up high starts from mid-air and falls.
      const ground = area.groundBelow(position.x, position.y, position.z);
      const eye = THREE.MathUtils.clamp(position.y - ground, EYE_MIN_M * unit, EYE_MAX_M * unit);
      this.body = { feet: position.y - eye, eye, vy: 0, drift: new THREE.Vector3(), airborne: false, hover: false, lift: 0, liftEase: { v: 0 } };
      this.goal.copy(position);
      this.velocity.y.v = 0;
    }
    this.body.airborne = true;
    this.body.hover = false;
    this.body.lift = 0;
    this.body.vy = Math.sqrt(2 * GRAVITY_M * JUMP_HEIGHT_M) * unit;
    this.body.drift.set(-Math.sin(this.goalYaw), 0, -Math.cos(this.goalYaw)).multiplyScalar(JUMP_FORWARD_M_S * unit);
  }

  /** Joystick turning input, each in [-1, 1]: up (look up) and right (turn right). */
  setTurnStick(up: number, right: number): void {
    const turning = up !== 0 || right !== 0;
    if (turning && this.turnStick.up === 0 && this.turnStick.right === 0) {
      this.onInput();
      if (this.enabled && Math.abs(this.velocity.yaw.v) + Math.abs(this.velocity.pitch.v) < 1e-4) this.syncGoalToCamera();
    }
    this.turnStick = { up, right };
  }

  update(deltaTime: number): void {
    if (!this.enabled) this.body = null; // something else moves the camera now
    if (!this.enabled || deltaTime <= 0) return;

    // Joystick turning: speed grows with the square of the push, for fine control near the centre.
    const { up, right } = this.turnStick;
    if (up !== 0 || right !== 0) {
      this.goalYaw -= right * Math.abs(right) * STICK_YAW_SPEED * deltaTime;
      this.goalPitch = THREE.MathUtils.clamp(this.goalPitch + up * Math.abs(up) * STICK_PITCH_SPEED * deltaTime, MIN_PITCH, MAX_PITCH);
    }

    // Moving: the goal moves at a constant speed; the camera eases toward it.
    const input = new THREE.Vector3();
    for (const code of this.held) {
      const move = MOVE_KEYS[code];
      if (move) input.add(new THREE.Vector3(...move));
    }
    // Off the floor, Q / E hover (see stepBody) instead of moving the goal.
    const lift = this.body ? THREE.MathUtils.clamp(input.y, -1, 1) : 0;
    if (this.body) input.y = 0;
    if (input.lengthSq() > 1) input.normalize();
    if (input.lengthSq() > 0) {
      const speed = MOVE_SPEED * (this.fast ? FAST_MULTIPLIER : 1) * deltaTime;
      this.moveGoal(this.direction(input).multiplyScalar(speed));
    }
    if (this.body?.airborne) this.moveGoal(this.body.drift.clone().multiplyScalar(deltaTime));

    const smooth = this.isDragging ? DRAG_SMOOTH_TIME : SMOOTH_TIME;
    this.yaw = smoothDamp(this.yaw, this.goalYaw, this.velocity.yaw, smooth, deltaTime);
    this.pitch = smoothDamp(this.pitch, this.goalPitch, this.velocity.pitch, smooth, deltaTime);
    this.applyOrientation();

    if (this.body && isGrounded(this.area)) {
      this.stepBody(this.area, deltaTime, lift * MOVE_SPEED * (this.fast ? FAST_MULTIPLIER : 1));
      return;
    }
    this.body = null;

    const next = new THREE.Vector3(
      smoothDamp(this.camera.position.x, this.goal.x, this.velocity.x, SMOOTH_TIME, deltaTime),
      smoothDamp(this.camera.position.y, this.goal.y, this.velocity.y, SMOOTH_TIME, deltaTime),
      smoothDamp(this.camera.position.z, this.goal.z, this.velocity.z, SMOOTH_TIME, deltaTime),
    );
    if (next.distanceToSquared(this.camera.position) === 0) return;
    if (this.area) this.area.move(this.camera.position, next);
    else this.camera.position.copy(next);
  }

  /**
   * One frame of a jump or of standing on something: the plan position eases to the goal as
   * usual, the height follows gravity in the air and the surface under the feet otherwise.
   */
  private stepBody(area: GroundedBoundary, deltaTime: number, liftSpeed: number): void {
    const body = this.body!;
    const unit = area.unitsPerMetre;
    const position = this.camera.position;
    const feetBefore = body.feet;

    if (liftSpeed !== 0 && !body.hover) {
      // Q / E: stop falling or jumping and hover from here.
      body.hover = true;
      body.airborne = false;
      body.vy = 0;
      body.drift.set(0, 0, 0);
    }
    if (body.hover) {
      body.lift = smoothDamp(body.lift, liftSpeed, body.liftEase, SMOOTH_TIME, deltaTime);
      body.feet += body.lift * deltaTime;
    } else if (body.airborne) {
      body.vy -= GRAVITY_M * unit * deltaTime;
      body.feet += body.vy * deltaTime;
    }
    const next = new THREE.Vector3(
      smoothDamp(position.x, this.goal.x, this.velocity.x, SMOOTH_TIME, deltaTime),
      body.feet + body.eye,
      smoothDamp(position.z, this.goal.z, this.velocity.z, SMOOTH_TIME, deltaTime),
    );
    // The higher of the feet before and after: what the feet are about to land on must not push the body away.
    area.move(position, next, Math.max(feetBefore, body.feet));
    const rising = (body.airborne && body.vy > 0) || (body.hover && body.lift > 0);
    if (rising && position.y < next.y - 1e-6) {
      // Head against the ceiling: the rise stops there.
      body.vy = 0;
      body.lift = 0;
      body.feet = Math.max(feetBefore, Math.min(body.feet, position.y - body.eye));
    }

    // The surface under the feet; looking down from where the feet were stops a fast fall from
    // passing through a thin table top in one frame.
    const step = STEP_M * unit;
    const ground = area.groundBelow(position.x, Math.max(body.feet, feetBefore) + step, position.z);
    if (body.hover) {
      if (body.feet <= ground) {
        body.feet = ground; // came down onto something: stand on it
        body.hover = false;
        body.lift = 0;
      }
    } else if (body.airborne) {
      if (body.vy <= 0 && body.feet <= ground) {
        body.feet = ground;
        body.airborne = false;
        body.vy = 0;
        body.drift.set(0, 0, 0);
      }
    } else if (ground < body.feet - 0.01 * unit) {
      body.airborne = true; // walked off the edge: fall
      body.vy = 0;
    } else {
      body.feet = ground; // small steps up and down
    }
    // The camera at eye height over the feet, or as high as the ceiling there allows.
    if (Math.abs(position.y - (body.feet + body.eye)) > 1e-6) area.move(position, new THREE.Vector3(position.x, body.feet + body.eye, position.z), body.feet);
    this.goal.y = position.y;
    this.velocity.y.v = 0;
    // Back on the floor, or hovering over it: free fly as before.
    if (!body.airborne && ground <= area.floorAt(position.x, position.z) + step) this.body = null;
  }

  /** World offset for an input in camera terms: forward is level (the heading only, no pitch). */
  private direction(input: THREE.Vector3): THREE.Vector3 {
    const forward = new THREE.Vector3(-Math.sin(this.goalYaw), 0, -Math.cos(this.goalYaw));
    const right = new THREE.Vector3(Math.cos(this.goalYaw), 0, -Math.sin(this.goalYaw));
    return new THREE.Vector3().addScaledVector(right, input.x).addScaledVector(forward, input.z).add(new THREE.Vector3(0, input.y, 0));
  }

  private moveGoal(offset: THREE.Vector3): void {
    const target = this.goal.clone().add(offset);
    if (this.body && isGrounded(this.area)) this.area.move(this.goal, target, this.body.feet);
    else if (this.area) {
      // Free fly keeps its height above the floor under it (constant where the floor is one plane).
      if (this.area.floorAt) target.y += this.area.floorAt(target.x, target.z) - this.area.floorAt(this.goal.x, this.goal.z);
      this.area.move(this.goal, target);
    } else this.goal.copy(target);
  }

  private applyOrientation(): void {
    this.camera.quaternion.setFromEuler(new THREE.Euler(this.pitch, this.yaw, 0, "YXZ"));
  }

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (isTyping(event) || event.ctrlKey || event.metaKey || event.altKey) return;
    this.fast = event.shiftKey;
    if (event.code === "Space" || event.code === "KeyJ") {
      // Space on a focused button or list presses it instead (keyboard use of the page).
      if (event.code === "Space" && isControl(event)) return;
      event.preventDefault();
      if (event.repeat) return;
      this.onInput();
      this.jump();
      return;
    }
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
    if (this.body) return; // a jump keeps the goal with the camera itself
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
    this.goalPitch = THREE.MathUtils.clamp(this.goalPitch - (DRAG_TURN * dy) / height, MIN_PITCH, MAX_PITCH);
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
    this.goalPitch = THREE.MathUtils.clamp(this.goalPitch - (LOOK_TURN * event.movementY) / height, MIN_PITCH, MAX_PITCH);
  };

  private readonly wheel = (event: WheelEvent): void => {
    event.preventDefault();
    if (event.deltaY === 0) return;
    this.onInput();
    if (!this.enabled) return;
    this.syncGoalToCamera();
    // Lines and pages (deltaMode 1 and 2) are turned into pixels first.
    const pixels = event.deltaY * (event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1);
    const step = -Math.sign(pixels) * Math.min(WHEEL_STEP, (Math.abs(pixels) / WHEEL_NOTCH_PX) * WHEEL_STEP);
    this.moveGoal(this.direction(new THREE.Vector3(0, 0, 1)).multiplyScalar(step));
  };
}

/** True when the key went to a button-like element, which Space would press. */
function isControl(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  return !!target?.closest?.("button, a[href], select, summary, [role='button'], [role='option'], [role='slider']");
}

function isTyping(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  return !!target && (target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName));
}
