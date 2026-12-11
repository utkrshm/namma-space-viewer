// The phone app's hand-off to the AR screen. When a route is planned (the `nav:route` event from
// src/nav/director.ts), a "Navigate in AR" button appears (the place's name is in the Walk to
// card above it); it passes the destination to the
// Android app through its JavaScript interface `NammaAR.start(json)`:
//
//   {"id": "<POI or room id, or null>", "label": "<name>", "to_xy": [x, y]}
//
// `to_xy` is where the twin's route ends (floor frame of the scene's nav bundle: metres, z up):
// the spot from which a POI is in view, or the point itself. The AR screen routes to the same
// spot from wherever the phone is localised. In a plain browser (no NammaAR) the button says
// the AR view needs the app.

import "./app.css";
import type { PlanFound } from "../nav/planner";

interface NammaArBridge {
  start(destination: string): void;
}

interface RouteDetail {
  id: string | null;
  label: string;
  plan: PlanFound;
}

export function mountAppBridge(): void {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ar-button";
  button.hidden = true;
  button.innerHTML = `
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
      <path d="M9 15l3-7 3 7-3-1.6z" />
    </svg>
    <span>Navigate in AR</span>`;
  document.body.append(button);

  let destination: { id: string | null; label: string; to_xy: [number, number] } | null = null;
  window.addEventListener("nav:route", (event) => {
    const { id, label, plan } = (event as CustomEvent<RouteDetail>).detail;
    const end = plan.view?.stop ?? plan.polyline[plan.polyline.length - 1];
    destination = { id, label, to_xy: [end[0], end[1]] };
    button.hidden = false;
  });

  button.addEventListener("click", () => {
    if (!destination) return;
    const bridge = (window as unknown as { NammaAR?: NammaArBridge }).NammaAR;
    if (bridge) bridge.start(JSON.stringify(destination));
    else button.querySelector("span")!.textContent = "AR needs the Namma Space app";
  });
}
