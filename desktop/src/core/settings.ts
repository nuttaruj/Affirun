import { cleanAutopilot, type AutopilotSettings } from "./autopilot";
import { capSeconds } from "./plan/planner";
import { isObj, len } from "./plan/schema";
import {
  AGES,
  ANIMAL_KINDS,
  CLIP_SECONDS,
  DEFAULT_CLIP_DEFAULTS,
  GENDERS,
  MAX_ENTRY_CHARS,
  MAX_LIST_ENTRIES,
  RANDOM,
  SCENES,
  TEXT_STYLES,
  TONES,
  type Character,
  type ClipDefaults,
  type Pronunciation,
  type StyleOverride,
} from "./style/catalog";

/** Where a key is kept: the macOS Keychain, through Electron safeStorage (main process only). */
export const KEY_STORAGE_NOTE = "key เก็บในเครื่องนี้ด้วย Keychain ของ macOS และไม่ถูกส่งมาที่หน้าจอนี้อีก";

export type Provider = "gemini" | "openrouter";
const str = (v: unknown) => (typeof v === "string" ? v : "");
/** Anything but "openrouter" is gemini. */
export const cleanProvider = (v: unknown): Provider => (v === "openrouter" ? "openrouter" : "gemini");
export const MAX_MODEL_ID_CHARS = 200;
export const cleanModelId = (v: unknown): string => str(v).trim().slice(0, MAX_MODEL_ID_CHARS);

const oneOf = <T extends string>(v: unknown, ok: readonly T[], fallback: T): T => (ok.includes(v as T) ? (v as T) : fallback);
function cleanCharacter(v: unknown): Character {
  if (isObj(v) && v.type === "thai_person") return { type: "thai_person", gender: oneOf(v.gender, GENDERS, "female"), age: oneOf(v.age, AGES, "20s") };
  if (isObj(v) && v.type === "animal_3d") return { type: "animal_3d", kind: oneOf(v.kind, ANIMAL_KINDS, "bear") };
  return { type: "none" };
}

const idOf = <T extends string>(v: unknown, ok: readonly T[]): T | undefined => (ok.includes(v as T) ? (v as T) : undefined);

/** A stored per-product override is untrusted: only valid choices (a real id or "random") are kept; anything else means "use the default". */
export function cleanStyleOverride(v: unknown): StyleOverride {
  const o = isObj(v) ? v : {};
  const scene = idOf(o.scene, [...SCENES.map((s) => s.id), RANDOM]);
  const tone = idOf(o.tone, [...TONES.map((t) => t.id), RANDOM]);
  const text = idOf(o.text, [...TEXT_STYLES.map((t) => t.id), RANDOM]);
  return { ...(scene ? { scene } : {}), ...(tone ? { tone } : {}), ...(text ? { text } : {}) };
}

/** Stored JSON is untrusted: every field falls back to its default when missing or invalid. */
export function cleanClipDefaults(v: unknown): ClipDefaults {
  const d = DEFAULT_CLIP_DEFAULTS;
  const o = isObj(v) ? v : {};
  // Both lists go into every planner prompt: at most 50 entries, 40 characters each. A banned word is cut to 40 (a shorter word matches more, never less);
  // a pair with a longer side is dropped, since half a pair would teach the wrong spelling.
  const strings = (x: unknown) =>
    Array.isArray(x)
      ? x
          .filter((s): s is string => typeof s === "string")
          .map((s) => [...s.trim()].slice(0, MAX_ENTRY_CHARS).join(""))
          .filter(Boolean)
          .slice(0, MAX_LIST_ENTRIES)
      : [];
  const pairs = Array.isArray(o.pronunciations)
    ? o.pronunciations
        .flatMap((p): Pronunciation[] => {
          if (!isObj(p) || typeof p.written !== "string" || typeof p.spoken !== "string") return [];
          const written = p.written.trim();
          const spoken = p.spoken.trim();
          return written && spoken && len(written) <= MAX_ENTRY_CHARS && len(spoken) <= MAX_ENTRY_CHARS ? [{ written, spoken }] : [];
        })
        .slice(0, MAX_LIST_ENTRIES)
    : [];
  return {
    scene: oneOf(o.scene, [...SCENES.map((s) => s.id), RANDOM], d.scene),
    tone: oneOf(o.tone, [...TONES.map((t) => t.id), RANDOM], d.tone),
    text: oneOf(o.text, [...TEXT_STYLES.map((t) => t.id), RANDOM], d.text),
    // A 20 or 30 saved before this choice existed was picked by hand and stays; 10 was the old default.
    autoLength: typeof o.autoLength === "boolean" ? o.autoLength : seconds(o.seconds, d.seconds) === d.seconds,
    seconds: seconds(o.seconds, d.seconds),
    character: cleanCharacter(o.character),
    banned: strings(o.banned),
    pronunciations: pairs,
  };
}

const seconds = (v: unknown, dflt: number) => {
  const s = typeof v === "number" ? capSeconds(v) : v;
  return (CLIP_SECONDS as readonly unknown[]).includes(s) ? (s as number) : dflt;
};

export interface AppSettings {
  provider: Provider;
  openrouterModel: string;
  clipDefaults: ClipDefaults;
  autopilot: AutopilotSettings;
}

/** Stored JSON is untrusted: every field falls back to its default. */
export function cleanSettings(v: unknown): AppSettings {
  const o = isObj(v) ? v : {};
  return { provider: cleanProvider(o.provider), openrouterModel: cleanModelId(o.openrouterModel), clipDefaults: cleanClipDefaults(o.clipDefaults), autopilot: cleanAutopilot(o.autopilot) };
}
