import { useEffect, useState } from "react";
import type { KeyKind, SettingsView } from "../core/ipc";
import { CLIP_LENGTHS } from "../core/clip/format";
import type { VideoModelInfo } from "../core/openrouter/video";
import { cleanClipDefaults, KEY_STORAGE_NOTE, type Provider } from "../core/settings";
import {
  AGES,
  ANIMAL_KINDS,
  GENDERS,
  RANDOM,
  SCENES,
  TEXT_STYLES,
  TONES,
  type AnimalKind,
  type Character,
  type ClipDefaults,
  type Gender,
  type Option,
} from "../core/style/catalog";
import { AGE_LABEL, ANIMAL_LABEL, GENDER_LABEL } from "./styleText";

export function Choices({ list, blank }: { list: readonly Option<string>[]; blank?: string }) {
  return (
    <>
      {blank !== undefined && <option value="">{blank}</option>}
      {list.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
      <option value={RANDOM}>สุ่ม</option>
    </>
  );
}

interface Props {
  settings: SettingsView;
  onSettings: (s: SettingsView) => void;
  catalog: VideoModelInfo[];
  onCatalog: (m: VideoModelInfo[]) => void;
}

/** Key boxes are write-only: the saved key never comes back, only "is one set". */
function KeyField({ kind, label, settings, onSettings }: { kind: KeyKind; label: string; settings: SettingsView; onSettings: (s: SettingsView) => void }) {
  const [value, setValue] = useState("");
  const [status, setStatus] = useState("");
  const isSet = settings.keys[kind];
  const save = async () => {
    try {
      onSettings(await window.affirun.setKey(kind, value));
      setValue("");
      setStatus("บันทึก key แล้ว");
    } catch (e) {
      setStatus(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, "") : "บันทึก key ไม่สำเร็จ");
    }
  };
  const test = async () => {
    setStatus("กำลังทดสอบ key ...");
    const r = await window.affirun.testGeminiKey();
    setStatus(r.ok ? "key ใช้งานได้" : r.error);
  };
  return (
    <div>
      <label className="field">
        {label} {isSet ? <span className="badge">ตั้งไว้แล้ว</span> : null}
        <input type="password" autoComplete="off" spellCheck={false} placeholder={isSet ? "ใส่ key ใหม่เพื่อแทนที่" : ""} value={value} onChange={(e) => setValue(e.target.value)} />
      </label>
      <div className="row">
        <button className="btn btn-primary btn-sm" disabled={value.trim() === ""} onClick={() => void save()}>
          บันทึก
        </button>
        {kind === "gemini" && (
          <button className="btn btn-sm" disabled={!isSet} onClick={() => void test()}>
            ทดสอบ key
          </button>
        )}
        <button className="btn btn-sm btn-danger" disabled={!isSet} onClick={() => void window.affirun.clearKey(kind).then(onSettings)}>
          ลบ key
        </button>
      </div>
      <p role="status" className="status-line">
        {status}
      </p>
    </div>
  );
}

export function Settings({ settings, onSettings, catalog, onCatalog }: Props) {
  const [draft, setDraft] = useState<ClipDefaults>(settings.clipDefaults);
  const [bannedText, setBannedText] = useState(settings.clipDefaults.banned.join("\n"));
  const [styleStatus, setStyleStatus] = useState("");
  const [orStatus, setOrStatus] = useState("");

  const loadModels = async () => {
    setOrStatus("กำลังโหลดโมเดล ...");
    const r = await window.affirun.loadModels();
    if (!r.ok) {
      setOrStatus(r.error);
      return;
    }
    onCatalog(r.models);
    setOrStatus(r.models.length ? `พบ ${r.models.length} โมเดลที่รองรับเสียง` : "ไม่พบโมเดลที่รองรับเสียงและมีราคาชัดเจน");
    if (settings.openrouterModel && !r.models.some((m) => m.id === settings.openrouterModel)) onSettings(await window.affirun.getSettings());
  };

  useEffect(() => {
    if (settings.provider === "openrouter" && settings.keys.openrouter && catalog.length === 0) void loadModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.provider, settings.keys.openrouter]);

  const saveStyle = async () => {
    try {
      const s = await window.affirun.setClipDefaults(cleanClipDefaults({ ...draft, banned: bannedText.split("\n") }));
      onSettings(s);
      setDraft(s.clipDefaults);
      setBannedText(s.clipDefaults.banned.join("\n"));
      setStyleStatus("บันทึกสไตล์แล้ว");
    } catch {
      setStyleStatus("บันทึกสไตล์ไม่สำเร็จ");
    }
  };
  const patchDraft = (p: Partial<ClipDefaults>) => setDraft((d) => ({ ...d, ...p }));
  const setPron = (i: number, p: Partial<{ written: string; spoken: string }>) =>
    setDraft((d) => ({ ...d, pronunciations: d.pronunciations.map((x, j) => (j === i ? { ...x, ...p } : x)) }));

  return (
    <div className="page settings">
      <h1 className="page-title">ตั้งค่า</h1>
      <section className="group" aria-label="API key">
        <h2>API key</h2>
      {!settings.keyStorageAvailable && <p className="notice">เครื่องนี้เข้ารหัส key ด้วย Keychain ไม่ได้ จึงบันทึก key ไม่ได้</p>}
      <label className="field">
        ผู้ให้บริการสร้างวิดีโอ
        <select value={settings.provider} onChange={(e) => void window.affirun.setProvider(e.target.value as Provider).then(onSettings)}>
          <option value="gemini">Gemini</option>
          <option value="openrouter">OpenRouter</option>
        </select>
      </label>
      <KeyField kind="gemini" label="Gemini API key" settings={settings} onSettings={onSettings} />
      <p className="note">{KEY_STORAGE_NOTE}</p>
      {settings.provider === "openrouter" && (
        <div>
          <KeyField kind="openrouter" label="OpenRouter API key" settings={settings} onSettings={onSettings} />
          <div className="row">
            <button className="btn btn-sm" disabled={!settings.keys.openrouter} onClick={() => void loadModels()}>
              โหลดโมเดล
            </button>
          </div>
          <label className="field">
            โมเดลวิดีโอ (เฉพาะที่รองรับเสียง)
            <select value={settings.openrouterModel} onChange={(e) => void window.affirun.setOpenRouterModel(e.target.value).then(onSettings)}>
              <option value="">-- เลือก --</option>
              {catalog.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name ?? m.id}
                </option>
              ))}
            </select>
          </label>
          <p role="status" className="status-line">
            {orStatus}
          </p>
        </div>
      )}
      </section>
      <section className="group" aria-label="ค่าเริ่มต้นคลิป">
      <h2>ค่าเริ่มต้นคลิป</h2>
      <label className="field">
        ฉาก
        <select value={draft.scene} onChange={(e) => patchDraft({ scene: e.target.value as ClipDefaults["scene"] })}>
          <Choices list={SCENES} />
        </select>
      </label>
      <label className="field">
        โทนการพูด
        <select value={draft.tone} onChange={(e) => patchDraft({ tone: e.target.value as ClipDefaults["tone"] })}>
          <Choices list={TONES} />
        </select>
      </label>
      <label className="field">
        ตัวหนังสือบนคลิป
        <select value={draft.text} onChange={(e) => patchDraft({ text: e.target.value as ClipDefaults["text"] })}>
          <Choices list={TEXT_STYLES} />
        </select>
      </label>
      <label className="field">
        ความยาว
        <select value={draft.autoLength ? "auto" : draft.seconds} onChange={(e) => patchDraft(e.target.value === "auto" ? { autoLength: true } : { autoLength: false, seconds: Number(e.target.value) })}>
          <option value="auto">ให้ระบบเลือก (10 หรือ 20 วินาที ตามสินค้า)</option>
          {CLIP_LENGTHS.map((n) => (
            <option key={n} value={n}>
              {n} วินาที
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        ตัวละคร (ใช้เหมือนกันทุกคลิปในรอบ)
        <select
          value={draft.character.type}
          onChange={(e) =>
            patchDraft({
              character:
                e.target.value === "thai_person" ? { type: "thai_person", gender: "female", age: "20s" } : e.target.value === "animal_3d" ? { type: "animal_3d", kind: "bear" } : { type: "none" },
            })
          }
        >
          <option value="none">ไม่มีตัวละคร</option>
          <option value="thai_person">คนไทย</option>
          <option value="animal_3d">สัตว์ 3D</option>
        </select>
      </label>
      {draft.character.type === "thai_person" && (
        <div className="row">
          <label className="field">
            เพศ
            <select value={draft.character.gender} onChange={(e) => patchDraft({ character: { ...(draft.character as Extract<Character, { type: "thai_person" }>), gender: e.target.value as Gender } })}>
              {GENDERS.map((g) => (
                <option key={g} value={g}>
                  {GENDER_LABEL[g]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            ช่วงวัย
            <select value={draft.character.age} onChange={(e) => patchDraft({ character: { ...(draft.character as Extract<Character, { type: "thai_person" }>), age: e.target.value as (typeof AGES)[number] } })}>
              {AGES.map((a) => (
                <option key={a} value={a}>
                  {AGE_LABEL[a]}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}
      {draft.character.type === "animal_3d" && (
        <label className="field">
          ชนิดสัตว์
          <select value={draft.character.kind} onChange={(e) => patchDraft({ character: { type: "animal_3d", kind: e.target.value as AnimalKind } })}>
            {ANIMAL_KINDS.map((k) => (
              <option key={k} value={k}>
                {ANIMAL_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="field">
        คำต้องห้าม (หนึ่งคำต่อบรรทัด)
        <textarea rows={4} value={bannedText} onChange={(e) => setBannedText(e.target.value)} />
      </label>
      <fieldset className="pron">
        <legend>คำอ่าน (คำเขียน = คำอ่าน)</legend>
        {draft.pronunciations.map((p, i) => (
          <div className="row" key={i}>
            <input aria-label={`คำเขียน ${i + 1}`} value={p.written} onChange={(e) => setPron(i, { written: e.target.value })} />
            <span aria-hidden="true">=</span>
            <input aria-label={`คำอ่าน ${i + 1}`} value={p.spoken} onChange={(e) => setPron(i, { spoken: e.target.value })} />
            <button className="btn btn-sm btn-danger" aria-label={`ลบคำอ่าน ${i + 1}`} onClick={() => patchDraft({ pronunciations: draft.pronunciations.filter((_, j) => j !== i) })}>
              ลบ
            </button>
          </div>
        ))}
        <button className="btn btn-sm" onClick={() => patchDraft({ pronunciations: [...draft.pronunciations, { written: "", spoken: "" }] })}>
          เพิ่มคำอ่าน
        </button>
      </fieldset>
      <div className="row">
        <button className="btn btn-primary btn-sm" onClick={() => void saveStyle()}>
          บันทึกสไตล์
        </button>
      </div>
      <p role="status" className="status-line">
        {styleStatus}
      </p>
      </section>
    </div>
  );
}
