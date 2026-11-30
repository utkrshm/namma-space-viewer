// Focus for overlays (search, controls card, plan menu): remember what had the keyboard when one
// opens, and give it back when it closes, so the next key press goes where it went before. When
// nothing had focus (the page itself, as after a click on the 3D view), focus returns to the page
// so the movement keys keep working.

/** Call when an overlay opens; call the returned function when it closes. */
export function rememberFocus(): () => void {
  const before = document.activeElement;
  return () => {
    const active = document.activeElement;
    if (before instanceof HTMLElement && before !== document.body && before.isConnected) before.focus({ preventScroll: true });
    else if (active instanceof HTMLElement && active !== document.body) active.blur();
  };
}
