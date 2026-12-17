// The keymap shown by the "See controls" card (src/ui/keymap.ts), in groups. No DOM here.


export interface KeyRow {
  /** Key caps, e.g. ["W", "↑"]; text in the "action" form ("Drag") is shown as a plain chip. */
  keys: string[];
  action: string;
  /** Small print under the action. */
  note?: string;
}

export interface KeyGroup {
  title: string;
  /** Column of the card: Movement alone on the left, the rest stacked on the right. */
  column: "left" | "right";
  rows: KeyRow[];
}

/** The keymap; edit mode (src/edit-mode.ts) adds + and changes what a label click does. */
export function keymap(editing: boolean): KeyGroup[] {
  return [
    {
      title: "Movement",
      column: "left",
      rows: [
        { keys: ["Click"], action: "Look around with the mouse", note: "Click again to get the pointer back" },
        { keys: ["Drag"], action: "Look around", note: "Drag right to look right, down to look down" },
        { keys: ["W", "↑"], action: "Move forward", note: "Level: only Q / E change the height" },
        { keys: ["S", "↓"], action: "Move back" },
        { keys: ["A", "←"], action: "Move left" },
        { keys: ["D", "→"], action: "Move right" },
        { keys: ["Q", "E"], action: "Move up / down", note: "Off the floor, hover; come down to stand" },
        { keys: ["␣", "J"], action: "Jump", note: "Land on a bed or table; walk off to drop" },
        { keys: ["Shift"], action: "Move faster", note: "Hold with a move key" },
        { keys: ["Wheel"], action: "Step forward / back" },
        { keys: ["Joystick"], action: "Look around by dragging the wheel", note: "Bottom right; keys still move" },
      ],
    },
    {
      title: "Capture path",
      column: "right",
      rows: [
        { keys: ["C"], action: "Follow the capture path", note: "The camera walks the path the video was taken on" },
        { keys: ["P"], action: "Play / pause the path" },
        { keys: ["Drag"], action: "Pause and look around", note: "Any move pauses; P goes back to the path" },
      ],
    },
    {
      title: "Navigation",
      column: "right",
      rows: [
        { keys: ["F"], action: "Search places" },
        { keys: ["G"], action: "Open / close Walk to", note: "Go to a place" },
        { keys: ["R"], action: "Open / close Rooms" },
        ...(editing ? [{ keys: ["+"], action: "Add a place at the next click" }] : []),
        { keys: ["L"], action: "Show / hide places and rooms", note: "Their labels" },
        editing
          ? { keys: ["Click"], action: "Rename or remove a place", note: "Click its label" }
          : { keys: ["Click"], action: "Walk to a place, get directions, or plan the path", note: "Click its label" },
        { keys: ["Plan"], action: "Walk, get directions or jump to a spot", note: "Click the plan, then choose; drag on it to move along" },
        { keys: ["Esc"], action: "End directions", note: "Also drops the route" },
      ],
    },
    {
      title: "General",
      column: "right",
      rows: [
        { keys: ["?"], action: "Show these controls" },
        { keys: ["Esc"], action: "Close or cancel" },
        { keys: ["Top edge"], action: "Show the header", note: "Move the pointer to the very top" },
      ],
    },
  ];
}

/** Outside edit mode, as visitors see it. */
export const KEYMAP: KeyGroup[] = keymap(false);
