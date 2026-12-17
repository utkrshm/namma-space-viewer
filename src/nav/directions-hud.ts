// The directions HUD: a small floating panel over the 3D view while the visitor walks a route on
// their own (directions mode, src/nav/director.ts). It shows where they are going, an arrow that
// turns with the camera and points along the route, the distance and walk time left, and the
// next instruction in words (with a warning when the route crosses a drop, as the Walk to card
// gives it); "Walk me there" hands over to the guided walk, "End" (or Esc) stops.
//
// Desktop: top centre, between the side columns, and it moves down with the header
// (body.header-open). Phone app (body.app): above the joystick and the AR button. Styles in
// directions-hud.css.
//
// It is updated every frame but writes to the page only when a shown value changes (the arrow's
// angle in whole degrees, the distance as the HUD rounds it). Screen readers hear the
// instruction when the action changes ("Turn left"), not each distance tick.
//
// This file only builds and updates DOM; the numbers come from guidance.ts via the director.

import "./directions-hud.css";

export interface HudCallbacks {
  /** "Walk me there": walk the rest of the route from where the camera stands. */
  onWalk(): void;
  /** "Stop": stop the guided walk and go back to directions. */
  onStop(): void;
  /** "End" (or Esc): end directions and drop the route. */
  onEnd(): void;
}

export interface HudReading {
  /** Arrow angle, degrees, positive to the left (counter-clockwise on screen). */
  arrowDeg: number;
  /** "Turn left in 4 m". */
  instruction: string;
  /** The same without its distance ("Turn left"), for screen readers. */
  action: string;
  /** "23 m". */
  distance: string;
  /** "about 19 s". */
  time: string;
  /** The route crosses a drop (no level-safe route was found: PlanFound.crossesDrop). */
  crossesDrop: boolean;
}

/** Under the instruction when the route crosses a drop (as the Walk to card warns, shorter). */
const DROP_WARNING = "Careful: this route crosses a drop where no stairs were found.";

/** The arrival line stays this long before the HUD hides, milliseconds. */
const ARRIVED_MS = 3500;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export class DirectionsHud {
  /** The full-width strip that places the panel; it lets clicks through. */
  private readonly dock = el("div", "directions-dock");
  readonly root = el("section", "directions-hud ui-scaled");
  private readonly arrow = el("div", "directions-arrow");
  private readonly instruction = el("p", "directions-instruction");
  private readonly place = el("p", "directions-place");
  private readonly distance = el("span", "directions-distance");
  private readonly time = el("span", "directions-time");
  private readonly live = el("span", "visually-hidden");
  private readonly warning = el("p", "directions-warning", DROP_WARNING);
  private readonly walkButton = el("button", "directions-button primary", "Walk me there");
  private readonly endButton = el("button", "directions-button");
  private shownDeg: number | null = null;
  private readonly last = { instruction: "", action: "", distance: "", time: "" };
  private walking = false;
  private hideTimer = 0;

  constructor(private readonly callbacks: HudCallbacks) {
    this.dock.hidden = true;
    this.root.setAttribute("role", "region");
    this.root.setAttribute("aria-label", "Directions");
    this.live.setAttribute("aria-live", "polite");
    this.arrow.setAttribute("aria-hidden", "true");
    this.arrow.innerHTML = `<svg viewBox="0 0 32 32"><path d="M16 4l9 20-9-5-9 5z" /></svg>`;

    const text = el("div", "directions-text");
    text.append(this.instruction, this.place);
    const numbers = el("div", "directions-numbers");
    numbers.append(this.distance, this.time);
    const top = el("div", "directions-top");
    top.append(this.arrow, text, numbers);

    this.walkButton.type = this.endButton.type = "button";
    this.endButton.innerHTML = `End <kbd>Esc</kbd>`;
    this.endButton.setAttribute("aria-label", "End directions");
    const actions = el("div", "directions-actions");
    actions.append(this.walkButton, this.endButton);
    this.warning.hidden = true;
    this.root.append(top, this.warning, actions, this.live);
    this.dock.append(this.root);
    document.body.append(this.dock);

    this.walkButton.addEventListener("click", () => (this.walking ? this.callbacks.onStop() : this.callbacks.onWalk()));
    this.endButton.addEventListener("click", () => this.callbacks.onEnd());
    // Clicks on the panel are not mouse-look clicks on the view or plan clicks.
    for (const type of ["pointerdown", "pointerup", "click"]) this.root.addEventListener(type, (event) => event.stopPropagation());
  }

  get isShown(): boolean {
    return !this.dock.hidden;
  }

  /** Directions to `label` begin (`caption`: its room, or null). */
  show(label: string, caption: string | null): void {
    window.clearTimeout(this.hideTimer);
    this.root.dataset.state = "guiding";
    this.place.textContent = caption ? `${label} · ${caption}` : label;
    this.dock.hidden = false;
    this.setWalking(false);
  }

  /** The guided walk runs (the button stops it) or not (the button starts it). */
  setWalking(walking: boolean): void {
    this.walking = walking;
    this.walkButton.textContent = walking ? "Stop walking" : "Walk me there";
  }

  /** A new reading; only what changed is written. */
  update(reading: HudReading): void {
    if (this.root.dataset.state !== "guiding") this.root.dataset.state = "guiding";
    this.setArrow(reading.arrowDeg);
    this.write("instruction", this.instruction, reading.instruction.replace(/ (?=\S+ m$)| (?=m$)/g, "\u00a0")); // "in 2 m" stays on one line
    this.write("distance", this.distance, reading.distance);
    this.write("time", this.time, reading.time);
    if (this.warning.hidden === reading.crossesDrop) this.warning.hidden = !reading.crossesDrop;
    if (reading.action !== this.last.action) {
      this.last.action = reading.action;
      this.live.textContent = reading.action;
    }
  }

  /** The route is lost for a moment and the search for a way is running: a quiet line, no alarm. */
  searching(): void {
    this.root.dataset.state = "searching";
    this.write("instruction", this.instruction, "Finding a way…");
  }

  /** Every way was tried and none is left (also after the route was dropped: End then hides it). */
  problem(message: string): void {
    window.clearTimeout(this.hideTimer);
    this.root.dataset.state = "problem";
    this.dock.hidden = false;
    this.warning.hidden = true;
    this.write("instruction", this.instruction, message);
    this.write("distance", this.distance, "");
    this.write("time", this.time, "");
    if (this.last.action !== message) {
      this.last.action = message;
      this.live.textContent = message;
    }
  }

  /** "You have arrived at <place>", then the HUD hides by itself. */
  arrived(label: string): void {
    this.root.dataset.state = "arrived";
    this.dock.hidden = false;
    this.warning.hidden = true;
    const text = `You have arrived at ${label}`;
    this.write("instruction", this.instruction, text);
    this.write("distance", this.distance, "");
    this.write("time", this.time, "");
    this.last.action = text;
    this.live.textContent = text;
    window.clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => this.hide(), ARRIVED_MS);
  }

  hide(): void {
    window.clearTimeout(this.hideTimer);
    if (this.dock.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    this.dock.hidden = true;
    this.warning.hidden = true;
    this.shownDeg = null;
    this.last.instruction = this.last.action = this.last.distance = this.last.time = "";
    this.instruction.textContent = this.distance.textContent = this.time.textContent = this.live.textContent = "";
  }

  private write(key: "instruction" | "distance" | "time", node: HTMLElement, text: string): void {
    if (this.last[key] === text) return;
    this.last[key] = text;
    node.textContent = text;
  }

  /**
   * Turn the arrow (whole degrees). The angle is kept continuous (359 → 361, not back to 1), so
   * the eased turn in CSS never spins the long way round.
   */
  private setArrow(deg: number): void {
    const previous = this.shownDeg ?? deg;
    const next = Math.round(previous + ((((deg - previous) % 360) + 540) % 360) - 180);
    if (next === this.shownDeg) return;
    this.shownDeg = next;
    // CSS turns clockwise for positive angles; the reading is positive to the left.
    this.arrow.style.transform = `rotate(${-next}deg)`;
  }
}
