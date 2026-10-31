// Per-scene limitations and future scope, written for a non-technical reader.
// `t` (optional) is a capture-video time that shows the issue; the panel offers a
// "Show in video" button that jumps there in Follow capture mode.

export interface Limitation {
  title: string;
  /** What a viewer sees. */
  seen: string;
  /** Why it happens, in plain language. */
  why: string;
  t?: number;
}

export interface SceneNotes {
  limitations: Limitation[];
  future: string[];
}

const NOT_FILMED =
  "The twin is built only from what the phone recorded. Anything the camera never pointed at has no information, so it is left empty instead of being made up.";

const FEW_ANGLES =
  "To place something in 3D, the system has to see it from several clearly different angles, in the same way two eyes judge depth. When a spot is seen from only one direction, it can match the video from that direction but has to guess the depth. Those guesses stretch out along the camera's line of sight, so the spot looks pulled or streaky as soon as you step aside.";

const SHARED_FUTURE = {
  coverage:
    "Capture guidance: an on-screen coverage map during recording that shows which parts of the room have been seen from enough angles, so gaps are caught on the spot.",
  arcs: "Walk slow arcs around furniture and corners rather than straight passes, so each surface is seen from several sides.",
  fill: "The pipeline has an experimental gap-filling step. It is switched off in this demo so that everything shown is measured, not invented.",
  reflections:
    "Reflection-aware reconstruction: newer methods separate a surface's own colour from what it reflects, which would keep mirrors, glass and polished wood sharp from every angle.",
};

export const NOTES: Record<string, SceneNotes> = {
  "vyas-room": {
    limitations: [
      {
        title: "Stretching near the mirror",
        seen: "Left of the wardrobe, around the wall mirror, surfaces smear into long streaks and the cupboard edges pull apart when you move away from the camera path.",
        why: `The phone passed this corner only once, moving quickly and always facing the same way. ${FEW_ANGLES}`,
        t: 43.7,
      },
      {
        title: "A room inside the mirror",
        seen: "The mirror shows blurry objects behind the glass.",
        why: "The system cannot tell a reflection from a window, so it rebuilds the reflected room as if it really existed behind the wall.",
        t: 43.7,
      },
      {
        title: "Dark holes and spiky fragments",
        seen: "Some corners, and the space above and behind furniture, are black or filled with sharp shards.",
        why: `${NOT_FILMED} Right at the edge of what was filmed, there are only one or two views, so the few pieces placed there come out spiky.`,
      },
    ],
    future: [SHARED_FUTURE.arcs, SHARED_FUTURE.coverage, "Detect mirrors and treat them as flat, shiny surfaces instead of openings.", SHARED_FUTURE.fill],
  },

  "room-m-block": {
    limitations: [
      {
        title: "Parts of the room are missing",
        seen: "Turning away from the bed shows large black areas and floating fragments where whole parts of the room are absent.",
        why: `This is a short 42-second capture, and much of it points down at the bed and floor. ${NOT_FILMED}`,
        t: 22.5,
      },
      {
        title: "Shards around the gaps",
        seen: "Spiky, scattered fragments float at the boundary between the filmed and unfilmed parts of the room.",
        why: FEW_ANGLES,
      },
    ],
    future: [
      "A longer capture with a slow full turn at eye level, then one sweep looking up and one looking down.",
      SHARED_FUTURE.coverage,
      SHARED_FUTURE.fill,
    ],
  },

  "new-home": {
    limitations: [
      {
        title: "Plain white walls",
        seen: "Large plain white walls look blotchy, hazy or slightly wavy, especially when you move away from where the phone was.",
        why: "The system works out shape by following small details, such as edges, texture and marks, as the camera moves. A plain white wall has almost none, so its exact position is uncertain. The twin covers it with a soft haze that looks right from the original view but drifts from any other.",
        t: 191.0,
      },
      {
        title: "Glass panels in the living room",
        seen: "The glass partitions show faint doubled images and haze instead of a clean, clear pane.",
        why: "Glass is both see-through and reflective. From each angle the phone saw a different mix of what was behind the glass and what was reflected in it, so the system cannot settle on where the glass actually is.",
        t: 27.7,
      },
      {
        title: "Reflections on the polished wood",
        seen: "From the phone's own viewpoint the polished wood looks right, shine included: the TV unit top, the herringbone wall panel and the doors. Step to the side and the reflections smear, stay frozen in place or disappear, leaving a dull or blotchy surface.",
        why: "A reflection is not really on the wood. It shows other things in the room, so it slides across the surface as you move. The twin stores each tiny piece of a surface with a colour that can only shift gently with the viewing angle. That is enough for a soft sheen, but not for a sharp reflection that moves. So for the filmed views it effectively paints the reflection onto the wood, and from a new angle that painted reflection is in the wrong place. The glossy marble floor has the same problem with the ceiling lights, more mildly.",
        t: 290.9,
      },
    ],
    future: [
      SHARED_FUTURE.reflections,
      "Use the phone's depth sensor (LiDAR) or AI depth estimation to give plain walls and glass a definite shape.",
      "Film glossy and glass surfaces from more angles, slowly, so the moving reflections can be told apart from the surface.",
      SHARED_FUTURE.coverage,
    ],
  },

  "coorg-bnb": {
    limitations: [
      {
        title: "Distorted dining table",
        seen: "The glass-topped dining table breaks up into spiky fragments and smears, and nearby chair edges warp.",
        why: "The glass top reflects the windows and ceiling while also showing the wooden frame through it, and both change as the camera moves. The system cannot place the tabletop consistently, so it scatters many small pieces to explain the conflicting views.",
        t: 182.0,
      },
      {
        title: "Streaks at the edges of the room",
        seen: "Near walls and corners filmed only in passing, surfaces stretch into long streaks when viewed from the side.",
        why: FEW_ANGLES,
      },
    ],
    future: [SHARED_FUTURE.reflections, SHARED_FUTURE.arcs, SHARED_FUTURE.coverage],
  },
};
