// The small menu that opens when a POI label is clicked. In edit mode (src/edit-mode.ts):
// Rename, Remove, Cancel; Rename shows an inline text field (Enter saves, Esc goes back) and
// Remove asks for confirmation in the menu itself. Otherwise: Walk to (plan the route and walk
// it), Directions (plan the route and show the way; the visitor walks it), Plan path (show the
// route only), Cancel. DOM only, position: fixed so it never moves the
// page layout.

export interface MenuHandlers {
  onRename(id: string, label: string): void;
  onRemove(id: string): void;
  /** Plan the route to the place and walk it. */
  onWalkTo(id: string): void;
  /** Plan the route to the place and give directions: the visitor walks it. */
  onGuideTo(id: string): void;
  /** Plan the route to the place and show it, without walking. */
  onPlanPath(id: string): void;
  onClose(): void;
}

type Step = "menu" | "rename" | "confirm";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export class PoiMenu {
  readonly root = el("div", "poi-menu");
  private id: string | null = null;
  private label = "";
  private step: Step = "menu";
  private opener: HTMLElement | null = null;

  constructor(
    private readonly handlers: MenuHandlers,
    /** True in the owner's edit mode (Rename, Remove); else Walk to and Plan path. Asked on each open. */
    private readonly editing: () => boolean,
  ) {
    this.root.hidden = true;
    this.root.addEventListener("keydown", (event) => this.onKey(event));
    // Clicks inside the menu must not reach the 3D view (mouse look) or the plan (teleport).
    for (const type of ["pointerdown", "pointerup", "click"]) this.root.addEventListener(type, (event) => event.stopPropagation());
    document.body.append(this.root);
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  get poiId(): string | null {
    return this.isOpen ? this.id : null;
  }

  open(id: string, label: string, x: number, y: number): void {
    this.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    this.id = id;
    this.label = label;
    this.step = "menu";
    this.render();
    this.root.hidden = false;
    this.moveTo(x, y);
    this.focusFirst();
  }

  /** Follow the marker; null hides the menu for a moment (marker off screen) without closing it. */
  moveTo(x: number | null, y: number | null): void {
    if (this.root.hidden) return;
    this.root.style.visibility = x === null || y === null ? "hidden" : "visible";
    if (x === null || y === null) return;
    const { offsetWidth: w, offsetHeight: h } = this.root;
    const left = Math.min(Math.max(8, x - w / 2), window.innerWidth - w - 8);
    // Below the marker, or above it when there is no room.
    const below = y + 18;
    const top = below + h > window.innerHeight - 8 ? Math.max(8, y - 18 - h) : below;
    this.root.style.left = `${left}px`;
    this.root.style.top = `${top}px`;
  }

  close(restoreFocus = true): void {
    if (this.root.hidden) return;
    this.root.hidden = true;
    this.id = null;
    this.root.replaceChildren();
    if (restoreFocus) this.opener?.focus();
    this.opener = null;
    this.handlers.onClose();
  }

  private button(text: string, className: string, onClick: () => void, role = "menuitem"): HTMLButtonElement {
    const node = el("button", `poi-menu-item ${className}`.trim(), text);
    node.type = "button";
    node.setAttribute("role", role);
    node.addEventListener("click", onClick);
    return node;
  }

  private render(): void {
    const root = this.root;
    root.replaceChildren();
    if (this.step === "menu" && !this.editing()) {
      root.setAttribute("role", "menu");
      root.setAttribute("aria-label", `Actions for ${this.label}`);
      root.append(
        el("div", "poi-menu-title", this.label),
        this.button("Walk to", "poi-menu-primary", () => this.act(this.handlers.onWalkTo)),
        this.button("Directions", "", () => this.act(this.handlers.onGuideTo)),
        this.button("Plan path", "", () => this.act(this.handlers.onPlanPath)),
        this.button("Cancel", "", () => this.close()),
      );
    } else if (this.step === "menu") {
      root.setAttribute("role", "menu");
      root.setAttribute("aria-label", `Actions for ${this.label}`);
      root.append(
        el("div", "poi-menu-title", this.label),
        this.button("Rename", "", () => this.go("rename")),
        this.button("Remove", "poi-menu-danger", () => this.go("confirm")),
        this.button("Cancel", "", () => this.close()),
      );
    } else if (this.step === "rename") {
      root.setAttribute("role", "group");
      root.setAttribute("aria-label", `Rename ${this.label}`);
      const input = el("input", "poi-menu-input");
      input.value = this.label;
      input.setAttribute("aria-label", "New name");
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") this.saveName(input.value);
        if (event.key === "Escape") {
          event.stopPropagation();
          this.go("menu");
        }
      });
      root.append(
        el("div", "poi-menu-title", "Rename"),
        input,
        el("div", "poi-menu-hint", "Enter saves, Esc goes back"),
        this.button("Save", "", () => this.saveName(input.value), "button"),
        this.button("Cancel", "", () => this.go("menu"), "button"),
      );
    } else {
      root.setAttribute("role", "alertdialog");
      root.setAttribute("aria-label", `Remove ${this.label}`);
      root.append(
        el("div", "poi-menu-title", `Remove "${this.label}"?`),
        this.button("Remove", "poi-menu-danger", () => this.confirmRemove(), "button"),
        this.button("Keep", "", () => this.go("menu"), "button"),
      );
    }
  }

  private go(step: Step): void {
    this.step = step;
    this.render();
    this.focusFirst();
  }

  private focusFirst(): void {
    const target = this.root.querySelector<HTMLElement>(this.step === "rename" ? "input" : this.step === "confirm" ? ".poi-menu-item:last-child" : "button");
    target?.focus();
    if (target instanceof HTMLInputElement) target.select();
  }

  /** Close the menu, then act on its place. */
  private act(action: (id: string) => void): void {
    const id = this.id;
    if (!id) return;
    this.close(false);
    action(id);
  }

  private saveName(value: string): void {
    const label = value.trim();
    const id = this.id;
    if (!id || !label) return;
    this.close(false);
    if (label !== this.label) this.handlers.onRename(id, label);
  }

  private confirmRemove(): void {
    const id = this.id;
    if (!id) return;
    this.close(false);
    this.handlers.onRemove(id);
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.stopPropagation();
      if (this.step === "menu") this.close();
      else this.go("menu");
      return;
    }
    if (this.step === "rename" || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    const items = [...this.root.querySelectorAll<HTMLButtonElement>("button")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
    event.preventDefault();
  }
}
