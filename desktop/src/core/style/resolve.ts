import {
  AGES,
  ANIMAL_KINDS,
  GENDERS,
  RANDOM,
  SCENES,
  TEXT_STYLES,
  TONES,
  optionOf,
  type Age,
  type AnimalKind,
  type Character,
  type ClipDefaults,
  type Gender,
  type Option,
  type ResolvedStyle,
  type Scene,
  type StyleOverride,
} from "./catalog";

const REAL_TEXT_STYLES = TEXT_STYLES.filter((t) => t.id !== "none");

function pick<T extends string>(choice: T | typeof RANDOM, options: readonly Option<T>[], rng: () => number): T {
  if (choice !== RANDOM) return choice;
  const i = Math.min(options.length - 1, Math.max(0, Math.floor(rng() * options.length)));
  return options[i]!.id;
}

/**
 * The style of one clip: override wins over defaults, "random" draws from the injected rng (scene, tone, text in that order,
 * only when that category is random). The character always comes from the defaults: one per round.
 * "random" for the text style never lands on "none": only the six real styles are drawn.
 */
export function resolveStyle(defaults: ClipDefaults, override: StyleOverride | undefined, rng: () => number): ResolvedStyle {
  return {
    scene: pick(override?.scene ?? defaults.scene, SCENES, rng),
    tone: pick(override?.tone ?? defaults.tone, TONES, rng),
    text: pick(override?.text ?? defaults.text, REAL_TEXT_STYLES, rng),
    character: defaults.character,
    banned: [...defaults.banned],
    pronunciations: defaults.pronunciations.map((p) => ({ ...p })),
  };
}

const PERSON: Record<Gender, Record<Age, string>> = {
  female: {
    "20s": "a Thai woman in her 20s with shoulder-length straight black hair, wearing a plain white t-shirt and light blue jeans",
    "30s": "a Thai woman in her 30s with a black hair bun, wearing a beige blouse and dark trousers",
    "40s+": "a Thai woman in her 40s with short black hair, wearing a navy cardigan over a cream top",
  },
  male: {
    "20s": "a Thai man in his 20s with short black hair, wearing a plain grey t-shirt and dark jeans",
    "30s": "a Thai man in his 30s with neat short black hair, wearing a light blue shirt and chinos",
    "40s+": "a Thai man in his 40s with short black hair graying at the sides, wearing a dark green polo shirt",
  },
};

/** What a camera that shows only the hands can see: skin tone, sleeve and accessories, never hair or a face. */
const PERSON_HANDS: Record<Gender, Record<Age, string>> = {
  female: {
    "20s": "the smooth light-tan hands of a young Thai woman, in a plain white short sleeve, with a thin silver bracelet",
    "30s": "the light-tan hands of a Thai woman in her 30s, in a beige long sleeve, with a small gold ring",
    "40s+": "the light-tan hands of a Thai woman in her 40s, in a navy cardigan sleeve, with a simple watch",
  },
  male: {
    "20s": "the tan hands of a young Thai man, in a plain grey short sleeve, with a black rubber wristband",
    "30s": "the tan hands of a Thai man in his 30s, in a light blue rolled-up shirt sleeve, with a steel watch",
    "40s+": "the tan hands of a Thai man in his 40s, in a dark green polo sleeve, with a leather watch strap",
  },
};

const ANIMAL: Record<AnimalKind, string> = {
  bear: "a cute 3D-animated brown bear with soft fur, wearing a small yellow hoodie",
  cat: "a cute 3D-animated orange tabby cat with soft fur, wearing a small red scarf",
  dog: "a cute 3D-animated golden dog with soft fur, wearing a small blue bandana",
  rabbit: "a cute 3D-animated white rabbit with soft fur, wearing a small pink sweater",
};

const ANIMAL_PAWS: Record<AnimalKind, string> = {
  bear: "the soft brown furry paws of a cute 3D-animated bear, with a small yellow hoodie cuff",
  cat: "the soft orange striped furry paws of a cute 3D-animated tabby cat, with a small red scarf end",
  dog: "the soft golden furry paws of a cute 3D-animated dog, with a small blue bandana end",
  rabbit: "the soft white furry paws of a cute 3D-animated rabbit, with a small pink sweater cuff",
};

/** Fixed description: the same choice always gives the same words, so every clip of a round names the same character. */
export function characterText(c: Character): string {
  if (c.type === "thai_person") return PERSON[c.gender][c.age];
  if (c.type === "animal_3d") return ANIMAL[c.kind];
  return "";
}

/** The hands-only variant of the same character (no hair, no face), used where only hands or paws are on camera. */
export function handsText(c: Character): string {
  if (c.type === "thai_person") return PERSON_HANDS[c.gender][c.age];
  if (c.type === "animal_3d") return ANIMAL_PAWS[c.kind];
  return "";
}

/** The exact words the planner must repeat in every videoPrompt of this scene; empty when the scene shows no character (studio, or none). */
export function sceneCharacterText(scene: Scene, c: Character): string {
  if (scene === "studio") return "";
  return scene === "pov" ? handsText(c) : characterText(c);
}

/** Scene + character rules (spec item 2): POV shows hands / paws only, studio has no character, review / lifestyle without a character show hands only. */
export function sceneDirective(scene: Scene, character: Character): string {
  const who = characterText(character);
  switch (scene) {
    case "studio":
      return "Scene: clean studio product shot on a plain background. The product alone: no people, no characters, no hands, no faces.";
    case "pov":
      return who
        ? `Scene: point-of-view demo. Show only ${handsText(character)} demonstrating the product; never show a face or hair.`
        : "Scene: point-of-view demo. Hands-only demo: no faces.";
    case "review_demo":
    case "lifestyle": {
      const place = scene === "lifestyle" ? "lifestyle scene inside a home" : "review where the product is shown being used";
      const rule = scene === "review_demo" ? " Never claim personal use or results; describe what is shown." : "";
      return (who ? `Scene: ${place}. ${who} is on camera, speaks to the viewer and demonstrates the product.` : `Scene: ${place}. Only hands are visible demonstrating the product: no faces.`) + rule;
    }
  }
}

/** Why a style cannot be used (an unknown id, an unresolved "random", a bad character), in Thai; null when it is fine. Checked before any request. */
export function styleProblem(s: unknown): string | null {
  const o = (typeof s === "object" && s !== null ? s : {}) as Record<string, unknown>;
  if (!optionOf(SCENES, o.scene)) return `ฉาก "${String(o.scene)}" ไม่ถูกต้อง`;
  if (!optionOf(TONES, o.tone)) return `โทน "${String(o.tone)}" ไม่ถูกต้อง`;
  if (!optionOf(TEXT_STYLES, o.text)) return `ตัวหนังสือ "${String(o.text)}" ไม่ถูกต้อง`;
  const c = o.character as Record<string, unknown> | undefined;
  const okChar =
    c?.type === "none" ||
    (c?.type === "thai_person" && GENDERS.includes(c.gender as Gender) && AGES.includes(c.age as Age)) ||
    (c?.type === "animal_3d" && ANIMAL_KINDS.includes(c.kind as AnimalKind));
  if (!okChar) return "ตัวละครไม่ถูกต้อง";
  if (!Array.isArray(o.banned) || !o.banned.every((w) => typeof w === "string")) return "รายการคำต้องห้ามไม่ถูกต้อง";
  if (!Array.isArray(o.pronunciations) || !o.pronunciations.every((p) => typeof p?.written === "string" && typeof p?.spoken === "string")) return "ตารางคำอ่านไม่ถูกต้อง";
  return null;
}
