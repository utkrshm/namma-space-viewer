// The "Walk to" card of the side panel: pick a destination from the list (or on the plan),
// see the route's distance, walk time and turns, start and stop the guided walk or ask for
// directions instead (the visitor walks, a HUD shows the way: src/nav/directions-hud.ts), and
// read the arrival card.
//
// This file only builds and updates DOM; planning and camera work live in director.ts.

import "./route-panel.css";
import type { Poi, Room } from "./kit/navkit.js";
import { stepTexts } from "./levels.ts";
import { formatDuration, type PlanFound } from "./planner";

export interface PanelCallbacks {
  /** A place was chosen from the list (POI or room id). */
  onChoose(id: string): void;
  /** "or click a spot on the plan" was clicked: draw the eye to the plan. */
  onShowPlan(): void;
  /** Start the guided walk of the shown route. */
  onWalk(): void;
  /** Stop the walk in progress. */
  onStop(): void;
  /** "Show directions" for the shown route, or "End directions" while they are given. */
  onGuide(): void;
}

export interface Place {
  id: string;
  label: string;
  kind: "poi" | "room";
  /** Room name for an object, "Room" for a room. */
  caption?: string;
  /** A real picture of the place, or null. */
  thumbnailUrl?: string | null;
}

export type PanelState = "idle" | "planned" | "walking" | "arrived" | "guiding";

export class RoutePanel {
  readonly element: HTMLElement;
  /** Kept in step with the picker (hidden); its value is the chosen place. */
  private readonly select: HTMLSelectElement;
  private readonly search: HTMLInputElement;
  private readonly results: HTMLUListElement;
  private places: Place[] = [];
  private active = 0;
  /** Search over the places (the same ranking as the F search); set by the director. */
  searchPlaces: (query: string) => string[] = (query) => this.places.filter((p) => p.label.toLowerCase().includes(query.toLowerCase())).map((p) => p.id);
  private readonly walkButton: HTMLButtonElement;
  private readonly stopButton: HTMLButtonElement;
  private readonly guideButton: HTMLButtonElement;
  /** The step list's texts as shown, joined (see setSteps). */
  private stepsKey = "";
  private readonly summary: HTMLElement;
  private readonly steps: HTMLOListElement;
  private readonly message: HTMLElement;
  private readonly arrival: HTMLElement;

  constructor(
    host: HTMLElement,
    private readonly callbacks: PanelCallbacks,
  ) {
    this.element = document.createElement("section");
    this.element.className = "card card-route";
    this.element.hidden = true;
    this.element.innerHTML = `
      <header class="card-head"><h2>Walk to</h2></header>
      <div class="route-body">
        <div class="route-picker">
          <label class="route-search-bar">
            <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="M13 13l4.5 4.5"/></svg>
            <input class="route-search" id="route-search" type="search" placeholder="Where to? sofa, kitchen…" autocomplete="off" spellcheck="false" aria-label="Destination" aria-controls="route-results" />
          </label>
          <ul class="route-results" id="route-results" role="listbox"></ul>
          <select class="route-select" id="route-select" hidden aria-hidden="true" tabindex="-1"></select>
        </div>
        <button type="button" class="route-plan-hint" id="route-plan-hint">or click a spot on the plan <span aria-hidden="true">→</span></button>
        <div class="route-actions">
          <button type="button" class="route-button primary" id="route-walk" disabled>Walk there</button>
          <button type="button" class="route-button" id="route-guide" disabled>Show directions</button>
          <button type="button" class="route-button" id="route-stop" hidden>Stop</button>
        </div>
        <p class="route-summary" id="route-summary" aria-live="polite"></p>
        <p class="route-message" id="route-message" role="status" hidden></p>
        <ol class="route-steps" id="route-steps"></ol>
        <div class="route-arrival" id="route-arrival" hidden></div>
      </div>`;

    const find = <T extends HTMLElement>(id: string) => this.element.querySelector<T>(`#${id}`)!;
    this.select = find("route-select");
    this.search = find("route-search");
    this.results = find("route-results");
    this.walkButton = find("route-walk");
    this.stopButton = find("route-stop");
    this.guideButton = find("route-guide");
    this.summary = find("route-summary");
    this.message = find("route-message");
    this.steps = find("route-steps");
    this.arrival = find("route-arrival");

    this.select.addEventListener("change", () => this.select.value && callbacks.onChoose(this.select.value));
    this.search.addEventListener("input", () => this.renderResults());
    this.search.addEventListener("focus", () => this.renderResults());
    this.search.addEventListener("keydown", (event) => {
      const rows = this.results.querySelectorAll<HTMLButtonElement>(".route-result");
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (!rows.length) return;
        this.setActive((this.active + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
      } else if (event.key === "Enter") {
        event.preventDefault();
        rows[this.active]?.click();
      } else if (event.key === "Escape") {
        this.results.classList.remove("open");
        this.search.blur();
      }
    });
    this.search.addEventListener("blur", () => window.setTimeout(() => this.results.classList.remove("open"), 150));
    find("route-plan-hint").addEventListener("click", () => callbacks.onShowPlan());
    this.walkButton.addEventListener("click", () => callbacks.onWalk());
    this.stopButton.addEventListener("click", () => callbacks.onStop());
    this.guideButton.addEventListener("click", () => callbacks.onGuide());

    // Between the plan and the capture video, so the video card is the one that gives way.
    const after = host.querySelector(".card-map");
    if (after) after.after(this.element);
    else host.append(this.element);
  }

  /** Fill the destination list; an empty list hides the card (the scene has no navigation data). */
  setPlaces(places: Place[]): void {
    this.element.hidden = places.length === 0;
    this.places = places;
    this.search.value = "";
    this.results.replaceChildren();
    this.results.classList.remove("open");
    this.select.replaceChildren(new Option("Choose a place…", "", true, true));
    for (const [kind, title] of [["poi", "Objects"], ["room", "Rooms"]] as const) {
      const group = places.filter((place) => place.kind === kind).sort((a, b) => a.label.localeCompare(b.label));
      if (group.length === 0) continue;
      const optgroup = document.createElement("optgroup");
      optgroup.label = title;
      optgroup.append(...group.map((place) => new Option(place.label, place.id)));
      this.select.append(optgroup);
    }
    this.setState("idle");
  }

  /** Mark the list entry of the chosen destination (an empty string when it is a point on the plan). */
  setChoice(id: string): void {
    this.select.value = id;
    const place = this.places.find((p) => p.id === id);
    this.search.value = place ? place.label : "";
  }

  /** The picker's result rows: picture, name and room, like the F search but smaller. */
  private renderResults(): void {
    const query = this.search.value.trim();
    const ids = query ? this.searchPlaces(query) : this.places.map((p) => p.id);
    const byId = new Map(this.places.map((p) => [p.id, p]));
    const rows = ids.map((id) => byId.get(id)).filter((p): p is Place => !!p);
    this.results.replaceChildren(
      ...rows.map((place, index) => {
        const item = document.createElement("li");
        const button = document.createElement("button");
        button.type = "button";
        button.className = "route-result";
        button.dataset.id = place.id;
        button.setAttribute("role", "option");
        const thumb = document.createElement("span");
        thumb.className = "route-thumb";
        if (place.thumbnailUrl) {
          const image = document.createElement("img");
          image.src = place.thumbnailUrl;
          image.alt = "";
          image.loading = "lazy";
          image.addEventListener("error", () => image.remove());
          thumb.append(image);
        }
        const text = document.createElement("span");
        text.className = "route-result-text";
        const name = document.createElement("span");
        name.className = "route-result-label";
        name.textContent = place.label;
        const caption = document.createElement("span");
        caption.className = "route-result-caption";
        caption.textContent = place.caption ?? (place.kind === "room" ? "Room" : "");
        text.append(name, caption);
        button.append(thumb, text);
        button.addEventListener("pointerenter", () => this.setActive(index));
        // pointerdown, so the choice lands before the field's blur closes the list.
        button.addEventListener("pointerdown", (event) => {
          event.preventDefault();
          this.choose(place.id);
        });
        button.addEventListener("click", () => this.choose(place.id));
        item.append(button);
        return item;
      }),
    );
    if (!rows.length) {
      const empty = document.createElement("li");
      empty.className = "route-empty";
      empty.textContent = `No place matches "${query}"`;
      this.results.append(empty);
    }
    this.results.classList.add("open");
    this.setActive(0);
  }

  private setActive(index: number): void {
    this.active = index;
    this.results.querySelectorAll(".route-result").forEach((node, i) => {
      node.setAttribute("aria-selected", String(i === index));
      if (i === index) (node as HTMLElement).scrollIntoView({ block: "nearest" });
    });
  }

  private choose(id: string): void {
    this.results.classList.remove("open");
    this.select.value = id;
    this.setChoice(id);
    this.search.blur();
    this.callbacks.onChoose(id);
  }

  setState(state: PanelState): void {
    // After arriving the route is gone (src/nav/director.ts), so there is nothing to walk again.
    this.walkButton.disabled = state === "idle" || state === "arrived";
    this.walkButton.hidden = state === "walking";
    this.stopButton.hidden = state !== "walking";
    // Directions: offered for a shown route, ended from here too; hidden while the camera walks.
    this.guideButton.disabled = state === "idle" || state === "arrived";
    this.guideButton.hidden = state === "walking";
    this.guideButton.textContent = state === "guiding" ? "End directions" : "Show directions";
    // While the camera walks or the visitor follows directions, the route is planned again many
    // times a second: the summary is not read out then (the directions HUD has its own live line).
    this.summary.setAttribute("aria-live", state === "walking" || state === "guiding" ? "off" : "polite");
    if (state === "arrived") {
      this.setSteps([]);
      // A spot picked on the plan has no arrival card; say it in the summary line instead.
      if (this.arrival.hidden) this.summary.textContent = "You have arrived.";
    } else this.arrival.hidden = true;
  }

  /** Show the route's numbers and turn-by-turn steps, with its level changes (stairs, ramps) in order. */
  showPlan(plan: PlanFound, label: string): void {
    // A route that steps across a drop (no level-safe route was found) says so. Only what changed
    // is written: a route followed on foot comes here several times a second, and the message is
    // a live region.
    setText(this.message, plan.crossesDrop ? DROP_WARNING : "");
    this.message.hidden = !plan.crossesDrop;
    const turns = plan.steps.length - 1;
    setText(this.summary, `${label}: ${plan.length_m.toFixed(1)} m, about ${formatDuration(plan.duration_s)} at walking pace` + (turns > 0 ? `, ${turns} turn${turns > 1 ? "s" : ""}` : ""));
    this.setSteps(stepTexts(plan.steps, plan.levelChanges));
  }

  /** The step list, rebuilt only when its texts change. */
  private setSteps(texts: string[]): void {
    const key = texts.join("\n");
    if (key === this.stepsKey) return;
    this.stepsKey = key;
    this.steps.replaceChildren(
      ...texts.map((text) => {
        const item = document.createElement("li");
        item.textContent = text;
        return item;
      }),
    );
  }

  /** No route any more (Esc): clear the numbers, the steps and any message. */
  clearPlan(): void {
    this.summary.textContent = "";
    this.setSteps([]);
    this.message.hidden = true;
    this.arrival.hidden = true;
  }

  /** Show why there is no route. */
  showFailure(text: string): void {
    this.summary.textContent = "";
    this.setSteps([]);
    this.message.textContent = text;
    this.message.hidden = false;
    this.setState("idle");
  }

  /** Remaining distance while walking. */
  showProgress(remainingM: number, remainingS: number): void {
    setText(this.summary, `Walking: ${remainingM.toFixed(1)} m to go, about ${formatDuration(remainingS)}`);
  }

  /** The arrival card: the place's name, category and thumbnail. */
  showArrival(place: Poi | Room, thumbnailUrl: string | null): void {
    const category = isPoi(place) && place.category ? place.category : "room";
    this.arrival.replaceChildren();
    if (thumbnailUrl) {
      const image = document.createElement("img");
      image.src = thumbnailUrl;
      image.alt = "";
      this.arrival.append(image);
    }
    const text = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = place.label;
    const meta = document.createElement("span");
    meta.textContent = `You have arrived · ${category}`;
    text.append(title, meta);
    this.arrival.append(text);
    this.arrival.hidden = false;
    this.summary.textContent = "";
    this.setState("arrived");
  }
}

/** Write `text` into `node` only when it differs: a write re-announces a live region and costs a layout. */
function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/** Shown with a route that crosses a ledge (PlanFound.crossesDrop). */
const DROP_WARNING = "Careful: no route on walkable levels was found, so this one crosses a drop (a stage or tier edge) where the scan shows no stairs.";

/** POIs carry a `category`; rooms do not. */
export const isPoi = (place: Poi | Room): place is Poi => "category" in place;
