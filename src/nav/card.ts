// The information card of a selected POI, room or floor point: name, room, thumbnail,
// distance from the camera and the Go button. In edit mode the name can be changed, a POI
// can be deleted and a place can be added at a clicked floor point.

import { el, formatMetres } from "./dom";
import type { NavKit, Poi, Room, Vec2 } from "./kit/navkit.js";

export type Target =
  | { type: "poi"; poi: Poi }
  /** A room, from a search (no `xy`) or from a click on its floor (`xy`, floor metres). */
  | { type: "room"; room: Room; xy?: Vec2 }
  /** A walkable floor point outside any named room. */
  | { type: "point"; xy: Vec2 };

export interface CardHooks {
  /** Plan a route to the target. */
  onGo(target: Target): void;
  onClose(): void;
  /** Pick another place from the "in this room" list. */
  onSelectPoi(poi: Poi): void;
  onRenamePoi(poi: Poi, label: string): void;
  onRenameRoom(room: Room, label: string): void;
  onDeletePoi(poi: Poi): void;
  onAddPoi(xy: Vec2, label: string): void;
}

const MAX_ROOM_CHIPS = 8;

export class InfoCard {
  readonly root = el("aside", { class: "nav-card", attrs: { "aria-live": "polite" } });
  private distanceNode: HTMLElement | null = null;
  private target: Target | null = null;

  constructor(private readonly hooks: CardHooks) {
    this.root.hidden = true;
  }

  get current(): Target | null {
    return this.target;
  }

  hide(): void {
    this.target = null;
    this.distanceNode = null;
    this.root.hidden = true;
  }

  /** Distance from the camera, in metres; null hides it. */
  setDistance(metres: number | null): void {
    if (this.distanceNode) this.distanceNode.textContent = metres === null ? "" : `${formatMetres(metres)} away`;
  }

  show(kit: NavKit, target: Target, editing: boolean): void {
    this.target = target;
    const close = el("button", {
      class: "card-close",
      attrs: { type: "button", "aria-label": "Close" },
      text: "×",
      on: { click: () => this.hooks.onClose() },
    });
    this.distanceNode = el("span", { class: "card-distance" });
    const children: (Node | null)[] = [close];

    if (target.type === "poi") children.push(...this.poiBody(kit, target.poi, editing));
    else if (target.type === "room") children.push(...this.roomBody(kit, target, editing));
    else children.push(...this.pointBody(target, editing));

    this.root.replaceChildren(...children.filter((node): node is Node => node !== null));
    this.root.hidden = false;
  }

  private poiBody(kit: NavKit, poi: Poi, editing: boolean): (Node | null)[] {
    const room = poi.room ? (kit.byId.get(poi.room) as Room | undefined) : undefined;
    const thumb = kit.thumbnailUrl(poi);
    const kind = poi.kind === "manual" ? "Named place" : (poi.category ?? "Object");
    // Without a standing point Go still works: the route panel explains why there is no route.
    const go = this.goButton("Go", { type: "poi", poi });

    return [
      thumb ? el("img", { class: "card-thumb", attrs: { src: thumb, alt: poi.label, loading: "lazy" } }) : null,
      el("div", { class: "card-body" },
        el("span", { class: "card-kicker", text: [kind, room?.label].filter(Boolean).join(" · ") }),
        editing ? this.nameEditor(poi.label, "Save name", (label) => this.hooks.onRenamePoi(poi, label)) : el("h3", { text: poi.label }),
        el("div", { class: "card-meta" }, this.distanceNode),
        go,
        editing ? el("button", {
          class: "card-link danger",
          attrs: { type: "button" },
          text: "Delete this place",
          on: { click: () => this.hooks.onDeletePoi(poi) },
        }) : null,
      ),
    ];
  }

  private roomBody(kit: NavKit, target: Extract<Target, { type: "room" }>, editing: boolean): (Node | null)[] {
    const { room, xy } = target;
    const inside = room.pois.map((id) => kit.byId.get(id) as Poi | undefined).filter((p): p is Poi => !!p && !!p.standing_point);
    const chips = inside.slice(0, MAX_ROOM_CHIPS).map((poi) =>
      el("button", { class: "chip", attrs: { type: "button" }, text: poi.label, on: { click: () => this.hooks.onSelectPoi(poi) } }),
    );
    const go = xy ? this.goButton("Walk here", target) : room.standing_point ? this.goButton("Go", target) : null;
    return [
      el("div", { class: "card-body" },
        el("span", { class: "card-kicker", text: "Room" }),
        editing ? this.nameEditor(room.label, "Save name", (label) => this.hooks.onRenameRoom(room, label)) : el("h3", { text: room.label }),
        el("div", { class: "card-meta" }, el("span", { text: `${Math.round(room.area_m2)} m²` }), this.distanceNode),
        chips.length ? el("div", { class: "card-sub", text: "In this room" }) : null,
        chips.length ? el("div", { class: "chips" }, ...chips) : null,
        go,
        editing && xy ? el("div", { class: "card-sub", text: "Add a named place here" }) : null,
        editing && xy ? this.nameEditor("", "Add place", (label) => this.hooks.onAddPoi(xy, label), "e.g. Meeting Room A") : null,
      ),
    ];
  }

  private pointBody(target: Extract<Target, { type: "point" }>, editing: boolean): (Node | null)[] {
    return [
      el("div", { class: "card-body" },
        el("span", { class: "card-kicker", text: "Floor point" }),
        el("h3", { text: "Outside any named room" }),
        el("div", { class: "card-meta" }, this.distanceNode),
        this.goButton("Walk here", target),
        editing ? el("div", { class: "card-sub", text: "Add a named place here" }) : null,
        editing ? this.nameEditor("", "Add place", (label) => this.hooks.onAddPoi(target.xy, label), "e.g. Meeting Room A") : null,
      ),
    ];
  }

  private goButton(text: string, target: Target): HTMLElement {
    return el("button", {
      class: "go-button",
      attrs: { type: "button" },
      text,
      on: { click: () => this.hooks.onGo(target) },
    });
  }

  private nameEditor(value: string, action: string, onSave: (label: string) => void, placeholder = "Name"): HTMLElement {
    const input = el("input", { class: "name-input", attrs: { type: "text", value, placeholder, "aria-label": "Name", maxlength: "60" } });
    const save = () => {
      const label = input.value.trim();
      if (label) onSave(label);
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") save();
    });
    return el("div", { class: "name-editor" }, input, el("button", { class: "card-link", attrs: { type: "button" }, text: action, on: { click: save } }));
  }
}
