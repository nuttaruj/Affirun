import {
  AGES,
  RANDOM,
  SCENES,
  TEXT_STYLES,
  TONES,
  optionOf,
  type AnimalKind,
  type Character,
  type ClipDefaults,
  type Gender,
  type Option,
  type StyleOverride,
} from "../core/style/catalog";

export const GENDER_LABEL: Record<Gender, string> = { female: "หญิง", male: "ชาย" };
export const ANIMAL_LABEL: Record<AnimalKind, string> = { bear: "หมี", cat: "แมว", dog: "หมา", rabbit: "กระต่าย" };
export const AGE_LABEL: Record<(typeof AGES)[number], string> = { "20s": "อายุ 20+", "30s": "อายุ 30+", "40s+": "อายุ 40+" };

/** A per-product change: any of scene / tone / text. Missing = the default. Length is global, never per product. */
export type Tweak = StyleOverride;

/** Keeps only the fields that differ from "use the default"; null when nothing is left. */
export function cleanTweak(t: Tweak | undefined): Tweak | null {
  const out: Tweak = {};
  if (t?.scene) out.scene = t.scene;
  if (t?.tone) out.tone = t.tone;
  if (t?.text) out.text = t.text;
  return Object.keys(out).length > 0 ? out : null;
}

export const labelOf = (list: readonly Option<string>[], id: string) => (id === RANDOM ? "สุ่ม" : (optionOf(list, id)?.label ?? id));

export function characterLabel(c: Character): string {
  if (c.type === "thai_person") return `คนไทย ${GENDER_LABEL[c.gender]} ${AGE_LABEL[c.age]}`;
  if (c.type === "animal_3d") return `สัตว์ 3D ${ANIMAL_LABEL[c.kind]}`;
  return "ไม่มีตัวละคร";
}

export function summaryOf(d: ClipDefaults): string {
  return `ฉาก ${labelOf(SCENES, d.scene)} · โทน ${labelOf(TONES, d.tone)} · ตัวหนังสือ ${labelOf(TEXT_STYLES, d.text)} · ${d.autoLength ? "ระบบเลือกความยาว" : `${d.seconds} วินาที`} · ${characterLabel(d.character)}`;
}
