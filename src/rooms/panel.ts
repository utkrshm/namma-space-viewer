// The rooms card on the right of the page: a dropdown of the rooms, a rename button, and a
// strip of pictures taken in the selected room. DOM only; the layer says what to show.

import { displayName, orderedRooms, roomPictures, type BundleRoom, type RoomNames } from "./model.ts";

export interface RoomsPanelHandlers {
  /** A room was chosen in the dropdown (null = "no room"). */
  onSelect(id: string | null): void;
  /** The user typed a name for a room; an empty name clears it. */
  onRename(id: string, name: string): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export class RoomsPanel {
  readonly root = el("section", "card card-rooms");
  private readonly select = el("select", "rooms-select");
  private readonly detail = el("div", "rooms-detail");
  private renaming = false;

  constructor(private readonly handlers: RoomsPanelHandlers) {
    const head = el("header", "card-head");
    head.append(el("h2", "", "Rooms"));
    this.select.setAttribute("aria-label", "Room");
    this.select.addEventListener("change", () => handlers.onSelect(this.select.value || null));
    this.detail.hidden = true;
    this.root.append(head, this.select, this.detail);
    this.root.hidden = true;
  }

  show(visible: boolean): void {
    this.root.hidden = !visible;
  }

  /** Fill the dropdown and the detail section from the current rooms and names. */
  render(rooms: BundleRoom[], names: RoomNames, selected: string | null, baseUrl: string): void {
    if (!this.renaming || !selected) this.renaming = false;

    this.select.replaceChildren(el("option", "", "Select a room"));
    (this.select.firstElementChild as HTMLOptionElement).value = "";
    for (const room of orderedRooms(rooms)) {
      const name = displayName(room, names);
      const option = el("option", "", name === room.id ? room.id : `${name} (${room.id})`);
      option.value = room.id;
      this.select.append(option);
    }
    this.select.value = selected ?? "";

    const room = rooms.find((r) => r.id === selected);
    this.detail.hidden = !room;
    this.detail.replaceChildren();
    if (!room) return;

    const label = displayName(room, names);
    const row = el("div", "rooms-name-row");
    if (this.renaming) {
      const input = el("input", "rooms-name");
      input.value = names[room.id] ?? "";
      input.placeholder = "Bedroom 1, Dining room, ...";
      input.maxLength = 40;
      input.setAttribute("aria-label", `Name of ${room.id}`);
      const save = () => {
        this.renaming = false;
        this.handlers.onRename(room.id, input.value);
      };
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") save();
        if (event.key === "Escape") {
          this.renaming = false;
          this.render(rooms, names, selected, baseUrl);
        }
      });
      row.append(input, this.button("Save", "rooms-button rooms-primary", save));
      row.append(
        this.button("Cancel", "rooms-button", () => {
          this.renaming = false;
          this.render(rooms, names, selected, baseUrl);
        }),
      );
      queueMicrotask(() => {
        input.focus();
        input.select();
      });
    } else {
      row.append(
        el("strong", "rooms-title", label),
        this.button("Rename", "rooms-button", () => {
          this.renaming = true;
          this.render(rooms, names, selected, baseUrl);
        }),
      );
    }
    const meta = el("p", "rooms-meta", `${room.id} · ${room.area_m2.toFixed(1)} m² · ${room.pois.length} places`);
    this.detail.append(row, meta);

    const pictures = roomPictures(room, baseUrl);
    if (pictures.length) {
      const strip = el("div", "rooms-strip");
      strip.setAttribute("aria-label", `Pictures taken in ${label}`);
      for (const picture of pictures) {
        const figure = el("figure", "rooms-shot");
        const image = el("img");
        image.src = picture.url;
        image.alt = `${label}, frame ${picture.frame}`;
        image.addEventListener("error", () => figure.remove());
        figure.append(image, el("figcaption", "", picture.time));
        strip.append(figure);
      }
      this.detail.append(strip);
    } else {
      this.detail.append(el("p", "rooms-meta", "No pictures for this room."));
    }
  }

  private button(text: string, className: string, onClick: () => void): HTMLButtonElement {
    const node = el("button", className, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }
}
