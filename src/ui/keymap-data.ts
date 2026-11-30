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
  rows: KeyRow[];
}

export const KEYMAP: KeyGroup[] = [
  {
    title: "Movement",
    rows: [
      { keys: ["Drag"], action: "Look around", note: "Drag right to look right, down to look down" },
      { keys: ["W", "↑"], action: "Move forward", note: "Level: only Q / E change the height" },
      { keys: ["S", "↓"], action: "Move back" },
      { keys: ["A", "D"], action: "Move left / right" },
      { keys: ["Q", "E"], action: "Move up / down" },
      { keys: ["Shift"], action: "Move faster", note: "Hold with a move key" },
      { keys: ["Wheel"], action: "Step forward / back" },
      { keys: ["←", "→"], action: "Turn left / right", note: "While the path plays: previous / next stop" },
      { keys: ["Joystick"], action: "Move by dragging the wheel", note: "Bottom right, above the bar" },
    ],
  },
  {
    title: "Capture path",
    rows: [
      { keys: ["C"], action: "Follow the capture path", note: "The camera walks the path the video was taken on" },
      { keys: ["Space"], action: "Play / pause the path" },
      { keys: ["←", "→"], action: "Previous / next stop", note: "While the path plays" },
      { keys: ["Drag"], action: "Pause and look around", note: "Any move pauses; Space goes back to the path" },
    ],
  },
  {
    title: "Navigation",
    rows: [
      { keys: ["F"], action: "Search places" },
      { keys: ["+"], action: "Add a place at the next click" },
      { keys: ["P"], action: "Show / hide places and rooms" },
      { keys: ["Click"], action: "Rename or remove a place", note: "Click its label" },
      { keys: ["Plan"], action: "Jump to a spot", note: "Click the plan; Shift-click to plan a walk" },
    ],
  },
  {
    title: "General",
    rows: [
      { keys: ["?"], action: "Show these controls" },
      { keys: ["Esc"], action: "Close or cancel" },
      { keys: ["Top edge"], action: "Show the header", note: "Move the pointer to the very top" },
    ],
  },
];
