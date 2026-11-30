// The header (brand and scene picker) floats over the full-screen view. When the page opens it
// stays until the visitor's first move (like the movement hint, src/ui/hint.ts); after that it
// hides a few seconds after each scene is ready, and comes back while the pointer is at the very
// top edge of the window (a 6 px strip) or over the header itself. While it is shown, the body
// has the class `header-open`, which moves the plan and the controls button down with it.

const HIDE_DELAY_MS = 700;
const FIRST_HIDE_MS = 3200;

export class HeaderReveal {
  private hideTimer = 0;
  private pinned = false;
  private hovering = false;
  /** The visitor has moved since the page opened; until then the header stays. */
  private moved = false;

  constructor(
    private readonly header: HTMLElement,
    hotzone: HTMLElement,
    /** True while something in the header needs it to stay (an open scene list). */
    private readonly keepOpen: () => boolean,
  ) {
    hotzone.addEventListener("pointerenter", () => this.show());
    header.addEventListener("pointerenter", () => {
      this.hovering = true;
      this.show();
    });
    header.addEventListener("pointerleave", () => {
      this.hovering = false;
      this.scheduleHide(HIDE_DELAY_MS);
    });
    header.addEventListener("focusin", () => this.show());
    header.addEventListener("focusout", () => this.scheduleHide(HIDE_DELAY_MS));
  }

  get isShown(): boolean {
    return document.body.classList.contains("header-open");
  }

  show(): void {
    window.clearTimeout(this.hideTimer);
    document.body.classList.add("header-open");
  }

  /** The scene finished loading: hide after a moment unless the user is in the header. */
  sceneReady(): void {
    this.pinned = false;
    if (this.moved) this.scheduleHide(FIRST_HIDE_MS);
  }

  /** Any move (keys, mouse, wheel, joystick): the first one since the page opened hides the header. */
  firstMove(): void {
    if (this.moved) return;
    this.moved = true;
    this.scheduleHide(HIDE_DELAY_MS);
  }

  /** A scene is loading: keep the header in view. */
  pin(): void {
    this.pinned = true;
    this.show();
  }

  scheduleHide(delay: number): void {
    window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      if (!this.moved || this.pinned || this.hovering || this.keepOpen() || this.header.contains(document.activeElement)) return;
      document.body.classList.remove("header-open");
    }, delay);
  }
}
