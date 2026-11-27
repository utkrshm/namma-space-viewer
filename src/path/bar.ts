// The follow-path control bar along the bottom, rebuilt after the captures.studio showcase's
// video bar: a full-width rounded glass bar with a segmented progress line (one segment per stop
// of the capture path, src/path/stops.ts) over a row of previous / play / next buttons and the
// time. Hovering the line thickens it and shows a preview above the pointer (the room's picture
// and the time there); a click jumps. While the path plays and the pointer rests for 3 s away from
// the bar, the bar fades out; any pointer movement brings it back (as on captures.studio).
// The C key still turns follow-path on and off; the bar has no mode button and no stop counter.

import type { PathPlayer } from "./player";

const HIDE_AFTER_MS = 3000;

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

const ICONS = {
  previous: `<svg viewBox="0 0 16 16"><path d="M3.5 3v10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M12.5 3.4v9.2L5.6 8z"/></svg>`,
  next: `<svg viewBox="0 0 16 16"><path d="M12.5 3v10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M3.5 3.4v9.2L10.4 8z"/></svg>`,
  play: `<svg class="icon-play" viewBox="0 0 16 16"><path d="M4.5 3.2v9.6L12.6 8z"/></svg><svg class="icon-pause" viewBox="0 0 16 16"><path d="M4.5 3h2.4v10H4.5zM9.1 3h2.4v10H9.1z"/></svg>`,
};

export interface PathBarHandlers {
  togglePlay(): void;
  previous(): void;
  next(): void;
  seek(t: number): void;
  /** Display name of a room id (for the hover preview). */
  roomName(id: string | null): string;
  /** URL of a picture taken in the room, or null. */
  roomPicture(id: string | null): string | null;
}

export class PathBar {
  private readonly panel = el("div", "path-panel");
  private readonly track = el("div", "path-track");
  private readonly preview = el("div", "path-preview");
  private readonly previewImage = el("img");
  private readonly previewName = el("span", "path-preview-name");
  private readonly previewTime = el("span", "path-preview-time");
  private readonly playButton = el("button", "path-button path-play");
  private readonly time = el("span", "path-time");
  private segments: { fill: HTMLElement; from: number; to: number }[] = [];
  private stopsKey = "";
  private hideTimer = 0;
  private overBar = false;
  private wasPlaying = false;

  constructor(
    private readonly root: HTMLElement,
    private readonly player: PathPlayer,
    private readonly handlers: PathBarHandlers,
  ) {
    const button = (className: string, label: string, icon: string, onClick: () => void) => {
      const node = el("button", `path-button ${className}`);
      node.type = "button";
      node.setAttribute("aria-label", label);
      node.title = label;
      node.innerHTML = icon;
      node.addEventListener("click", onClick);
      return node;
    };
    this.playButton.type = "button";
    this.playButton.innerHTML = ICONS.play;
    this.playButton.addEventListener("click", () => handlers.togglePlay());

    this.previewImage.alt = "";
    this.previewImage.addEventListener("error", () => (this.previewImage.hidden = true));
    const previewText = el("div", "path-preview-text");
    previewText.append(this.previewName, this.previewTime);
    this.preview.append(this.previewImage, previewText);

    this.track.setAttribute("role", "slider");
    this.track.setAttribute("aria-label", "Position on the capture path");
    this.track.addEventListener("pointermove", (event) => this.showPreview(event.clientX));
    this.track.addEventListener("pointerleave", () => this.preview.classList.remove("shown"));
    this.track.addEventListener("pointerdown", (event) => handlers.seek(this.timeAt(event.clientX)));

    const left = el("div", "path-left");
    left.append(
      button("path-previous", "Previous stop (←)", ICONS.previous, () => handlers.previous()),
      this.playButton,
      button("path-next", "Next stop (→)", ICONS.next, () => handlers.next()),
      this.time,
    );
    const row = el("div", "path-row");
    row.append(left);
    const trackWrap = el("div", "path-track-wrap");
    trackWrap.append(this.preview, this.track);
    this.panel.append(trackWrap, row);
    root.append(this.panel);
    root.hidden = true;

    root.addEventListener("pointerenter", () => {
      this.overBar = true;
      this.wake();
    });
    root.addEventListener("pointerleave", () => {
      this.overBar = false;
      this.wake();
    });
    window.addEventListener("pointermove", () => this.wake(), { passive: true });
  }

  /** Redraw from the player's state (call on change and a few times a second). */
  update(): void {
    const p = this.player;
    const span = p.end - p.start;
    this.root.hidden = !(span > 0);
    this.root.classList.toggle("on", p.active);
    this.root.classList.toggle("playing", p.playing);
    this.playButton.setAttribute("aria-label", p.playing ? "Pause (Space)" : "Play (Space)");
    this.playButton.title = this.playButton.getAttribute("aria-label")!;
    this.time.textContent = `${clock(p.t - p.start)} / ${clock(span)}`;
    this.track.setAttribute("aria-valuenow", String(Math.round(((p.t - p.start) / (span || 1)) * 100)));

    const key = p.stops.map((s) => s.t.toFixed(2)).join(",") + `|${p.start}|${p.end}`;
    if (key !== this.stopsKey) this.buildSegments(key);
    for (const segment of this.segments) {
      const share = Math.min(Math.max((p.t - segment.from) / (segment.to - segment.from || 1), 0), 1);
      segment.fill.style.width = `${(share * 100).toFixed(2)}%`;
    }
    if (p.playing !== this.wasPlaying) {
      this.wasPlaying = p.playing;
      this.wake();
    }
  }

  private buildSegments(key: string): void {
    const p = this.player;
    this.stopsKey = key;
    const span = p.end - p.start || 1;
    const starts = p.stops.length ? p.stops.map((s) => s.t) : [p.start];
    this.segments = starts.map((from, i) => ({ fill: el("div", "path-fill"), from, to: i + 1 < starts.length ? starts[i + 1] : p.end }));
    this.track.replaceChildren(
      ...this.segments.map((segment) => {
        const node = el("div", "path-segment");
        node.style.flexGrow = String(Math.max((segment.to - segment.from) / span, 0.001));
        const rail = el("div", "path-rail");
        rail.append(segment.fill);
        node.append(rail);
        return node;
      }),
    );
  }

  private timeAt(clientX: number): number {
    const rect = this.track.getBoundingClientRect();
    const share = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    return this.player.start + share * (this.player.end - this.player.start);
  }

  private showPreview(clientX: number): void {
    const t = this.timeAt(clientX);
    const stop = [...this.player.stops].reverse().find((s) => s.t <= t + 1e-6) ?? this.player.stops[0];
    const room = stop?.room ?? null;
    const picture = this.handlers.roomPicture(room);
    this.previewImage.hidden = !picture;
    if (picture && this.previewImage.getAttribute("src") !== picture) this.previewImage.src = picture;
    this.previewName.textContent = this.handlers.roomName(room);
    this.previewTime.textContent = clock(t - this.player.start);
    // Positions inside the (possibly zoomed) bar: work in the track's own units.
    const rect = this.track.getBoundingClientRect();
    const scale = rect.width / (this.track.offsetWidth || rect.width);
    const width = this.preview.offsetWidth || 180;
    const x = Math.min(Math.max((clientX - rect.left) / scale - width / 2, 0), this.track.offsetWidth - width);
    this.preview.style.transform = `translateX(${x}px)`;
    this.preview.classList.add("shown");
  }

  /** Show the bar; while playing, hide it again after a rest away from it. */
  private wake(): void {
    this.root.classList.remove("idle");
    window.clearTimeout(this.hideTimer);
    if (!this.player.playing || this.overBar) return;
    this.hideTimer = window.setTimeout(() => {
      if (this.player.playing && !this.overBar) this.root.classList.add("idle");
    }, HIDE_AFTER_MS);
  }
}
