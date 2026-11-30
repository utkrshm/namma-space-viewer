// Editing the scenes' places (rename and remove from a label's menu, add with +) is for the
// site's owner only: it is on when the page URL carries `?edit=27072005`, for every scene.
// Otherwise a label's menu offers "Walk to" and "Plan path" instead, and + does nothing.
// This only shapes the interface; it is not access control (the code is public).

const EDIT_KEY = "27072005";

// `location` is missing outside a browser (the Node tests import the keymap): no edit mode there.
export const EDIT_MODE = typeof location !== "undefined" && new URLSearchParams(location.search).get("edit") === EDIT_KEY;
