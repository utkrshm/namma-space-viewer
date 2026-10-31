// "Limitations & future scope" button and panel for the current scene.
//
// Self-contained: mounted with one line in main.ts and talks to the page only through
// window events, so commenting that line out removes it completely.
//   listens:   "scene:change"  detail { id, title }   (main.ts sends it on every scene load)
//   sends:     "capture:goto"  detail { t }           (main.ts seeks the video and follows)
// The current scene at mount time is read from document.body.dataset.scene/sceneTitle.

import "./limitations.css";
import { NOTES, OVERVIEW } from "./content";

export interface SceneChangeDetail {
  id: string;
  title: string;
}

export function mountLimitations(container: HTMLElement): void {
  const root = document.createElement("div");
  root.className = "limits";
  root.innerHTML = `
    <button class="limits-button" type="button" aria-expanded="false" aria-controls="limits-panel">
      <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.2" /><path d="M8 7.2v4M8 4.9v.1" /></svg>
      Limitations
    </button>
    <section class="limits-panel" id="limits-panel" hidden>
      <header class="limits-head">
        <div>
          <span class="limits-kicker">Limitations &amp; future scope</span>
          <h2 class="limits-title"></h2>
        </div>
        <button class="limits-close" type="button" aria-label="Close">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
        </button>
      </header>
      <div class="limits-body"></div>
    </section>`;
  container.append(root);

  const button = root.querySelector<HTMLButtonElement>(".limits-button")!;
  const panel = root.querySelector<HTMLElement>(".limits-panel")!;
  const title = root.querySelector<HTMLElement>(".limits-title")!;
  const body = root.querySelector<HTMLElement>(".limits-body")!;

  const setOpen = (open: boolean) => {
    panel.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
  };

  const render = ({ id, title: sceneTitle }: SceneChangeDetail) => {
    const notes = NOTES[id];
    root.hidden = !notes;
    if (!notes) return;

    title.textContent = sceneTitle;
    body.replaceChildren();

    const overview = document.createElement("section");
    overview.className = "limits-overview";
    overview.innerHTML = `<h3></h3><p></p><p class="limits-coverage"></p>`;
    overview.querySelector("h3")!.textContent = OVERVIEW.title;
    overview.querySelector("p")!.textContent = OVERVIEW.body;
    overview.querySelector(".limits-coverage")!.textContent = notes.coverage;
    body.append(overview);

    for (const item of notes.limitations) {
      const article = document.createElement("article");
      article.className = "limits-item";
      article.innerHTML = `<h3></h3><p class="limits-seen"></p><p class="limits-why"><b>Why</b> </p>`;
      article.querySelector("h3")!.textContent = item.title;
      article.querySelector(".limits-seen")!.textContent = item.seen;
      article.querySelector(".limits-why")!.append(item.why);

      if (item.t !== undefined) {
        const t = item.t;
        const goto = document.createElement("button");
        goto.type = "button";
        goto.className = "limits-goto";
        goto.textContent = "Show in video →";
        goto.addEventListener("click", () => {
          window.dispatchEvent(new CustomEvent("capture:goto", { detail: { t } }));
        });
        article.append(goto);
      }
      body.append(article);
    }

    const future = document.createElement("section");
    future.className = "limits-future";
    future.innerHTML = "<h3>Future scope</h3><ul></ul>";
    const list = future.querySelector("ul")!;
    for (const point of notes.future) {
      const li = document.createElement("li");
      li.textContent = point;
      list.append(li);
    }
    body.append(future);
    body.scrollTop = 0;
  };

  button.addEventListener("click", () => setOpen(button.getAttribute("aria-expanded") !== "true"));
  root.querySelector(".limits-close")!.addEventListener("click", () => setOpen(false));
  window.addEventListener("keydown", (event) => {
    if (event.code === "Escape") setOpen(false);
  });
  // Keys and wheel inside the panel must not fly the camera.
  for (const type of ["keydown", "wheel", "pointerdown"]) {
    panel.addEventListener(type, (event) => event.stopPropagation());
  }

  window.addEventListener("scene:change", (event) => render((event as CustomEvent<SceneChangeDetail>).detail));
  const { scene, sceneTitle } = document.body.dataset;
  if (scene) render({ id: scene, title: sceneTitle ?? "" });
  else root.hidden = true;
}
