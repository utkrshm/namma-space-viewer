// The POI panel: search box and results, tools, and the card of the selected POI.
// DOM only. It holds no POI data; the layer tells it what to show and gets callbacks back.

import type { Poi, Room } from "./model.ts";
import type { PoiState } from "./model.ts";

export type PoiMode = "browse" | "add" | "move";

export interface SearchRow {
  id: string;
  label: string;
  /** Room name, or a note about words that matched nothing. */
  detail: string;
  type: "poi" | "room";
}

export interface CardInfo {
  poi: Poi;
  state: PoiState;
  roomLabel: string | null;
  thumbnailUrl: string | null;
  /** The POI was just placed and is waiting for its name. */
  naming: boolean;
}

export interface PanelHandlers {
  onSearch(query: string): void;
  onChoose(id: string): void;
  onToggleAdd(): void;
  onExport(): void;
  onImport(file: File): void;
  onRestoreDeleted(): void;
  onResetAll(): void;
  onRename(id: string, label: string): void;
  onCancelNaming(id: string): void;
  onMove(id: string): void;
  onDelete(id: string): void;
  onResetPoi(id: string): void;
  onClose(): void;
  onToggleMesh(on: boolean): void;
}

const STATE_TEXT: Record<PoiState, string> = {
  backend: "Detected by the pipeline",
  edited: "Pipeline POI, edited by you",
  added: "Added by you",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(text: string, className: string, onClick: () => void): HTMLButtonElement {
  const node = el("button", className, text);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

export class PoiPanel {
  readonly root = el("section", "poi-panel");
  private readonly search = el("input", "poi-search");
  private readonly results = el("ul", "poi-results");
  private readonly addButton: HTMLButtonElement;
  private readonly restoreButton: HTMLButtonElement;
  private readonly resetButton: HTMLButtonElement;
  private readonly status = el("p", "poi-status");
  private readonly card = el("div", "poi-card");
  private readonly fileInput = el("input");
  private readonly meshLabel = el("label", "poi-mesh");
  private readonly meshBox = el("input");
  private toastTimer = 0;

  constructor(private readonly handlers: PanelHandlers) {
    this.root.setAttribute("aria-label", "Places");
    this.search.type = "search";
    this.search.placeholder = "Search places: sofa, bed in bedroom";
    this.search.setAttribute("aria-label", "Search places");
    this.search.autocomplete = "off";
    this.search.addEventListener("input", () => handlers.onSearch(this.search.value));
    this.search.addEventListener("keydown", (event) => {
      if (event.key === "Enter") this.results.querySelector<HTMLButtonElement>("button")?.click();
      if (event.key === "Escape") {
        this.search.value = "";
        handlers.onSearch("");
        this.search.blur();
      }
    });

    this.fileInput.type = "file";
    this.fileInput.accept = "application/json,.json";
    this.fileInput.hidden = true;
    this.fileInput.addEventListener("change", () => {
      const file = this.fileInput.files?.[0];
      if (file) handlers.onImport(file);
      this.fileInput.value = "";
    });

    this.addButton = button("Add POI", "poi-tool poi-tool-add", handlers.onToggleAdd);
    this.restoreButton = button("Restore deleted", "poi-tool", handlers.onRestoreDeleted);
    this.resetButton = button("Reset edits", "poi-tool", handlers.onResetAll);
    const tools = el("div", "poi-tools");
    tools.append(
      this.addButton,
      button("Export", "poi-tool", handlers.onExport),
      button("Import", "poi-tool", () => this.fileInput.click()),
      this.restoreButton,
      this.resetButton,
    );

    this.meshBox.type = "checkbox";
    this.meshBox.addEventListener("change", () => handlers.onToggleMesh(this.meshBox.checked));
    this.meshLabel.append(this.meshBox, el("span", "", "Mesh"));
    this.setMeshAvailable(false);

    this.card.hidden = true;
    this.root.append(this.search, this.results, tools, this.meshLabel, this.status, this.card, this.fileInput);
    this.root.hidden = true;
  }

  /** Enable the Mesh checkbox, or disable it with a tooltip when the scene has no mesh. */
  setMeshAvailable(available: boolean): void {
    this.meshBox.disabled = !available;
    this.meshLabel.classList.toggle("disabled", !available);
    this.meshLabel.title = available ? "Show the room as a mesh: a wave spreads out from the camera" : "This scene has no mesh";
    if (!available) this.meshBox.checked = false;
  }

  get meshChecked(): boolean {
    return this.meshBox.checked;
  }

  show(visible: boolean): void {
    this.root.hidden = !visible;
  }

  // ── Search ──────────────────────────────────────────────────────────

  showResults(rows: SearchRow[], query: string): void {
    this.results.replaceChildren(
      ...rows.map((row) => {
        const item = el("li");
        const choose = button("", "poi-result", () => this.handlers.onChoose(row.id));
        choose.append(el("span", "poi-result-label", row.label), el("span", "poi-result-detail", row.detail));
        if (row.type === "room") choose.classList.add("poi-result-room");
        item.append(choose);
        return item;
      }),
    );
    if (query.trim() && rows.length === 0) this.results.replaceChildren(el("li", "poi-empty", `No place matches "${query.trim()}"`));
  }

  clearSearch(): void {
    this.search.value = "";
    this.showResults([], "");
  }

  // ── Tools and status ────────────────────────────────────────────────

  setMode(mode: PoiMode, movingLabel?: string): void {
    this.addButton.classList.toggle("active", mode === "add");
    this.addButton.textContent = mode === "add" ? "Cancel" : "Add POI";
    this.root.classList.toggle("poi-picking", mode !== "browse");
    if (mode === "add") this.say("Click the scene where the POI goes. Esc cancels.", true);
    else if (mode === "move") this.say(`Click the new place for "${movingLabel ?? "this POI"}". Esc cancels.`, true);
  }

  setCounts(edited: number, deleted: number): void {
    this.restoreButton.hidden = deleted === 0;
    this.restoreButton.textContent = `Restore deleted (${deleted})`;
    this.resetButton.hidden = edited === 0;
    this.resetButton.textContent = `Reset edits (${edited})`;
  }

  /** A short message under the tools; it fades unless `sticky`. */
  say(message: string, sticky = false): void {
    window.clearTimeout(this.toastTimer);
    this.status.textContent = message;
    this.status.hidden = message === "";
    if (!sticky && message) this.toastTimer = window.setTimeout(() => this.say(""), 4500);
  }

  // ── Card ────────────────────────────────────────────────────────────

  hideCard(): void {
    this.card.hidden = true;
    this.card.replaceChildren();
  }

  showCard(info: CardInfo): void {
    const { poi, state } = info;
    this.card.hidden = false;
    this.card.dataset.poi = poi.id;
    this.card.replaceChildren();

    const head = el("div", "poi-card-head");
    const name = el("input", "poi-name");
    name.value = poi.label;
    name.setAttribute("aria-label", "POI name");
    name.readOnly = !info.naming;
    let saved = false;
    const save = () => {
      if (saved) return;
      saved = true;
      const label = name.value.trim();
      if (label && label !== poi.label) this.handlers.onRename(poi.id, label);
      else if (info.naming) this.handlers.onRename(poi.id, poi.label);
    };
    name.addEventListener("keydown", (event) => {
      if (event.key === "Enter") save();
      if (event.key === "Escape" && info.naming) this.handlers.onCancelNaming(poi.id);
    });
    head.append(name, button("×", "poi-close", this.handlers.onClose));
    head.lastElementChild?.setAttribute("aria-label", "Close");
    this.card.append(head);

    if (info.thumbnailUrl) {
      const image = el("img", "poi-thumb");
      image.src = info.thumbnailUrl;
      image.alt = poi.label;
      image.addEventListener("error", () => image.remove());
      this.card.append(image);
    }

    const facts = el("dl", "poi-facts");
    const rows: [string, string][] = [
      ["Room", info.roomLabel ?? "none"],
      ["Source", STATE_TEXT[state]],
      ["Position", `${poi.centre_m[0].toFixed(2)}, ${poi.centre_m[1].toFixed(2)} m`],
    ];
    if (poi.category) rows.splice(1, 0, ["Type", poi.category]);
    if (state !== "added") rows.push(["Confidence", `${Math.round(poi.confidence * 100)}%`]);
    for (const [key, value] of rows) facts.append(el("dt", "", key), el("dd", "", value));
    this.card.append(facts);

    const actions = el("div", "poi-actions");
    if (info.naming) {
      actions.append(
        button("Save", "poi-tool poi-tool-add", save),
        button("Cancel", "poi-tool", () => this.handlers.onCancelNaming(poi.id)),
      );
    } else {
      actions.append(
        button("Rename", "poi-tool", () => {
          name.readOnly = false;
          name.select();
          name.focus();
          // Enter or leaving the field saves the new name.
          name.addEventListener("blur", save, { once: true });
        }),
        button("Move", "poi-tool", () => this.handlers.onMove(poi.id)),
        button("Delete", "poi-tool poi-tool-danger", () => this.handlers.onDelete(poi.id)),
      );
      if (state === "edited") actions.append(button("Undo edits", "poi-tool", () => this.handlers.onResetPoi(poi.id)));
    }
    this.card.append(actions);

    if (info.naming) {
      name.select();
      name.focus();
    }
  }
}

/** Plain-text room name of a POI, for the result rows. */
export function roomName(rooms: Room[], poi: Poi): string | null {
  return rooms.find((r) => r.id === poi.room)?.label ?? null;
}
