import { useEffect, useRef, useState } from "react";
import type { ClipView } from "../core/clip/controller";
import { fmtUsd } from "../core/clip/format";
import type { ClipsSnapshot } from "../core/ipc";
import { CLIP_FILTERS, CLIP_STATUS_LABEL, clipStatusOf, filterClips, videoSources, type ClipFilter } from "./model";
import { CopyButton, Drawer } from "./ui";

/** The bytes of one clip as a blob URL that lives as long as the caller shows that file. `enabled` false = not read yet. */
function useClipUrl(videoId: string | undefined, enabled: boolean): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!videoId || !enabled) return;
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
  }, [videoId, enabled]);
  return url;
}

export function ClipPlayer({ videoId }: { videoId: string }) {
  const url = useClipUrl(videoId, true);
  return url ? <video src={url} controls /> : <p className="muted">กำลังโหลดวิดีโอ ...</p>;
}

/** The video's first frame (preload=metadata), read only once the tile scrolls into view. */
function ClipThumb({ videoId }: { videoId: string | undefined }) {
  const box = useRef<HTMLDivElement | null>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el || near) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setNear(true);
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  const url = useClipUrl(videoId, near);
  return (
    <div ref={box} className="clip-thumb">
      {url ? <video src={`${url}#t=0.1`} preload="metadata" muted tabIndex={-1} /> : null}
    </div>
  );
}

const STEPS = ["วางแผน", "สร้างวิดีโอ", "เสร็จแล้ว"];

function StepStrip({ v }: { v: ClipView }) {
  const stage = v.phase === "done" || v.stage === "done" ? 2 : v.stage === "generating" ? 1 : 0;
  return (
    <ol className="steps" aria-label="ขั้นตอนการสร้างคลิป">
      {STEPS.map((s, i) => (
        <li key={s} data-state={v.phase === "done" || i < stage ? "done" : i === stage ? "active" : "todo"}>
          {s}
        </li>
      ))}
    </ol>
  );
}

function StatusBadge({ v }: { v: ClipView }) {
  const st = clipStatusOf(v.phase);
  return <span className={`status status-${st}`}>{CLIP_STATUS_LABEL[st]}</span>;
}

function ClipTile({ v, onOpen }: { v: ClipView; onOpen: () => void }) {
  const st = clipStatusOf(v.phase);
  return (
    <li className="clip-tile">
      <button className="clip-open" onClick={onOpen} aria-label={`เปิดคลิป ${v.title ?? v.productId}`}>
        <ClipThumb videoId={v.videoId} />
        <div className="clip-info">
          <StatusBadge v={v} />
          <p className="clip-title" title={v.title}>
            {v.title ?? v.productId}
          </p>
          {st === "making" && <StepStrip v={v} />}
          {(st === "failed" || st === "paused") && <p className="note clip-reason">{v.reason ?? v.message}</p>}
          <p className="note num">ค่าใช้จ่ายโดยประมาณ {fmtUsd(v.costUsd)}</p>
        </div>
      </button>
    </li>
  );
}

function ClipDetail({ v, snap, hasProduct, onJump, onClose }: { v: ClipView; snap: ClipsSnapshot; hasProduct: boolean; onJump: () => void; onClose: () => void }) {
  const sources = videoSources(v);
  const [pick, setPick] = useState(0);
  const src = sources[Math.min(pick, sources.length - 1)];
  const st = clipStatusOf(v.phase);
  const caption = [v.caption, (v.hashtags ?? []).join(" "), v.link ?? ""].filter(Boolean).join("\n");
  return (
    <Drawer title="รายละเอียดคลิป" onClose={onClose}>
      <div className="row">
        <StatusBadge v={v} />
        <span className="note num">ค่าใช้จ่ายโดยประมาณ {fmtUsd(v.costUsd)}</span>
        {v.seconds !== undefined && <span className="note num">{v.seconds} วินาที</span>}
      </div>
      <p role="status" className="clip-msg">
        {v.message}
        {v.reason ? ` · ${v.reason}` : ""}
      </p>
      {(st === "making" || st === "done") && <StepStrip v={v} />}
      {src && (
        <>
          {sources.length > 1 && (
            <div className="seg" role="group" aria-label="เลือกวิดีโอ">
              {sources.map((s, i) => (
                <button key={s.id} className={i === pick ? "on" : ""} aria-pressed={i === pick} onClick={() => setPick(i)}>
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <div className="player">
            <ClipPlayer key={src.id} videoId={src.id} />
          </div>
        </>
      )}
      {v.caption && (
        <>
          <h3 className="sub">แคปชัน</h3>
          <p className="caption">
            {v.caption} {(v.hashtags ?? []).join(" ")}
          </p>
        </>
      )}
      <h3 className="sub">สินค้าต้นทาง</h3>
      <p className="clip-title">{v.title ?? v.productId}</p>
      {v.link && (
        <div className="kv">
          <span className="k">ลิงก์แอฟฟิลิเอต</span>
          <span className="v link-line">
            <span className="link-text" title={v.link}>
              {v.link}
            </span>
            <CopyButton text={v.link} />
          </span>
        </div>
      )}
      <div className="row">
        <button className="btn btn-sm" disabled={!hasProduct} title={hasProduct ? undefined : "ไม่พบสินค้านี้ในรายการ"} onClick={onJump}>
          ไปที่สินค้า
        </button>
        {v.phase === "paused" && !snap.resuming && !snap.queueRunning && (
          <button className="btn btn-primary btn-sm" onClick={() => void window.affirun.resumeClips()}>
            ทำต่อ
          </button>
        )}
        {v.videoId && (
          <>
            {caption && <CopyButton text={caption} label="คัดลอกแคปชัน" />}
            <button className="btn btn-sm" onClick={() => void window.affirun.revealClip(v.productId)}>
              แสดงไฟล์ใน Finder
            </button>
          </>
        )}
        {(v.phase === "done" || v.phase === "failed" || v.phase === "needs_reconcile") && (
          <button
            className="btn btn-sm btn-danger"
            onClick={() => {
              void window.affirun.removeClip(v.productId);
              onClose();
            }}
          >
            ลบ
          </button>
        )}
      </div>
    </Drawer>
  );
}

interface ClipsPageProps {
  snap: ClipsSnapshot;
  filter: ClipFilter;
  setFilter: (f: ClipFilter) => void;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  hasProduct: (productId: string) => boolean;
  onJump: (productId: string) => void;
}

export function ClipsPage({ snap, filter, setFilter, openId, setOpenId, hasProduct, onJump }: ClipsPageProps) {
  const shown = filterClips(snap.views, filter);
  const open = openId ? snap.views.find((v) => v.productId === openId) : undefined;
  return (
    <div className="page">
      <h1 className="page-title">คลิป</h1>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="กรองคลิป">
          {CLIP_FILTERS.map((f) => (
            <button key={f.id} className={filter === f.id ? "on" : ""} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        <span className="muted num">
          {shown.length} คลิป · ค่าใช้จ่ายรวมโดยประมาณ {fmtUsd(snap.totalCostUsd)}
        </span>
      </div>
      {snap.notice && (
        <p role="status" className="status-line">
          {snap.notice}
        </p>
      )}
      {snap.views.length === 0 ? (
        <p className="empty">ยังไม่มีคลิป เลือกสินค้าที่หน้า สินค้า แล้วกด สร้างคลิป</p>
      ) : shown.length === 0 ? (
        <p className="empty">ไม่มีคลิปในสถานะนี้</p>
      ) : (
        <ul className="clip-grid">
          {shown.map((v) => (
            <ClipTile key={v.productId} v={v} onOpen={() => setOpenId(v.productId)} />
          ))}
        </ul>
      )}
      {open && <ClipDetail key={open.productId} v={open} snap={snap} hasProduct={hasProduct(open.productId)} onJump={() => onJump(open.productId)} onClose={() => setOpenId(null)} />}
    </div>
  );
}

export const AUTO_WAIT_TEXT = "Autopilot กำลังทำงานอยู่ ถ้าจะสร้างเอง ให้ปิด Autopilot แล้วรอคลิปที่ทำอยู่เสร็จก่อน";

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
      {snap.autoRunning && <p className="note">{AUTO_WAIT_TEXT}</p>}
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
            <button className="btn btn-primary btn-sm" disabled={snap.resuming || snap.autoRunning} onClick={() => void window.affirun.resumeQueue()}>
              ทำต่อ
            </button>
            <button className="btn btn-sm" disabled={snap.autoRunning} onClick={() => void window.affirun.clearQueue()}>
              ล้างคิว
            </button>
          </div>
        </>
      ) : selectedCount > 0 ? (
        <>
          <p className="num">
            เลือก {selectedCount} สินค้า · {summary}
          </p>
          <p className="note">กดเริ่มสร้าง = ยืนยันสร้างทุกคลิปในรอบนี้ (เสียเงินตามจริง) ทำพร้อมกันครั้งละ 2 คลิป</p>
          {lenBad && <p className="note">ความยาวที่เลือกโมเดลนี้ไม่รองรับ</p>}
          {note && <p className="note">{note}</p>}
          <button className="btn btn-primary" disabled={!canStart || lenBad || snap.resuming || snap.autoRunning} onClick={onStart}>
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
