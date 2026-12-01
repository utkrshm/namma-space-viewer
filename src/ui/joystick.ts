// The wheel at the bottom right: drag the knob to turn the view (the keyboard moves, the mouse
// turns, so the wheel turns too). Left / right turns left / right, up / down looks up / down; the
// further the knob is from the centre, the faster the turn, and it springs back on release.

const RADIUS = 44; // pixels of knob travel for full speed

export class Joystick {
  private readonly knob: HTMLElement;
  private pointer: number | null = null;
  private centre = { x: 0, y: 0 };

  constructor(
    root: HTMLElement,
    /** Knob position, each in [-1, 1]: right (turn right) and up (look up). */
    private readonly onMove: (up: number, right: number) => void,
  ) {
    root.setAttribute("role", "application");
    root.setAttribute("aria-label", "Joystick: drag to look around");
    root.innerHTML = `<div class="joystick-ring"></div><div class="joystick-knob"></div>`;
    this.knob = root.querySelector(".joystick-knob")!;

    root.addEventListener("pointerdown", (event) => {
      if (this.pointer !== null) return;
      event.preventDefault();
      this.pointer = event.pointerId;
      root.setPointerCapture(event.pointerId);
      const rect = root.getBoundingClientRect();
      this.centre = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      root.classList.add("active");
      this.drag(event);
    });
    root.addEventListener("pointermove", (event) => event.pointerId === this.pointer && this.drag(event));
    const release = (event: PointerEvent) => {
      if (event.pointerId !== this.pointer) return;
      this.pointer = null;
      root.classList.remove("active");
      this.knob.style.transform = "";
      this.onMove(0, 0);
    };
    root.addEventListener("pointerup", release);
    root.addEventListener("pointercancel", release);
  }

  private drag(event: PointerEvent): void {
    let dx = event.clientX - this.centre.x;
    let dy = event.clientY - this.centre.y;
    const length = Math.hypot(dx, dy);
    if (length > RADIUS) {
      dx = (dx / length) * RADIUS;
      dy = (dy / length) * RADIUS;
    }
    this.knob.style.transform = `translate(${dx}px, ${dy}px)`;
    this.onMove(-dy / RADIUS, dx / RADIUS);
  }
}
