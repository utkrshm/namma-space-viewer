// The follow-path bar at the bottom centre, in place of a video control bar. Collapsed it is one
// button, "Follow path F". On, it grows a play / pause button, a thin progress line with a tick
// per stop (click to jump), the time, and the room of the current stop.

import type { PathPlayer } from "./player";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export interface PathBarHandlers {
  toggleMode(): void;
  togglePlay(): void;
  seek(t: number): void;
  /** Display name of a room id. */
  roomName(id: string | null): string;
}

export class PathBar {
  private readonly modeButton = el("button", "path-mode");
  private readonly playButton = el("button", "path-play");
  private readonly track = el("div", "path-track");
  private readonly fill = el("div", "path-fill");
  private readonly ticks = el("div", "path-ticks");
  private readonly time = el("span", "path-time");
  private readonly where = el("span", "path-where");
  private stopsKey = "";

  constructor(
    private readonly root: HTMLElement,
    private readonly player: PathPlayer,
    private readonly handlers: PathBarHandlers,
  ) {
    this.modeButton.type = "button";
    this.modeButton.innerHTML = `<span class="dot dot-capture"></span><span class="path-mode-text">Follow path</span><kbd>F</kbd>`;
    this.modeButton.addEventListener("click", () => handlers.toggleMode());

    this.playButton.type = "button";
    this.playButton.innerHTML = `<svg class="icon-play" viewBox="0 0 16 16"><path d="M5 3.2v9.6L12.6 8z"/></svg><svg class="icon-pause" viewBox="0 0 16 16"><path d="M4.5 3h2.4v10H4.5zM9.1 3h2.4v10H9.1z"/></svg>`;
    this.playButton.addEventListener("click", () => handlers.togglePlay());

    this.track.append(this.fill, this.ticks);
    this.track.setAttribute("role", "slider");
    this.track.setAttribute("aria-label", "Position on the capture path");
    this.track.addEventListener("pointerdown", (event) => {
      const rect = this.track.getBoundingClientRect();
      const share = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
      handlers.seek(player.start + share * (player.end - player.start));
    });

    const extra = el("div", "path-extra");
    extra.append(this.playButton, this.track, this.time, this.where);
    root.append(this.modeButton, extra);
    root.hidden = true;
  }

  /** Redraw from the player's state (call on change and a few times a second). */
  update(): void {
    const p = this.player;
    this.root.hidden = p.end <= p.start;
    this.root.classList.toggle("on", p.active);
    this.root.classList.toggle("playing", p.playing);
    this.modeButton.setAttribute("aria-pressed", String(p.active));
    this.playButton.setAttribute("aria-label", p.playing ? "Pause" : "Play");

    const span = p.end - p.start || 1;
    const share = (p.t - p.start) / span;
    this.fill.style.width = `${(Math.min(Math.max(share, 0), 1) * 100).toFixed(2)}%`;
    this.track.setAttribute("aria-valuenow", String(Math.round(share * 100)));
    this.time.textContent = `${clock(p.t - p.start)} / ${clock(span)}`;
    const stop = p.stops[p.stopIndex];
    this.where.textContent = stop ? `${this.handlers.roomName(stop.room)} · ${p.stopIndex + 1}/${p.stops.length}` : "";
    this.root.classList.toggle("detached", p.active && !p.isAttached);

    const key = p.stops.map((s) => s.t.toFixed(2)).join(",");
    if (key !== this.stopsKey) {
      this.stopsKey = key;
      this.ticks.replaceChildren(
        ...p.stops.slice(1).map((s) => {
          const tick = el("i");
          tick.style.left = `${(((s.t - p.start) / span) * 100).toFixed(2)}%`;
          return tick;
        }),
      );
    }
  }
}
