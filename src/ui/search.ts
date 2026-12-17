// The place search (F key): a search bar at the top over a blurred view. Each result shows a
// small picture of the place (a crop of a capture frame from the pipeline, or of the splat for
// places added in the viewer), its name and its room. Rows are 76 px with 64 px pictures and the
// list shows at most 8.5 rows, so 7 to 8 results show at once on a 16-inch laptop screen (about
// 1000-1100 CSS px high) and the object in each picture is easy to make out.
//
// Keys: type to search, ↑ / ↓ to move, Enter to go, Esc to close.

import type { PlaceRow } from "../poi/layer";
import { rememberFocus } from "./focus";

export interface SearchSource {
  rows(query: string): PlaceRow[];
  choose(id: string): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/**
 * A result's caption: its room (or place count), then why it matched when that is not plain from
 * its name (`matched "couch"` for "couhc"), then the words that matched nothing.
 */
function captionOf(row: PlaceRow): string {
  const parts = [row.caption];
  if (row.matched.length) parts.push(`matched ${row.matched.map((word) => `"${word}"`).join(", ")}`);
  if (row.unmatched.length) parts.push(`no match for ${row.unmatched.join(", ")}`);
  return parts.join(" · ");
}

export class SearchOverlay {
  readonly root = el("div", "search-layer");
  private readonly input = el("input", "search-input");
  private readonly list = el("ul", "search-results");
  private readonly count = el("span", "search-count");
  private rows: PlaceRow[] = [];
  private active = 0;
  private open = false;

  constructor(private readonly source: SearchSource) {
    this.root.hidden = true;
    this.root.setAttribute("role", "dialog");
    this.root.setAttribute("aria-label", "Search places");

    const panel = el("div", "search-panel ui-scaled");
    const bar = el("label", "search-bar");
    bar.innerHTML = `<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="M13 13l4.5 4.5"/></svg>`;
    this.input.type = "search";
    this.input.placeholder = "Search places: sofa, bed in bedroom, kitchen";
    this.input.autocomplete = "off";
    this.input.spellcheck = false;
    this.input.setAttribute("aria-label", "Search places");
    this.input.setAttribute("aria-controls", "search-results");
    this.list.id = "search-results";
    this.list.setAttribute("role", "listbox");
    const esc = el("kbd", "", "Esc");
    bar.append(this.input, this.count, esc);
    panel.append(bar, this.list);
    this.root.append(panel);
    document.body.append(this.root);

    this.input.addEventListener("input", () => this.render());
    this.input.addEventListener("keydown", (event) => this.onKey(event));
    this.root.addEventListener("pointerdown", (event) => {
      if (event.target === this.root) this.close();
    });
  }

  private restoreFocus: () => void = () => {};

  get isOpen(): boolean {
    return this.open;
  }

  show(): void {
    if (this.open) return;
    this.open = true;
    this.restoreFocus = rememberFocus();
    this.root.hidden = false;
    document.body.classList.add("searching");
    this.input.value = "";
    this.render();
    // No animation: search is opened from the keyboard, often, and must be there at once.
    this.root.classList.add("open");
    this.input.focus();
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.root.classList.remove("open");
    document.body.classList.remove("searching");
    this.root.hidden = true;
    this.restoreFocus();
  }

  private render(): void {
    const query = this.input.value;
    this.rows = this.source.rows(query);
    this.active = 0;
    this.count.textContent = query.trim() ? `${this.rows.length} found` : `${this.rows.length} places`;

    if (!this.rows.length) {
      this.list.replaceChildren(el("li", "search-empty", query.trim() ? `No place matches "${query.trim()}"` : "This scene has no places"));
      return;
    }
    this.list.replaceChildren(
      ...this.rows.map((row, index) => {
        const item = el("li");
        const button = el("button", "search-result");
        button.type = "button";
        button.setAttribute("role", "option");
        button.dataset.id = row.id;
        button.dataset.type = row.type;

        const picture = el("span", "search-thumb");
        if (row.thumbnailUrl) {
          const image = el("img");
          image.src = row.thumbnailUrl;
          image.alt = "";
          image.loading = "lazy";
          image.addEventListener("error", () => image.remove());
          picture.append(image);
        } else {
          picture.classList.add("no-picture");
          picture.title = "No picture of this place";
        }

        const text = el("span", "search-text");
        text.append(el("span", "search-label", row.label));
        text.append(el("span", "search-caption", captionOf(row)));
        const kind = el("span", `search-kind ${row.type}`, row.type === "room" ? "Room" : "");

        button.append(picture, text, kind);
        button.addEventListener("pointerenter", () => this.setActive(index));
        button.addEventListener("click", () => this.go(index));
        item.append(button);
        return item;
      }),
    );
    this.setActive(0);
  }

  private setActive(index: number): void {
    this.active = index;
    this.list.querySelectorAll(".search-result").forEach((node, i) => {
      node.setAttribute("aria-selected", String(i === index));
      if (i === index) (node as HTMLElement).scrollIntoView({ block: "nearest" });
    });
  }

  private go(index: number): void {
    const row = this.rows[index];
    if (!row) return;
    this.close();
    this.source.choose(row.id);
  }

  private onKey(event: KeyboardEvent): void {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      this.close();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!this.rows.length) return;
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.setActive((this.active + step + this.rows.length) % this.rows.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      this.go(this.active);
    }
  }
}
