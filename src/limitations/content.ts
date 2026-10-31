// Per-scene limitations and future scope, written for a non-technical reader.
// `t` (optional) is a capture-video time near the issue; the panel offers a
// "Show in video" button that jumps there in Follow capture mode.
//
// Coverage numbers come from the capture poses (heights assume one camera height ≈ 1.5 m,
// so they are approximate).

export interface Limitation {
  title: string;
  /** What a viewer sees. */
  seen: string;
  /** Why it happens, in plain language. */
  why: string;
  t?: number;
}

export interface SceneNotes {
  /** How this capture covered the scene: the main reason new viewpoints break down. */
  coverage: string;
  limitations: Limitation[];
  future: string[];
}

/** Shown for every scene, above the scene-specific notes. */
export const OVERVIEW = {
  title: "Perfect on the capture path, streaky away from it",
  body: "The twin is tuned until it reproduces every recorded frame, and it is never checked from anywhere else. A phone video covers only a narrow band of viewpoints: one walking line, roughly one height, roughly one tilt. Many different 3D arrangements look identical from inside that band, so the twin settles on one that matches the video. Often things sit at slightly the wrong depth or are made of long, thin brush-strokes. From the recorded viewpoints those mistakes line up and are invisible, which is why Follow capture looks so close to the video. From a new viewpoint they no longer line up and show as streaks and smears. The further you move from the path, the worse it gets.",
};

const NOT_FILMED =
  "The twin is built only from what the phone recorded. Anything the camera never pointed at has no information, so it is left empty instead of being made up.";

const SHARED_FUTURE = {
  coverage:
    "Capture guidance: an on-screen coverage map during recording that shows which parts of the room have been seen from enough angles, so gaps and one-sided areas are caught on the spot.",
  arcs: "Film in slow arcs around furniture and corners, and at two or three heights, instead of one straight pass, so every surface is seen from several sides.",
  prior: "Add shape hints during reconstruction, such as phone depth (LiDAR) or AI depth estimates, so surfaces stay where they really are even between recorded viewpoints.",
  fill: "The pipeline has an experimental gap-filling step. It is switched off in this demo so that everything shown is measured, not invented.",
  reflections:
    "Reflection-aware reconstruction: newer methods separate a surface's own colour from what it reflects, which would keep mirrors, glass and polished wood sharp from every angle.",
};

export const NOTES: Record<string, SceneNotes> = {
  "vyas-room": {
    coverage:
      "This capture is essentially one straight walk down the room (about 9 × 2 m), so most objects were seen from one side only.",
    limitations: [
      {
        title: "Stretching near the mirror",
        seen: "Followed from the capture path, the corner by the wall mirror looks right. Step away and the surfaces around it smear into long streaks, and the cupboard edges pull apart.",
        why: "The phone passed this corner once, quickly, always facing the same way. With so few, so similar viewpoints, its depth is a guess. The guess holds from the path and falls apart from anywhere else.",
        t: 43.7,
      },
      {
        title: "A room inside the mirror",
        seen: "The mirror shows blurry objects that seem to sit behind the glass.",
        why: "The system cannot tell a reflection from a window, so it rebuilds the reflected room as if it really existed behind the wall.",
        t: 43.7,
      },
      {
        title: "Dark holes and spiky fragments",
        seen: "Some corners, and the space above and behind furniture, are black or filled with sharp shards.",
        why: `${NOT_FILMED} At the edge of what was filmed there are only one or two views, so whatever is placed there comes out spiky.`,
      },
    ],
    future: [SHARED_FUTURE.arcs, SHARED_FUTURE.coverage, SHARED_FUTURE.prior, "Detect mirrors and treat them as flat, shiny surfaces instead of openings.", SHARED_FUTURE.fill],
  },

  "room-m-block": {
    coverage:
      "For this 42-second capture the phone stayed within about one square metre and mostly turned on the spot. Turning in place shows what is around you, but gives almost no sense of how far away it is.",
    limitations: [
      {
        title: "Parts of the room are missing",
        seen: "Turning away from the bed shows large black areas and floating fragments where whole parts of the room are absent.",
        why: `Much of the capture points down at the bed and floor. ${NOT_FILMED}`,
        t: 22.5,
      },
      {
        title: "Streaks as soon as you move",
        seen: "Even a step away from the capture position makes surfaces stretch and fall apart into shards.",
        why: "With the phone turning in place, the system had almost nothing to judge distances from, so nearly every surface is at a guessed depth. Those guesses only hold from the spot where the phone stood.",
      },
    ],
    future: [
      "Walk around the room while filming (a slow loop along the walls) instead of turning in place, then add one sweep looking up and one looking down.",
      SHARED_FUTURE.coverage,
      SHARED_FUTURE.prior,
      SHARED_FUTURE.fill,
    ],
  },

  "new-home": {
    coverage:
      "The phone stayed within a band about 15 cm high and always tilted 10–30° downward, so nothing was seen from above, from below, or looking up.",
    limitations: [
      {
        title: "Plain white walls",
        seen: "From the capture path, the walls look clean. From new viewpoints, large plain white walls look blotchy, hazy or slightly wavy.",
        why: "The system works out where a surface is by following small details, such as edges, texture and marks, as the camera moves. A plain white wall has almost none, so its exact position is uncertain. The twin covers it with a soft haze that matches the video but drifts from any other view.",
        t: 191.0,
      },
      {
        title: "Glass panels in the living room",
        seen: "Away from the capture path, the glass partitions show faint doubled images and haze instead of a clean pane.",
        why: "Glass is both see-through and reflective. From each angle the phone saw a different mix of what was behind the glass and what was reflected in it. The system cannot settle on where the glass actually is, so it only looks right from the recorded views.",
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
      SHARED_FUTURE.arcs,
      SHARED_FUTURE.reflections,
      SHARED_FUTURE.prior,
      "Film glossy and glass surfaces slowly and from more angles, so moving reflections can be told apart from the surface itself.",
    ],
  },

  "coorg-bnb": {
    coverage:
      "This is the most varied of the four captures: the phone moved between about 1.1 and 1.8 m high and tilted both up and down. Even so, each piece of furniture was filmed from close by and from one or two sides.",
    limitations: [
      {
        title: "Dining table from a distance",
        seen: "When the dining table is in the video frame, it renders cleanly. Viewed from further away or from another side, its glass top and the chairs around it turn streaky.",
        why: "The table was filmed up close and from one direction. Its glass top adds reflections that change with every step. The twin found an arrangement that reproduces those close-up frames exactly, but it is not the table's true shape, so it breaks up from viewpoints the phone never took.",
        t: 182.0,
      },
      {
        title: "Streaks at the edges of the room",
        seen: "Walls and corners that the phone only passed by stretch into long streaks when viewed from the side.",
        why: "These areas were seen from a single direction, so their depth is a guess that only holds from the capture path.",
      },
    ],
    future: [SHARED_FUTURE.arcs, SHARED_FUTURE.reflections, SHARED_FUTURE.prior, SHARED_FUTURE.coverage],
  },
};
