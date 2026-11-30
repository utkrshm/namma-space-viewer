// The + HUD: a small panel at the bottom left, over the view with a light backdrop blur. It
// tells the user to click anywhere to add a place, then asks for the place's name, then says
// where it was saved (the scene's pois.json, or this browser only on a static host).

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export interface AddHudHandlers {
  /** The name was entered (Enter). */
  onName(label: string): void;
  /** Esc or the close button. */
  onCancel(): void;
}

export class AddHud {
  readonly root = el("div", "add-hud ui-scaled");
  private readonly title = el("strong", "add-hud-title");
  private readonly text = el("span", "add-hud-text");
  private readonly input = el("input", "add-hud-input");
  private hideTimer = 0;

  constructor(handlers: AddHudHandlers) {
    this.root.hidden = true;
    this.root.setAttribute("role", "status");
    const icon = el("span", "add-hud-icon", "+");
    const body = el("div", "add-hud-body");
    this.input.type = "text";
    this.input.placeholder = "Name this place, then Enter";
    this.input.maxLength = 80;
    this.input.setAttribute("aria-label", "Name of the new place");
    this.input.hidden = true;
    body.append(this.title, this.text, this.input);
    const close = el("button", "add-hud-close", "Esc");
    close.type = "button";
    close.setAttribute("aria-label", "Cancel");
    close.addEventListener("click", () => handlers.onCancel());
    this.root.append(icon, body, close);
    document.body.append(this.root);

    this.input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && this.input.value.trim()) handlers.onName(this.input.value.trim());
      if (event.key === "Escape") handlers.onCancel();
    });
  }

  /** Waiting for the click. `hint` replaces the usual text (e.g. "no surface there"). */
  picking(hint?: string): void {
    this.show();
    this.root.dataset.state = "picking";
    this.title.textContent = "Add a place";
    this.text.textContent = hint ?? "Click anywhere in the scene to put it there.";
    this.input.hidden = true;
  }

  /** The place was put down: ask for its name. */
  naming(): void {
    this.show();
    this.root.dataset.state = "naming";
    this.title.textContent = "Name the new place";
    this.text.textContent = "";
    this.input.hidden = false;
    this.input.value = "";
    this.input.disabled = false;
    requestAnimationFrame(() => this.input.focus());
  }

  saving(): void {
    this.input.disabled = true;
    this.text.textContent = "Saving…";
  }

  /** The result; the HUD fades out after a few seconds. */
  done(message: string, ok: boolean): void {
    this.show();
    this.root.dataset.state = ok ? "saved" : "local";
    this.title.textContent = ok ? "Place added" : "Place added in this browser";
    this.text.textContent = message;
    this.input.hidden = true;
    this.hideTimer = window.setTimeout(() => this.hide(), 4500);
  }

  hide(): void {
    window.clearTimeout(this.hideTimer);
    this.root.classList.remove("open");
    this.input.blur();
    window.setTimeout(() => !this.root.classList.contains("open") && (this.root.hidden = true), 220);
  }

  private show(): void {
    window.clearTimeout(this.hideTimer);
    this.root.hidden = false;
    requestAnimationFrame(() => this.root.classList.add("open"));
  }
}
