import { useEffect, useState } from "react";
import { MAX_CLIPS_PER_DAY, MAX_DAILY_CAP_USD, MIN_DAILY_CAP_USD, type AutopilotView } from "../core/autopilot";
import { fmtUsd } from "../core/clip/format";
import type { Page } from "../core/layout";

/** Digits as typed; saved on blur or Enter so half a number never becomes a limit. */
function Limit({ label, value, min, max, onSave }: { label: string; value: number; min: number; max: number; onSave: (n: number) => void }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const save = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isFinite(n) || n < min || n > max) setText(String(value));
    else if (n !== value) onSave(n);
  };
  return (
    <label className="field">
      {label}
      <input type="number" min={min} max={max} value={text} onChange={(e) => setText(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === "Enter" && save()} />
    </label>
  );
}

export function AutopilotPage({ view, auto, seconds, go }: { view: AutopilotView; auto: boolean; seconds: number; go: (p: Page) => void }) {
  const set = (patch: Parameters<typeof window.affirun.setAutopilot>[0]) => void window.affirun.setAutopilot(patch);
  return (
    <div className="page settings">
      <h1 className="page-title">Autopilot</h1>
      <section className="group" aria-label="สถานะ Autopilot">
        <h2>{view.enabled ? "เปิดอยู่" : "ปิดอยู่"}</h2>
        {/* Off can still mean clips are being finished: say so. */}
        {(view.enabled || view.text !== "ปิดอยู่") && view.text !== "" && (
          <p role="status" className={view.attention ? "notice" : "status-line"}>
            {view.text}
          </p>
        )}
        <p className="num">
          วันนี้ {view.madeToday}/{view.clipsPerDay} คลิป · {fmtUsd(view.spentToday)} จากเพดาน ${view.dailyCapUsd}
        </p>
        {!view.enabled && (
          <div className="banner banner-warn">
            <p>
              เมื่อเปิด ระบบจะสแกนสินค้าและสร้างคลิปเองโดยไม่ถามอีก เสียเงินจริงไม่เกินประมาณ ${view.dailyCapUsd} ต่อวัน และทำต่อเองหลังเปิดแอปใหม่ จนกว่าคุณจะปิด
            </p>
          </div>
        )}
        <button className={`btn${view.enabled ? "" : " btn-primary"}`} onClick={() => set({ enabled: !view.enabled })}>
          {view.enabled ? "ปิด Autopilot" : "เปิด Autopilot"}
        </button>
      </section>
      <section className="group" aria-label="ขีดจำกัดต่อวัน">
        <h2>ขีดจำกัดต่อวัน</h2>
        <Limit label={`จำนวนคลิป (1–${MAX_CLIPS_PER_DAY})`} value={view.clipsPerDay} min={1} max={MAX_CLIPS_PER_DAY} onSave={(n) => set({ clipsPerDay: Math.floor(n) })} />
        <Limit label={`เพดานค่าใช้จ่าย ดอลลาร์สหรัฐ (${MIN_DAILY_CAP_USD}–${MAX_DAILY_CAP_USD})`} value={view.dailyCapUsd} min={MIN_DAILY_CAP_USD} max={MAX_DAILY_CAP_USD} onSave={(n) => set({ dailyCapUsd: n })} />
        <p className="note">นับรวมคลิปที่คุณกดสร้างเอง แต่เพดานนี้หยุดเฉพาะ Autopilot ค่าใช้จ่ายเป็นค่าประมาณ</p>
        <div className="row">
          <span>ความยาวคลิป: {auto ? "ให้ระบบเลือก 10 หรือ 20 วินาที" : `${seconds} วินาที`}</span>
          <button className="btn btn-sm" onClick={() => go("settings")}>
            เปลี่ยนในตั้งค่า
          </button>
        </div>
      </section>
      <p className="note">ทำพร้อมกัน 2 คลิป ไม่ทำสินค้าเดิมซ้ำ และต้องเปิดแอปทิ้งไว้ ระหว่างที่ Autopilot สร้างคลิป จะกดสร้างเองไม่ได้ ตอนนี้ยังไม่โพสต์คลิปให้</p>
    </div>
  );
}
