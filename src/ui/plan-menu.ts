// The menu that opens where the plan was clicked: "Walk here" (plan the route and walk it),
// "Directions here" (plan the route and show the way; the visitor walks it: src/nav/director.ts)
// or "Jump here" (move there at once). It names the place or room under the click. It sits on the
// page (fixed, not scaled with the floating parts) to the left of the click, since the plan is
// at the right edge; Esc, a click elsewhere or a choice closes it. Keys: ↑ / ↓ (also Tab) move
// between the items, Enter or Space chooses; while it is open the arrow keys do not move the camera.
// When it closes, focus goes back to where it was (src/ui/focus.ts).

import { rememberFocus } from "./focus";

export interface PlanMenuChoice {
  /** "sofa", or "A spot in Living room", or "This spot". */
  title: string;
  /** The Walk button's text: "Walk to sofa" or "Walk here". */
  walkLabel: string;
  /** The Directions button's text: "Directions to sofa" or "Directions here". */
  guideLabel: string;
  onWalk(): void;
  onGuide(): void;
  onJump(): void;
  /** Called whenever the menu closes, chosen or not. */
  onClose(): void;
}

const GAP = 14;

export class PlanMenu {
  private readonly root = document.createElement("div");
  private readonly title = document.createElement("p");
  private readonly walk = document.createElement("button");
  private readonly guide = document.createElement("button");
  private readonly jump = document.createElement("button");
  private choice: PlanMenuChoice | null = null;
  private restoreFocus: () => void = () => {};

  constructor() {
    this.root.className = "plan-menu";
    this.root.setAttribute("role", "menu");
    this.root.hidden = true;
    this.title.className = "plan-menu-title";
    this.walk.type = this.guide.type = this.jump.type = "button";
    this.walk.className = "plan-menu-item plan-menu-walk";
    this.guide.className = this.jump.className = "plan-menu-item";
    for (const item of this.items) item.setAttribute("role", "menuitem");
    this.jump.textContent = "Jump here";
    this.root.append(this.title, this.walk, this.guide, this.jump);
    document.body.append(this.root);

    this.walk.addEventListener("click", () => this.pick("walk"));
    this.guide.addEventListener("click", () => this.pick("guide"));
    this.jump.addEventListener("click", () => this.pick("jump"));
    this.root.addEventListener("keydown", (event) => this.onKey(event));
    // Keys pressed while the menu is open but not focused (after a click elsewhere on the page
    // was prevented) still go to it, before the camera controls see them.
    window.addEventListener("keydown", (event) => {
      if (this.isOpen && !this.root.contains(event.target as Node) && event.key.startsWith("Arrow")) this.onKey(event);
    }, true);
    // A press outside closes it (the plan's own clicks reopen it at the new spot).
    document.addEventListener("pointerdown", (event) => {
      if (this.isOpen && !this.root.contains(event.target as Node)) this.close();
    }, true);
    // Esc closes the menu and nothing else (it does not also drop the route, src/main.ts).
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !this.isOpen) return;
      this.close();
      event.stopImmediatePropagation();
    });
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** Open next to a screen point (the click on the plan). */
  open(clientX: number, clientY: number, choice: PlanMenuChoice): void {
    this.close();
    this.restoreFocus = rememberFocus();
    this.choice = choice;
    this.title.textContent = choice.title;
    this.walk.textContent = choice.walkLabel;
    this.guide.textContent = choice.guideLabel;
    this.root.hidden = false;
    const { width, height } = this.root.getBoundingClientRect();
    const left = Math.max(8, clientX - width - GAP);
    const top = Math.min(Math.max(8, clientY - 24), innerHeight - height - 8);
    this.root.style.left = `${left}px`;
    this.root.style.top = `${top}px`;
    this.focusItem(0);
  }

  close(): void {
    if (!this.choice) return;
    const choice = this.choice;
    this.choice = null;
    this.root.hidden = true;
    this.restoreFocus();
    choice.onClose();
  }

  private get items(): HTMLButtonElement[] {
    return [this.walk, this.guide, this.jump];
  }

  /** Focus an item and mark it, so it is highlighted after a mouse click too. */
  private focusItem(index: number): void {
    const items = this.items;
    const i = (index + items.length) % items.length;
    items.forEach((item, k) => item.classList.toggle("active", k === i));
    items[i].focus({ preventScroll: true });
  }

  private onKey(event: KeyboardEvent): void {
    const current = this.items.findIndex((item) => item.classList.contains("active"));
    if (event.key === "ArrowDown" || event.key === "ArrowRight") this.focusItem(current + 1);
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") this.focusItem(current - 1);
    else if (event.key === "Home") this.focusItem(0);
    else if (event.key === "End") this.focusItem(this.items.length - 1);
    else if (event.key === "Tab") this.focusItem(current + (event.shiftKey ? -1 : 1));
    else if (event.key === "Enter" || event.key === " ") this.items[Math.max(current, 0)].click();
    else return;
    // Not a camera move, not the page's own keys (Space jumps).
    event.preventDefault();
    event.stopPropagation();
  }

  private pick(kind: "walk" | "guide" | "jump"): void {
    const choice = this.choice;
    this.close();
    if (kind === "walk") choice?.onWalk();
    else if (kind === "guide") choice?.onGuide();
    else choice?.onJump();
  }
}
