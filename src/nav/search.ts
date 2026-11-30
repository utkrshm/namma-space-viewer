// Search box: ranked results as you type for rooms and objects, keyboard control
// (`/` to focus, arrows, Enter, Esc) and an empty state with suggestions.

import { el, formatMetres } from "./dom";
import type { NavKit, Poi, Room, SceneSearchHit } from "./kit/navkit.js";

const MAX_RESULTS = 7;
const MAX_SUGGESTIONS = 7;

export interface SearchHooks {
  onChoose(hit: SceneSearchHit): void;
  /** The hits of the current query (null when the box is empty), to highlight on the 3D view. */
  onResults(hits: SceneSearchHit[] | null): void;
  /** Metres from the camera to the item, or null when unknown. */
  distanceTo(item: Poi | Room): number | null;
}

export class SearchBox {
  readonly root: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly list: HTMLUListElement;
  private kit: NavKit | null = null;
  private hits: SceneSearchHit[] = [];
  private active = 0;

  constructor(private readonly hooks: SearchHooks) {
    this.input = el("input", {
      class: "search-input",
      attrs: {
        type: "search",
        placeholder: "Search rooms and objects  ( / )",
        "aria-label": "Search rooms and objects",
        autocomplete: "off",
        spellcheck: "false",
        role: "combobox",
        "aria-expanded": "false",
        "aria-controls": "search-results",
      },
    });
    this.list = el("ul", { class: "search-results", attrs: { id: "search-results", role: "listbox" } });
    this.list.hidden = true;
    this.root = el("div", { class: "search" }, el("span", { class: "search-icon", attrs: { "aria-hidden": "true" } }), this.input, this.list);
    this.root.hidden = true;

    this.input.addEventListener("input", () => this.query());
    this.input.addEventListener("focus", () => {
      if (document.pointerLockElement) document.exitPointerLock();
      this.query();
    });
    this.input.addEventListener("keydown", (event) => this.keyDown(event));
    // Clicking a result must not blur the box before the click lands.
    this.list.addEventListener("pointerdown", (event) => event.preventDefault());
    document.addEventListener("pointerdown", (event) => {
      if (!this.root.contains(event.target as Node)) this.closeList();
    });
    window.addEventListener("keydown", (event) => {
      const target = event.target as HTMLElement;
      const typing = target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
      if (event.key !== "/" || typing || event.ctrlKey || event.metaKey || event.altKey || this.root.hidden) return;
      event.preventDefault();
      this.input.focus();
      this.input.select();
    });
  }

  setKit(kit: NavKit | null): void {
    this.kit = kit;
    this.input.value = "";
    this.hits = [];
    this.root.hidden = kit === null;
    this.closeList();
    this.hooks.onResults(null);
  }

  /** Redo the current query after the kit's data changed (edits). */
  refresh(): void {
    if (this.input.value.trim()) this.query();
  }

  private query(): void {
    if (!this.kit) return;
    const text = this.input.value.trim();
    this.active = 0;
    if (!text) {
      this.hits = [];
      this.hooks.onResults(null);
      this.render(text);
      return;
    }
    this.hits = this.kit.search(text, MAX_RESULTS);
    this.hooks.onResults(this.hits);
    this.render(text);
  }

  private render(text: string): void {
    const kit = this.kit;
    if (!kit || document.activeElement !== this.input) return;
    this.input.setAttribute("aria-expanded", "true");
    this.list.hidden = false;

    if (!text) {
      this.list.replaceChildren(el("li", { class: "search-empty" }, el("p", { text: "Try searching for" }), this.suggestions(kit)));
      return;
    }
    if (!this.hits.length) {
      this.list.replaceChildren(
        el("li", { class: "search-empty" }, el("p", { text: `No place matches “${text}”.` }), el("p", { class: "dim", text: "Try one of these:" }), this.suggestions(kit)),
      );
      return;
    }

    const rows = this.hits.map((hit, index) => this.row(hit, index));
    const missed = this.hits[0].unmatched;
    const note = missed.length ? el("li", { class: "search-note", text: `No match for “${missed.join(" ")}”; showing the closest.` }) : null;
    this.list.replaceChildren(...(note ? [...rows, note] : rows));
  }

  private row(hit: SceneSearchHit, index: number): HTMLElement {
    const kit = this.kit!;
    const item = hit.item;
    const room = hit.type === "poi" && (item as Poi).room ? (kit.byId.get((item as Poi).room!) as Room | undefined) : undefined;
    const distance = this.hooks.distanceTo(item);
    const detail = [
      hit.type === "room" ? "Room" : ((item as Poi).category ?? "Object"),
      room?.label,
      distance === null ? null : formatMetres(distance),
    ].filter(Boolean).join(" · ");

    return el("li", {
      class: `search-row ${index === this.active ? "active" : ""}`,
      attrs: { role: "option", "aria-selected": String(index === this.active) },
      on: {
        pointermove: () => this.setActive(index),
        click: () => this.choose(index),
      },
    },
      el("i", { class: `kind kind-${hit.type}` }),
      el("span", { class: "search-label", text: hit.label }),
      el("span", { class: "search-detail", text: detail }),
    );
  }

  private suggestions(kit: NavKit): HTMLElement {
    const counts = new Map<string, number>();
    for (const poi of kit.pois) if (poi.category && poi.standing_point) counts.set(poi.category, (counts.get(poi.category) ?? 0) + 1);
    const words = [
      ...kit.rooms.map((room) => room.label),
      ...[...counts].sort((a, b) => b[1] - a[1]).map(([category]) => category),
    ].slice(0, MAX_SUGGESTIONS);
    return el("div", { class: "chips" }, ...words.map((word) =>
      el("button", { class: "chip", attrs: { type: "button" }, text: word, on: { click: () => this.setText(word) } }),
    ));
  }

  private setText(text: string): void {
    this.input.value = text;
    this.input.focus();
    this.query();
  }

  private setActive(index: number): void {
    if (index === this.active) return;
    this.active = index;
    [...this.list.querySelectorAll<HTMLElement>(".search-row")].forEach((row, i) => {
      row.classList.toggle("active", i === index);
      row.setAttribute("aria-selected", String(i === index));
    });
  }

  private choose(index: number): void {
    const hit = this.hits[index];
    if (!hit) return;
    this.hooks.onChoose(hit);
    this.input.value = hit.label;
    this.input.blur();
    this.closeList();
    this.hooks.onResults(null);
  }

  private closeList(): void {
    this.list.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
  }

  private keyDown(event: KeyboardEvent): void {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!this.hits.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.setActive((this.active + step + this.hits.length) % this.hits.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      this.choose(this.active);
    } else if (event.key === "Escape") {
      event.preventDefault();
      this.input.value = "";
      this.hits = [];
      this.hooks.onResults(null);
      this.input.blur();
      this.closeList();
    }
  }
}
