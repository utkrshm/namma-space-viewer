// Movement hint: a pill near the bottom of the window that says how to look, move and find the rest of
// the controls. It shows each time the page is opened or reloaded, once the first scene is
// ready, and fades out on the first move.

/** Milliseconds after which the hint fades even without a move. */
const TIMEOUT_MS = 15000;

export class FirstHint {
  private readonly root = document.createElement("div");
  private timer = 0;
  private shown = false;

  constructor() {
    this.root.className = "first-hint ui-scaled";
    this.root.setAttribute("role", "status");
    // The phone app (body.app) is driven by touch: drag to look, the joystick to move.
    this.root.innerHTML = document.body.classList.contains("app")
      ? `<span><b>Drag</b> to look around</span><i aria-hidden="true"></i><span><b>Joystick</b> to move</span>`
      : `
      <span><b>Click</b> to look around</span>
      <i aria-hidden="true"></i>
      <span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows to move</span>
      <i aria-hidden="true"></i>
      <span><kbd>?</kbd> all controls</span>`;
    this.root.hidden = true;
    document.body.append(this.root);
  }

  /** The first scene is ready: show the hint (once per page load). */
  show(): void {
    if (this.shown) return;
    this.shown = true;
    this.root.hidden = false;
    requestAnimationFrame(() => this.root.classList.add("open"));
    this.timer = window.setTimeout(() => this.dismiss(), TIMEOUT_MS);
  }

  /** The first move (or the timeout): fade out. */
  dismiss(): void {
    if (!this.shown || this.root.hidden) return;
    window.clearTimeout(this.timer);
    this.root.classList.remove("open");
    window.setTimeout(() => (this.root.hidden = true), 400);
  }
}
