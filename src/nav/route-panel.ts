// The route panel: destination, length and time, turn-by-turn steps, and the Start / Pause /
// Cancel buttons of the guided walk. Also shows why no route exists.

import { el, formatDuration, formatMetres } from "./dom";
import type { NavRouteFound, RouteStep } from "./kit/navkit.js";

export const WALK_SPEED_M_S = 1.2;

export interface RoutePanelHooks {
  onStart(): void;
  onPause(): void;
  onCancel(): void;
}

export class RoutePanel {
  readonly root = el("section", { class: "route-panel", attrs: { "aria-live": "polite" } });
  private stepNodes: HTMLElement[] = [];
  private stepEnds: number[] = [];
  private startButton: HTMLButtonElement | null = null;
  private pauseButton: HTMLButtonElement | null = null;
  private remaining: HTMLElement | null = null;
  private totalM = 0;
  private active = -1;

  constructor(private readonly hooks: RoutePanelHooks) {
    this.root.hidden = true;
  }

  hide(): void {
    this.root.hidden = true;
    this.stepNodes = [];
  }

  /** `note` is a caveat to show above the steps, e.g. that the route starts from the nearest floor. */
  showRoute(title: string, route: NavRouteFound, note: string | null): void {
    this.totalM = route.length_m;
    this.active = -1;
    this.stepEnds = [];
    let end = 0;
    for (const step of route.steps) {
      end += step.go_m;
      this.stepEnds.push(end);
    }

    this.startButton = el("button", { class: "go-button", attrs: { type: "button" }, text: "Start walk", on: { click: () => this.hooks.onStart() } });
    this.pauseButton = el("button", { class: "ghost-button", attrs: { type: "button" }, text: "Pause", on: { click: () => this.hooks.onPause() } });
    this.pauseButton.hidden = true;
    this.remaining = el("span", { class: "route-remaining" });
    this.stepNodes = route.steps.map((step, i) => this.stepNode(step, i));

    const noteNode = note ? el("p", { class: "card-note", text: note }) : null;
    this.root.replaceChildren(
      el("header", { class: "route-head" },
        el("div", {},
          el("span", { class: "card-kicker", text: "Route to" }),
          el("h3", { text: title }),
        ),
        el("button", { class: "card-close", attrs: { type: "button", "aria-label": "Cancel route" }, text: "×", on: { click: () => this.hooks.onCancel() } }),
      ),
      el("div", { class: "route-stats" },
        el("strong", { text: formatMetres(route.length_m) }),
        el("span", { text: `about ${formatDuration(route.length_m / WALK_SPEED_M_S)} on foot` }),
        this.remaining,
      ),
      ...(noteNode ? [noteNode] : []),
      el("ol", { class: "route-steps" }, ...this.stepNodes),
      el("div", { class: "route-actions" }, this.startButton, this.pauseButton),
    );
    this.root.hidden = false;
  }

  showError(title: string, reason: string): void {
    this.stepNodes = [];
    this.root.replaceChildren(
      el("header", { class: "route-head" },
        el("div", {},
          el("span", { class: "card-kicker danger", text: "No route" }),
          el("h3", { text: title }),
        ),
        el("button", { class: "card-close", attrs: { type: "button", "aria-label": "Dismiss" }, text: "×", on: { click: () => this.hooks.onCancel() } }),
      ),
      el("p", { class: "route-error", text: reason }),
    );
    this.root.hidden = false;
  }

  /** The walk is running (`walking`), paused, or not started. */
  setWalking(walking: boolean, paused: boolean): void {
    if (!this.startButton || !this.pauseButton) return;
    this.startButton.hidden = walking;
    this.startButton.textContent = "Start walk";
    this.pauseButton.hidden = !walking;
    this.pauseButton.textContent = paused ? "Resume" : "Pause";
  }

  /** Highlight the step being walked and show the distance left (metres along the route). */
  setProgress(walkedM: number | null): void {
    if (!this.remaining) return;
    if (walkedM === null) {
      this.remaining.textContent = "";
      this.mark(-1);
      return;
    }
    this.remaining.textContent = `${formatMetres(Math.max(0, this.totalM - walkedM))} left`;
    const index = this.stepEnds.findIndex((end) => walkedM < end);
    this.mark(index === -1 ? this.stepEnds.length - 1 : index);
  }

  private mark(index: number): void {
    if (index === this.active) return;
    this.active = index;
    this.stepNodes.forEach((node, i) => node.classList.toggle("current", i === index));
    this.stepNodes[index]?.scrollIntoView({ block: "nearest" });
  }

  private stepNode(step: RouteStep, index: number): HTMLElement {
    const arrow = step.turn === "left" ? "↰" : step.turn === "right" ? "↱" : "⚑";
    return el("li", { class: "route-step", attrs: { "data-index": String(index) } },
      el("span", { class: "step-arrow", text: arrow }),
      el("span", { text: step.text }),
    );
  }
}
