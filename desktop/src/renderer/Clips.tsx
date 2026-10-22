import { useEffect, useState } from "react";
import type { ClipView } from "../core/clip/controller";
import { fmtUsd } from "../core/clip/format";
import type { ClipsSnapshot } from "../core/ipc";

/** Reads the clip's bytes from main and plays them through a blob URL that lives as long as the card shows that file. */
export function ClipPlayer({ videoId }: { videoId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let off = false;
    let made: string | null = null;
    void window.affirun.readClip(videoId).then((bytes) => {
      if (off || !bytes) return;
      made = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: "video/mp4" }));
      setUrl(made);
    });
    return () => {
      off = true;
      if (made) URL.revokeObjectURL(made);
      setUrl(null);
    };
  }, [videoId]);
  return url ? <video src={url} controls /> : <p className="muted">กำลังโหลดวิดีโอ ...</p>;
}

const STEPS = ["วางแผน", "สร้างวิดีโอ", "เสร็จแล้ว"];

export function ClipCard({ v, snap }: { v: ClipView; snap: ClipsSnapshot }) {
  const working = v.phase === "running" || v.phase === "resuming";
  const stage = v.phase === "done" || v.stage === "done" ? 2 : v.stage === "generating" ? 1 : 0;
  const copy = () => void navigator.clipboard.writeText([v.caption, (v.hashtags ?? []).join(" "), v.link ?? ""].filter(Boolean).join("\n"));
  return (
    <li className="clip">
      {v.title && <p className="clip-title">{v.title}</p>}
      <p role="status" className="clip-msg">
        {v.message}
        {v.reason ? ` · ${v.reason}` : ""} <span className="clip-cost num">· ค่าใช้จ่ายโดยประมาณ {fmtUsd(v.costUsd)}</span>
      </p>
      {(working || v.phase === "done") && (
        <ol className="steps" aria-label="ขั้นตอนการสร้างคลิป">
          {STEPS.map((s, i) => (
            <li key={s} data-state={v.phase === "done" || i < stage ? "done" : i === stage ? "active" : "todo"}>
              {s}
            </li>
          ))}
        </ol>
      )}
      {v.videoId && <ClipPlayer videoId={v.videoId} />}
      {v.caption && (
        <p className="caption">
          {v.caption} {(v.hashtags ?? []).join(" ")}
        </p>
      )}
      {v.videoId && v.link && <p className="link">ลิงก์แอฟฟิลิเอต: {v.link}</p>}
      <div className="row">
        {v.phase === "paused" && !snap.resuming && !snap.queueRunning && (
          <button className="btn btn-primary btn-sm" onClick={() => void window.affirun.resumeClips()}>
            ทำต่อ
          </button>
        )}
        {v.videoId && (
          <>
            <button className="btn btn-sm" onClick={copy}>
              คัดลอกแคปชัน
            </button>
            <button className="btn btn-sm" onClick={() => void window.affirun.revealClip(v.productId)}>
              แสดงไฟล์ใน Finder
            </button>
          </>
        )}
        {(v.phase === "done" || v.phase === "failed" || v.phase === "needs_reconcile") && (
          <button className="btn btn-sm btn-danger" onClick={() => void window.affirun.removeClip(v.productId)}>
            ลบ
          </button>
        )}
      </div>
    </li>
  );
}

export function QueueBar({
  snap,
  selectedCount,
  summary,
  titleOf,
  canStart,
  lenBad,
  note,
  onStart,
}: {
  snap: ClipsSnapshot;
  selectedCount: number;
  summary: string;
  titleOf: (id: string) => string;
  canStart: boolean;
  lenBad: boolean;
  note: string;
  onStart: () => void;
}) {
  const q = snap.queue;
  return (
    <section className="queue-bar" aria-label="คิวสร้างคลิป">
      {q.running ? (
        <>
          <p role="status" className="num">
            คลิป {q.k}/{q.total} · สำเร็จ {q.ok} · ล้ม {q.failed}
            {q.skipped.length > 0 ? ` · ข้าม ${q.skipped.length}` : ""}
          </p>
          <button className="btn btn-sm" disabled={q.stopping} onClick={() => void window.affirun.stopQueue()}>
            {q.stopping ? "กำลังหยุด (คลิปที่ทำอยู่จะจบก่อน)" : "หยุดคิว"}
          </button>
        </>
      ) : q.pending > 0 ? (
        <>
          <p role="status" className="num">
            {q.stopReason ? `${q.stopReason} · ` : ""}คิวค้าง {q.pending} คลิป{q.lengths ? ` · ความยาว ${q.lengths}` : ""}
          </p>
          <div className="row">
            <button className="btn btn-primary btn-sm" disabled={snap.resuming} onClick={() => void window.affirun.resumeQueue()}>
              ทำต่อ
            </button>
            <button className="btn btn-sm" onClick={() => void window.affirun.clearQueue()}>
              ล้างคิว
            </button>
          </div>
        </>
      ) : selectedCount > 0 ? (
        <>
          <p className="num">
            เลือก {selectedCount} สินค้า · {summary}
          </p>
          <p className="note">กดเริ่มสร้าง = ยืนยันสร้างทุกคลิปในรอบนี้ (เสียเงินตามจริง) ทำทีละคลิป</p>
          {lenBad && <p className="note">ความยาวที่เลือกโมเดลนี้ไม่รองรับ</p>}
          {note && <p className="note">{note}</p>}
          <button className="btn btn-primary" disabled={!canStart || lenBad || snap.resuming} onClick={onStart}>
            เริ่มสร้าง {selectedCount} คลิป
          </button>
        </>
      ) : (
        <div className="row">
          <p role="status" className="num">
            {q.stopReason ? `${q.stopReason} · ` : ""}คิวเสร็จ · สำเร็จ {q.ok} · ล้ม {q.failed}
            {q.skipped.length > 0 ? ` · ข้าม ${q.skipped.length}` : ""}
          </p>
          <button className="btn btn-sm" onClick={() => void window.affirun.dismissQueueSummary()}>
            ปิด
          </button>
        </div>
      )}
      <div aria-live="polite">
        {q.skipped.length > 0 && (
          <ul className="skips">
            {q.skipped.map((s) => (
              <li key={s.productId}>
                ข้าม {titleOf(s.productId)}: {s.reason}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
