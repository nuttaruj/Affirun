/** Clip style as data: Thai label for the UI, English text for the planner prompt. */

export const RANDOM = "random" as const;

export interface Option<T extends string> {
  id: T;
  label: string;
  prompt: string;
}

export const SCENES = [
  { id: "pov", label: "เห็นแค่มือ", prompt: "point-of-view demo" },
  { id: "review_demo", label: "คนรีวิว + สาธิตใช้จริง", prompt: "reviewer demo" },
  { id: "studio", label: "สตูดิโอ / สินค้าอย่างเดียว", prompt: "clean studio product shot" },
  { id: "lifestyle", label: "ไลฟ์สไตล์ในบ้าน", prompt: "lifestyle scene at home" },
] as const satisfies readonly Option<string>[];
export type Scene = (typeof SCENES)[number]["id"];

export const TONES = [
  { id: "hardsell", label: "ขายดุ", prompt: "hard-sell: urgent, punchy, strong call to action" },
  { id: "excited", label: "ตื่นเต้น ว้าว", prompt: "excited and amazed, energetic delivery" },
  { id: "friendly", label: "เป็นกันเอง", prompt: "friendly and casual, like talking to a friend" },
  { id: "trustworthy", label: "น่าเชื่อถือ", prompt: "calm, factual and trustworthy" },
  { id: "fun", label: "สนุก ตลก", prompt: "playful and funny, light humor" },
  { id: "soft", label: "นุ่มนวล ละมุน", prompt: "soft, gentle and soothing" },
] as const satisfies readonly Option<string>[];
export type Tone = (typeof TONES)[number]["id"];

export const TEXT_STYLES = [
  { id: "minimal", label: "มินิมอล", prompt: "minimal: short plain phrases" },
  { id: "promo", label: "โปรแรง", prompt: "promo: bold punchy sales phrases" },
  { id: "cute", label: "น่ารัก", prompt: "cute: friendly playful phrases" },
  { id: "premium", label: "พรีเมียม", prompt: "premium: refined elegant phrases" },
  { id: "clean", label: "คลีน", prompt: "clean: neutral factual phrases" },
  { id: "neon", label: "นีออน", prompt: "neon: trendy energetic phrases" },
  { id: "none", label: "ไม่ใส่", prompt: "no on-screen text will be shown" },
] as const satisfies readonly Option<string>[];
export type TextStyle = (typeof TEXT_STYLES)[number]["id"];

export const optionOf = <T extends string>(list: readonly Option<T>[], id: unknown): Option<T> | undefined => list.find((o) => o.id === id);

export type SceneChoice = Scene | typeof RANDOM;
export type ToneChoice = Tone | typeof RANDOM;
export type TextChoice = TextStyle | typeof RANDOM;

export const GENDERS = ["female", "male"] as const;
export const AGES = ["20s", "30s", "40s+"] as const;
export const ANIMAL_KINDS = ["bear", "cat", "dog", "rabbit"] as const;
export type Gender = (typeof GENDERS)[number];
export type Age = (typeof AGES)[number];
export type AnimalKind = (typeof ANIMAL_KINDS)[number];

export type Character =
  | { type: "none" }
  | { type: "thai_person"; gender: Gender; age: Age }
  | { type: "animal_3d"; kind: AnimalKind };

export const CLIP_SECONDS = [10, 20, 30] as const;
/** Caps on the user's lists: they are sent in every planner prompt, so they cost tokens. */
export const MAX_LIST_ENTRIES = 50;
export const MAX_ENTRY_CHARS = 40;

export interface Pronunciation {
  written: string;
  spoken: string;
}

/** The owner saved defaults (settings.json under userData). */
export interface ClipDefaults {
  scene: SceneChoice;
  tone: ToneChoice;
  text: TextChoice;
  /** The system picks 10 or 20 seconds per product; `seconds` is then not used. */
  autoLength: boolean;
  seconds: number;
  character: Character;
  banned: string[];
  pronunciations: Pronunciation[];
}

/** Per-clip override; the character is per round and cannot be overridden. */
export interface StyleOverride {
  scene?: SceneChoice;
  tone?: ToneChoice;
  text?: TextChoice;
}

/** What one clip uses: no `random` left. This is what a job stores and a resume reuses. */
export interface ResolvedStyle {
  scene: Scene;
  tone: Tone;
  text: TextStyle;
  character: Character;
  banned: string[];
  pronunciations: Pronunciation[];
}

export const DEFAULT_CLIP_DEFAULTS: ClipDefaults = {
  scene: "pov",
  tone: "friendly",
  text: "minimal",
  autoLength: true,
  seconds: 10,
  character: { type: "none" },
  banned: [],
  pronunciations: [],
};

/** The style of a clip started without one: what the planner prompt always said before styles existed (hands only, friendly, no on-screen text). */
export const LEGACY_STYLE: ResolvedStyle = { scene: "pov", tone: "friendly", text: "none", character: { type: "none" }, banned: [], pronunciations: [] };
