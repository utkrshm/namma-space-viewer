// The wheel at the bottom right (captures.studio's on-screen control): drag the knob to move.
// Up / down is forward / back, left / right moves sideways; the push is proportional to how far
// the knob is from the centre, and it springs back on release.

const RADIUS = 30; // pixels of knob travel for full speed

export class Joystick {
  private readonly knob: HTMLElement;
  private pointer: number | null = null;
  private centre = { x: 0, y: 0 };

  constructor(
    root: HTMLElement,
    private readonly onMove: (forward: number, right: number) => void,
  ) {
    root.setAttribute("role", "application");
    root.setAttribute("aria-label", "Joystick: drag to move");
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
