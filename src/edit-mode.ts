// Editing the scenes' places (rename and remove from a label's menu, add with +, rename rooms) is
// for the site's owner only. The key is never in this code: the page sends what `?edit=<key>`
// carries to /api/edit (functions/api/edit.ts in production, vite.config.ts locally), which
// compares it with the EDIT_TOKEN secret, and edit mode is on only when that says yes.
//
// The key is kept for this tab (sessionStorage), so a reload stays in edit mode, and removed from
// the address bar so it does not leak through screenshots, history or shared links. Without edit
// mode a label's menu offers "Walk to" and "Plan path" instead, and + does nothing.

const STORE = "gausswalk.edit-key";

let key: string | null = null;
let on = false;

/** True once the server has accepted this tab's key. */
export function editMode(): boolean {
  return on;
}

/** The accepted key, for requests that change the scene's data; null outside edit mode. */
export function editKey(): string | null {
  return on ? key : null;
}

/** Read `?edit=` (or this tab's stored key), ask the server, and turn edit mode on if it agrees. */
export async function checkEditMode(): Promise<boolean> {
  const url = new URL(location.href);
  const fromUrl = url.searchParams.get("edit");
  if (fromUrl !== null) {
    url.searchParams.delete("edit");
    history.replaceState(history.state, "", url);
  }
  key = fromUrl || session("get");
  if (!key) return false;
  try {
    const response = await fetch("/api/edit", { method: "POST", headers: { "X-Edit-Key": key }, cache: "no-store" });
    on = response.ok;
  } catch {
    on = false;
  }
  session(on ? "set" : "remove");
  return on;
}

function session(action: "get" | "set" | "remove"): string | null {
  try {
    if (action === "get") return sessionStorage.getItem(STORE);
    if (action === "set" && key) sessionStorage.setItem(STORE, key);
    if (action === "remove") sessionStorage.removeItem(STORE);
  } catch {
    // Storage blocked: edit mode lasts until the next reload.
  }
  return null;
}
