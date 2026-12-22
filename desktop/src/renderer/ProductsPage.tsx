import { useEffect, useMemo, useState } from "react";
import type { ClipsSnapshot, ScanState, SettingsView } from "../core/ipc";
import type { Page } from "../core/layout";
import type { ProductsSnapshot } from "../core/store/productStore";
import type { Product } from "../core/research/shopee";
import type { ClipDefaults } from "../core/style/catalog";
import { AUTO_WAIT_TEXT, QueueBar } from "./Clips";
import { ProductCard } from "./ProductCard";
import { ProductDrawer } from "./ProductDrawer";
import { checklistOf, FILTERS, lastScanAt, SORTS, visibleRows, type ProductFilter, type ProductSort, type StepId } from "./model";
import { fmtDateTime, Icon } from "./ui";

/** The product's existing clip (any state but failed), which blocks a second one until it is removed. */
export const existingClip = (clips: ClipsSnapshot, productId: string) => clips.views.find((v) => v.productId === productId && v.phase !== "failed");
export const HAS_CLIP_TEXT = "มีคลิปแล้ว ลบคลิปเดิมก่อนถึงจะสร้างใหม่ได้";

export interface Working {
  /** "ขั้น 2/3 · สร้างวิดีโอ" */
  step: string;
  /** The engine's own latest line, e.g. which part it is on. */
  detail: string;
}

const STEPS = ["วางแผน", "สร้างวิดีโอ", "ใส่ตัวหนังสือ"];

/** What covers a product's picture while its clip is being made, else null. */
export function workingText(clips: ClipsSnapshot, productId: string): Working | null {
  if (!clips.busy.includes(productId)) return null;
  const v = clips.views.find((x) => x.productId === productId);
  const i = v?.message === "กำลังใส่ตัวหนังสือ" ? 2 : v?.stage === "generating" ? 1 : 0;
  return { step: `ขั้น ${i + 1}/${STEPS.length} · ${STEPS[i]}`, detail: v?.message ?? "กำลังเริ่ม" };
}

export interface ProductsPageProps {
  snap: ProductsSnapshot;
  scan: ScanState;
  clips: ClipsSnapshot;
  settings: SettingsView | null;
  defaults: ClipDefaults | undefined;
  keySet: boolean;
  orReady: boolean;
  lenBad: boolean;
  selected: string[];
  tweaks: Record<string, unknown>;
  startNote: string;
  summary: string;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  isBusy: (id: string) => boolean;
  titleOf: (id: string) => string;
  go: (page: Page) => void;
  onToggle: (id: string) => void;
  onSelect: (ids: string[]) => void;
  onClearSelected: () => void;
  onMake: (p: Product) => void;
  /** Opens the clips page on this product's clip. */
  onViewClip: (productId: string) => void;
  onTweak: (p: Product) => void;
  onStartQueue: () => void;
}

export function ProductsPage(p: ProductsPageProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ProductFilter>("all");
  const [sort, setSort] = useState<ProductSort>("score");
  const [pointId, setPointId] = useState<string | null>(null);
  const { snap, scan, clips, settings } = p;

  const rows = useMemo(() => visibleRows(snap.rows, { query, filter, sort }), [snap.rows, query, filter, sort]);
  const last = lastScanAt(snap.rows);
  const checklist = settings ? checklistOf({ keySet: p.keySet, productsTotal: snap.total, scanPages: scan.page, views: clips.views, rows: snap.rows }) : null;
  const showChecklist = checklist !== null && checklist.current !== null;

  useEffect(() => {
    if (pointId === null) return;
    const t = setTimeout(() => setPointId(null), 3000);
    return () => clearTimeout(t);
  }, [pointId]);

  const runStep = (id: StepId) => {
    if (id === "key") p.go("settings");
    else if (id === "login") p.go("account");
    else if (id === "scan") void window.affirun.startScan();
    else {
      setFilter("todo");
      setQuery("");
      const first = visibleRows(snap.rows, { query: "", filter: "todo", sort: "score" })[0];
      if (first) setPointId(first.product.id);
    }
  };

  const blocked = (id: string): string | null => (!settings ? "กำลังโหลดการตั้งค่า" : !p.keySet ? "ใส่ API key ในตั้งค่าก่อน" : !p.orReady ? "เลือกโมเดลวิดีโอในตั้งค่าก่อน" : clips.autoRunning ? AUTO_WAIT_TEXT : p.isBusy(id) ? "กำลังมีงานสร้างคลิปอยู่" : existingClip(clips, id) ? HAS_CLIP_TEXT : null);
  const open = p.openId ? snap.rows.find((r) => r.product.id === p.openId) : undefined;
  const q = clips.queue;
  const sel = p.selected;

  return (
    <div className="page">
      <h1 className="page-title">สินค้า</h1>

      {showChecklist && (
        <section className="checklist" aria-label="เริ่มต้นใช้งาน">
          <h2>เริ่มต้นใช้งาน</h2>
          <ol>
            {checklist.steps.map((s, i) => (
              <li key={s.id} data-state={s.done ? "done" : s.id === checklist.current ? "current" : "todo"}>
                <span className="step-no num" aria-hidden="true">
                  {s.done ? <Icon name="check" /> : i + 1}
                </span>
                <span className="step-label">{s.label}</span>
                {s.id === checklist.current && (
                  <button className="btn btn-primary btn-sm" disabled={s.id === "scan" && scan.running} onClick={() => runStep(s.id)}>
                    {s.action}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}

      <div className="scanbar">
        {scan.running ? (
          <button className="btn" onClick={() => void window.affirun.stopScan()}>
            หยุดสแกน
          </button>
        ) : (
          <button className="btn btn-primary" onClick={() => void window.affirun.startScan()}>
            สแกนสินค้า
          </button>
        )}
        <span className="muted num">
          {scan.running || scan.page > 0 ? `หน้า ${scan.page} · อ่าน ${scan.seenCount}/${scan.target} · ใหม่ ${scan.newCount}` : "อ่านสินค้าล่าสุดรอบละ 100 ตัว"}
          {last ? ` · สแกนล่าสุด ${fmtDateTime(last)}` : ""}
        </span>
      </div>
      {!scan.running && scan.reason && <p className="notice">สแกนหยุด: {scan.reason}</p>}

      <div className="toolbar">
        <input className="search" type="search" aria-label="ค้นหาสินค้า" placeholder="ค้นหาชื่อสินค้าหรือร้าน" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="seg" role="group" aria-label="กรองสินค้า">
          {FILTERS.map((f) => (
            <button key={f.id} className={filter === f.id ? "on" : ""} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        <label className="sort">
          เรียงตาม
          <select value={sort} onChange={(e) => setSort(e.target.value as ProductSort)}>
            {SORTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <span className="muted num">
          แสดง {rows.length} จาก {snap.rows.length} ตัว
        </span>
        {rows.length > 0 && (
          <>
            <button className="btn btn-sm" onClick={() => p.onSelect(rows.map((r) => r.product.id))}>
              เลือกทั้งหมด
            </button>
            <button className="btn btn-sm" disabled={sel.length === 0} onClick={p.onClearSelected}>
              ล้างที่เลือก
            </button>
          </>
        )}
      </div>

      {snap.rows.length === 0 ? (
        <p className="empty">ยังไม่มีสินค้า ล็อกอิน Shopee affiliate ที่หน้า บัญชี แล้วกด สแกนสินค้า</p>
      ) : rows.length === 0 ? (
        <p className="empty">ไม่พบสินค้าที่ตรงกับตัวกรอง</p>
      ) : (
        <ol className="rows">
          {rows.map((r) => (
            <ProductCard
              key={r.product.id}
              product={r.product}
              reason={r.reason}
              clipped={existingClip(clips, r.product.id)?.phase === "done"}
              picked={sel.includes(r.product.id)}
              pointed={pointId === r.product.id}
              working={workingText(clips, r.product.id)}
              onPick={() => p.onToggle(r.product.id)}
              onOpen={() => p.setOpenId(r.product.id)}
            >
              {existingClip(clips, r.product.id) && !clips.busy.includes(r.product.id) ? (
                <button className="btn btn-sm" title={HAS_CLIP_TEXT} onClick={(e) => { e.stopPropagation(); p.onViewClip(r.product.id); }}>
                  ดูคลิป
                </button>
              ) : (
                <button className="btn btn-primary btn-sm" disabled={blocked(r.product.id) !== null} title={blocked(r.product.id) ?? undefined} onClick={() => p.onMake(r.product)}>
                {clips.busy.includes(r.product.id) ? "กำลังสร้าง…" : "สร้างคลิป"}
              </button>
              )}
              {sel.includes(r.product.id) && (
                <button className="btn btn-sm" onClick={() => p.onTweak(r.product)}>
                  ปรับสไตล์
                </button>
              )}
              {p.tweaks[r.product.id] !== undefined && <span className="badge">ปรับเอง</span>}
            </ProductCard>
          ))}
        </ol>
      )}

      {clips.notice && (
        <p role="status" className="status-line">
          {clips.notice}
        </p>
      )}
      {p.defaults && (sel.length > 0 || q.running || q.pending > 0 || q.total > 0) && (
        <QueueBar snap={clips} selectedCount={sel.length} summary={p.summary} titleOf={p.titleOf} canStart={p.orReady && p.keySet} lenBad={p.lenBad} note={p.startNote} onStart={p.onStartQueue} />
      )}

      {open && (
        <ProductDrawer
          row={open}
          blockedReason={blocked(open.product.id)}
          making={clips.busy.includes(open.product.id)}
          hasClip={!!existingClip(clips, open.product.id) && !clips.busy.includes(open.product.id)}
          onViewClip={() => p.onViewClip(open.product.id)}
          onMake={() => p.onMake(open.product)}
          onClose={() => p.setOpenId(null)}
        />
      )}
    </div>
  );
}
