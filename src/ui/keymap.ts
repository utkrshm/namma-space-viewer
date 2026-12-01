// The "See controls" button (top right) and the card it brings up: the keymap, in groups.
// The keymap follows the captures.studio showcase viewer (see src/controls.ts for what was
// measured there) with this site's own keys added (F, +, P, C) and our left / right arrows.
// The rows themselves are in keymap-data.ts.

import { keymap } from "./keymap-data";
import { editMode } from "../edit-mode";
import { rememberFocus } from "./focus";

/** Words shown as a wide chip instead of a key cap. */
const CHIPS = new Set(["Drag", "Wheel", "Joystick", "Click", "Plan", "Top edge"]);
/** Key caps whose symbol is drawn stretched sideways inside a normal cap (the space bar). */
const WIDE_KEYS = new Set(["␣"]);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The keymap card over the viewport; `toggle` opens and closes it. */
export class ControlsCard {
  readonly root = el("div", "controls-layer");
  private readonly card = el("section", "controls-card ui-scaled");
  private open = false;
  private restoreFocus: () => void = () => {};
  private readonly closeButton: HTMLButtonElement;
  private readonly groups = el("div", "controls-groups");

  constructor(private readonly button: HTMLButtonElement) {
    this.root.hidden = true;
    this.card.setAttribute("role", "dialog");
    this.card.setAttribute("aria-label", "Controls");

    const head = el("header", "controls-head");
    head.append(el("h2", "", "Controls"));
    const close = el("button", "controls-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => this.toggle(false));
    this.closeButton = close;
    head.append(close);

    this.card.append(head, this.groups);
    this.root.append(this.card);
    document.body.append(this.root);

    button.addEventListener("click", () => this.toggle());
    this.root.addEventListener("pointerdown", (event) => {
      if (event.target === this.root) this.toggle(false);
    });
  }

  /** The rows, built on each opening: edit mode (known only after the server answers) changes them. */
  private renderGroups(): void {
    const columns = { left: el("div", "controls-column left"), right: el("div", "controls-column right") };
    this.groups.replaceChildren(columns.left, columns.right);
    for (const group of keymap(editMode())) {
      const section = el("section", "controls-group");
      section.append(el("h3", "", group.title));
      const list = el("dl");
      for (const row of group.rows) {
        const keys = el("dt");
        for (const key of row.keys) {
          if (CHIPS.has(key)) keys.append(el("span", "chip", key));
          else if (WIDE_KEYS.has(key)) {
            // A cap the size of the others, with its symbol drawn wider inside it.
            const cap = el("kbd", "wide");
            cap.append(el("span", "", key));
            keys.append(cap);
          } else keys.append(el("kbd", "", key));
        }
        const action = el("dd");
        action.append(el("span", "", row.action));
        if (row.note) action.append(el("small", "", row.note));
        list.append(keys, action);
      }
      section.append(list);
      columns[group.column].append(section);
    }
  }

  get isOpen(): boolean {
    return this.open;
  }

  toggle(open = !this.open): void {
    if (open === this.open) return;
    this.open = open;
    this.button.setAttribute("aria-expanded", String(open));
    if (open) {
      this.renderGroups();
      this.restoreFocus = rememberFocus();
      this.root.hidden = false;
      // Into the dialog, so Esc, Tab and Enter act on it.
      this.closeButton.focus({ preventScroll: true });
      // Next frame, so the transition runs from the closed state.
      requestAnimationFrame(() => this.root.classList.add("open"));
    } else {
      this.root.classList.remove("open");
      this.restoreFocus();
      window.setTimeout(() => !this.open && (this.root.hidden = true), 260);
    }
  }
}
