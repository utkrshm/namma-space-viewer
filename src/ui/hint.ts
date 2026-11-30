// First-visit hint: a pill above the bottom bar that says how to look, move and find the rest of
// the controls. It shows once the first scene is ready, fades out on the first move, and is not
// shown again in this browser (localStorage).

const SEEN_KEY = "gausswalk.hint-seen.v1";
/** Seconds after which the hint fades even without a move. */
const TIMEOUT_MS = 15000;

export class FirstHint {
  private readonly root = document.createElement("div");
  private timer = 0;
  private shown = false;

  constructor() {
    this.root.className = "first-hint ui-scaled";
    this.root.setAttribute("role", "status");
    this.root.innerHTML = `
      <span><b>Click</b> to look around</span>
      <i aria-hidden="true"></i>
      <span><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> or arrows to move</span>
      <i aria-hidden="true"></i>
      <span><kbd>?</kbd> all controls</span>`;
    this.root.hidden = true;
    document.body.append(this.root);
  }

  /** The scene is ready: show the hint, unless this browser has seen it. */
  show(): void {
    if (this.shown || seen()) return;
    this.shown = true;
    this.root.hidden = false;
    requestAnimationFrame(() => this.root.classList.add("open"));
    this.timer = window.setTimeout(() => this.dismiss(), TIMEOUT_MS);
  }

  /** The first move (or the timeout): fade out and remember. */
  dismiss(): void {
    if (!this.shown || this.root.hidden) return;
    window.clearTimeout(this.timer);
    remember();
    this.root.classList.remove("open");
    window.setTimeout(() => (this.root.hidden = true), 400);
  }
}

function seen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}

function remember(): void {
  try {
    localStorage.setItem(SEEN_KEY, "1");
  } catch {
    // Storage blocked: the hint may show again next time, which is harmless.
  }
}
