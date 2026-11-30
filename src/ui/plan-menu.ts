// The menu that opens where the plan was clicked: "Walk here" (plan the route and walk it) or
// "Jump here" (move there at once). It names the place or room under the click. It sits on the
// page (fixed, not scaled with the floating parts) to the left of the click, since the plan is
// at the right edge; Esc, a click elsewhere or a choice closes it.

export interface PlanMenuChoice {
  /** "sofa", or "A spot in Living room", or "This spot". */
  title: string;
  /** The Walk button's text: "Walk to sofa" or "Walk here". */
  walkLabel: string;
  onWalk(): void;
  onJump(): void;
  /** Called whenever the menu closes, chosen or not. */
  onClose(): void;
}

const GAP = 14;

export class PlanMenu {
  private readonly root = document.createElement("div");
  private readonly title = document.createElement("p");
  private readonly walk = document.createElement("button");
  private readonly jump = document.createElement("button");
  private choice: PlanMenuChoice | null = null;

  constructor() {
    this.root.className = "plan-menu";
    this.root.setAttribute("role", "menu");
    this.root.hidden = true;
    this.title.className = "plan-menu-title";
    this.walk.type = this.jump.type = "button";
    this.walk.className = "plan-menu-item plan-menu-walk";
    this.jump.className = "plan-menu-item";
    this.walk.setAttribute("role", "menuitem");
    this.jump.setAttribute("role", "menuitem");
    this.jump.textContent = "Jump here";
    this.root.append(this.title, this.walk, this.jump);
    document.body.append(this.root);

    this.walk.addEventListener("click", () => this.pick("walk"));
    this.jump.addEventListener("click", () => this.pick("jump"));
    // A press outside closes it (the plan's own clicks reopen it at the new spot).
    document.addEventListener("pointerdown", (event) => {
      if (this.isOpen && !this.root.contains(event.target as Node)) this.close();
    }, true);
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.isOpen) this.close();
    });
  }

  get isOpen(): boolean {
    return !this.root.hidden;
  }

  /** Open next to a screen point (the click on the plan). */
  open(clientX: number, clientY: number, choice: PlanMenuChoice): void {
    this.close();
    this.choice = choice;
    this.title.textContent = choice.title;
    this.walk.textContent = choice.walkLabel;
    this.root.hidden = false;
    const { width, height } = this.root.getBoundingClientRect();
    const left = Math.max(8, clientX - width - GAP);
    const top = Math.min(Math.max(8, clientY - 24), innerHeight - height - 8);
    this.root.style.left = `${left}px`;
    this.root.style.top = `${top}px`;
    this.walk.focus({ preventScroll: true });
  }

  close(): void {
    if (!this.choice) return;
    const choice = this.choice;
    this.choice = null;
    this.root.hidden = true;
    choice.onClose();
  }

  private pick(kind: "walk" | "jump"): void {
    const choice = this.choice;
    this.close();
    if (kind === "walk") choice?.onWalk();
    else choice?.onJump();
  }
}
