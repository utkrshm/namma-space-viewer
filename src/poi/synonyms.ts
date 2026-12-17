// Words that mean the same place, for the place search (src/poi/search.ts).
//
// The pipeline names what it sees in its own words ("sofa", "restroom", "stairwell", "lectern"),
// and people search in theirs ("couch", "loo", "steps", "podium"). Each group below is a set of
// words or phrases that name the same kind of thing indoors. The groups are symmetric: any member
// finds a place named with any other member, scored a little below the place's own word. A word
// may be in more than one group. Phrases ("way out", "projector screen") work as phrases: typed
// with or without the space, they match as a whole, never word by word.
//
// The vocabulary comes from the labels, categories and aliases of the scenes' pois.json (house,
// room, auditorium, the SJT floor) plus the common words for the same things. Plain data: add a
// group, or a word to a group, and the search picks it up.

export const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  // Seating
  ["sofa", "couch", "settee", "lounge", "divan"],
  ["chair", "seat", "seating"],
  ["armchair", "easy chair", "recliner"],
  ["office chair", "desk chair", "swivel chair"],
  ["bench", "pew"],
  ["stool", "bar stool"],

  // Tables and work places
  ["desk", "table", "workstation"],
  ["counter", "worktop", "countertop"],
  ["podium", "lectern", "dais", "rostrum", "pulpit"],
  ["stage", "platform", "riser", "dais"],

  // Sleeping and storage
  ["bed", "cot", "bunk"],
  ["wardrobe", "closet", "cupboard", "almirah", "armoire"],
  ["cabinet", "cupboard"],
  ["shelf", "rack", "shelving", "bookshelf", "bookcase"],
  ["drawer", "chest of drawers", "dresser"],

  // Kitchen and washing
  ["fridge", "refrigerator"],
  ["stove", "cooktop", "hob", "range", "cooker"],
  ["kitchen", "pantry", "kitchenette"],
  ["sink", "basin", "washbasin", "wash basin"],
  ["toilet", "restroom", "washroom", "bathroom", "wc", "loo", "lavatory", "rest room"],

  // Getting around
  ["stairs", "staircase", "stairwell", "steps", "stairway"],
  ["lift", "elevator"],
  ["ramp", "slope"],
  ["exit", "way out", "emergency exit", "fire exit", "exit door"],
  ["door", "doorway", "entrance", "entry", "double doors"],
  ["hall", "corridor", "hallway", "passage", "passageway", "lobby"],
  ["aisle", "walkway", "gangway"],
  ["floor", "level", "storey"],

  // Rooms people ask for
  ["cabin", "office"],
  ["staff room", "staffroom", "faculty room", "common room"],
  ["classroom", "lecture hall", "lecture room"],

  // Screens, sound and light
  ["screen", "projector screen", "projection screen", "display", "monitor", "tv", "television", "telly"],
  ["projector", "beamer"],
  ["speaker", "loudspeaker", "sound system"],
  ["microphone", "mic", "mike"],
  ["light", "lamp", "lighting", "light fixture", "lighting fixture", "spotlight", "spot light", "sconce"],
  ["computer", "pc", "laptop", "desktop"],
  ["blackboard", "chalkboard", "whiteboard", "board"],

  // Safety and services
  ["fire alarm", "alarm", "smoke alarm", "fire alarm pull station"],
  ["fire extinguisher", "extinguisher"],
  ["power outlet", "socket", "plug point", "power socket", "outlet"],
  ["security camera", "cctv", "camera"],

  // Decor and fittings
  ["window", "windowpane"],
  ["painting", "picture", "artwork", "art", "poster"],
  ["plant", "houseplant", "pot plant"],
  ["mirror", "looking glass"],
  ["curtain", "drape", "blind"],
  ["water dispenser", "water cooler", "water fountain"],
];
