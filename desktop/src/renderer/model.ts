import type { AutopilotView } from "../core/autopilot";
import type { ClipPhase, ClipView } from "../core/clip/controller";
import type { Page } from "../core/layout";
import type { ScanState } from "../core/ipc";
import type { ProductRow } from "../core/store/productStore";

// ---- product list: search, filter, sort ----

export type ProductFilter = "all" | "todo" | "done";
export type ProductSort = "score" | "commission" | "sold" | "lastSeen";

export const FILTERS: { id: ProductFilter; label: string }[] = [
  { id: "all", label: "ทั้งหมด" },
  { id: "todo", label: "ยังไม่ทำคลิป" },
  { id: "done", label: "ทำคลิปแล้ว" },
];
export const SORTS: { id: ProductSort; label: string }[] = [
  { id: "score", label: "คะแนน" },
  { id: "commission", label: "ค่าคอม" },
  { id: "sold", label: "ยอดขาย" },
  { id: "lastSeen", label: "เห็นล่าสุด" },
];

const byDesc = (a: number | null, b: number | null): number => (a === b ? 0 : a === null ? 1 : b === null ? -1 : b - a);

export function sortRows(rows: readonly ProductRow[], sort: ProductSort): ProductRow[] {
  const key = (r: ProductRow): number | null =>
    sort === "score" ? r.score : sort === "commission" ? r.product.commissionTHB : sort === "sold" ? r.product.sold : Date.parse(r.lastSeenAt) || null;
  return [...rows].sort((a, b) => byDesc(key(a), key(b)) || a.rank - b.rank);
}

export function visibleRows(rows: readonly ProductRow[], o: { query: string; filter: ProductFilter; sort: ProductSort }): ProductRow[] {
  const q = o.query.trim().toLowerCase();
  const kept = rows.filter((r) => {
    if (o.filter === "todo" && r.clippedAt !== null) return false;
    if (o.filter === "done" && r.clippedAt === null) return false;
    return q === "" || r.product.title.toLowerCase().includes(q) || (r.product.shopName ?? "").toLowerCase().includes(q);
  });
  return sortRows(kept, o.sort);
}

/** The newest time any product was read: the last scan, kept across restarts because it comes from the stored products. */
export function lastScanAt(rows: readonly ProductRow[]): string | null {
  return rows.reduce<string | null>((m, r) => (m === null || r.lastSeenAt > m ? r.lastSeenAt : m), null);
}

// ---- clips ----

export type ClipStatus = "making" | "done" | "paused" | "failed";
export type ClipFilter = ClipStatus | "all";

export const CLIP_STATUS_LABEL: Record<ClipStatus, string> = { making: "กำลังสร้าง", done: "เสร็จ", paused: "พัก", failed: "ล้มเหลว" };
export const CLIP_FILTERS: { id: ClipFilter; label: string }[] = [{ id: "all", label: "ทั้งหมด" }, ...(Object.keys(CLIP_STATUS_LABEL) as ClipStatus[]).map((id) => ({ id, label: CLIP_STATUS_LABEL[id] }))];

const STATUS_OF: Record<ClipPhase, ClipStatus> = { running: "making", resuming: "making", done: "done", paused: "paused", failed: "failed", needs_reconcile: "failed" };
export const clipStatusOf = (phase: ClipPhase): ClipStatus => STATUS_OF[phase];

export const filterClips = (views: readonly ClipView[], f: ClipFilter): ClipView[] => (f === "all" ? [...views] : views.filter((v) => clipStatusOf(v.phase) === f));

/** The videos the player can show: the one with the text burned in first, then the raw one. The raw id is the job id. */
export function videoSources(v: Pick<ClipView, "videoId" | "jobId">): { id: string; label: string }[] {
  if (!v.videoId) return [];
  if (!v.videoId.endsWith(".overlay")) return [{ id: v.videoId, label: "ต้นฉบับ" }];
  const out = [{ id: v.videoId, label: "มีตัวหนังสือ" }];
  const raw = v.jobId ?? v.videoId.slice(0, -".overlay".length);
  if (raw) out.push({ id: raw, label: "ต้นฉบับ" });
  return out;
}

// ---- status strip ----

export interface Alert {
  id: string;
  text: string;
  /** The page the button jumps to. */
  page: Page;
  clipFilter?: ClipFilter;
  action: string;
}

export interface StatusView {
  work: string[];
  alerts: Alert[];
}

// The wording of main/scan.ts STOP_TEXT.login / .captcha (a test keeps them in step).
export const scanStopKind = (reason: string | null): "login" | "captcha" | null => (reason === null ? null : /เข้าสู่ระบบ/.test(reason) ? "login" : /captcha/i.test(reason) ? "captcha" : null);

export function statusOf(scan: ScanState, views: readonly ClipView[], auto?: AutopilotView): StatusView {
  const work: string[] = [];
  const alerts: Alert[] = [];
  if (scan.running) work.push(`กำลังสแกน หน้า ${Math.max(1, scan.page)}`);
  const making = views.filter((v) => clipStatusOf(v.phase) === "making").length;
  if (making > 0) work.push(`กำลังสร้างคลิป ${making} ตัว`);

  const stop = scan.running ? null : scanStopKind(scan.reason);
  if (stop === "login") alerts.push({ id: "scan-login", text: "Shopee ยังไม่ได้ล็อกอิน สแกนหยุด", page: "account", action: "ไปที่บัญชี" });
  if (stop === "captcha") alerts.push({ id: "scan-captcha", text: "Shopee ขอยืนยันตัวตน (captcha) สแกนหยุด", page: "account", action: "ไปที่บัญชี" });
  if (auto?.enabled) {
    if (auto.attention) alerts.push({ id: "autopilot", text: `Autopilot: ${auto.text}`, page: "autopilot", action: "ดู Autopilot" });
    else if (work.length === 0) work.push(`Autopilot: ${auto.text}`);
  }
  const failed = views.filter((v) => clipStatusOf(v.phase) === "failed").length;
  if (failed > 0) alerts.push({ id: "clip-failed", text: `คลิปล้มเหลว ${failed} ตัว`, page: "clips", clipFilter: "failed", action: "ดูคลิป" });
  const paused = views.filter((v) => clipStatusOf(v.phase) === "paused").length;
  if (paused > 0) alerts.push({ id: "clip-paused", text: `คลิปพัก ${paused} ตัว`, page: "clips", clipFilter: "paused", action: "ดูคลิป" });
  return { work, alerts };
}

// ---- getting started ----

export type StepId = "key" | "login" | "scan" | "clip";
export interface Step {
  id: StepId;
  label: string;
  action: string;
  done: boolean;
}

export interface ChecklistInput {
  keySet: boolean;
  productsTotal: number;
  scanPages: number;
  views: readonly ClipView[];
  rows: readonly ProductRow[];
}

/** Each step is read from real state, never ticked by hand. `current` is the first step not done yet. */
export function checklistOf(i: ChecklistInput): { steps: Step[]; current: StepId | null } {
  const steps: Step[] = [
    { id: "key", label: "ใส่ API key", action: "ไปตั้งค่า", done: i.keySet },
    { id: "login", label: "ล็อกอิน Shopee affiliate", action: "ไปที่บัญชี", done: i.productsTotal > 0 || i.scanPages > 0 },
    { id: "scan", label: "สแกนสินค้า", action: "เริ่มสแกน", done: i.productsTotal > 0 },
    { id: "clip", label: "สร้างคลิปแรก", action: "ดูสินค้า", done: i.views.some((v) => v.phase === "done") || i.rows.some((r) => r.clippedAt !== null) },
  ];
  return { steps, current: steps.find((s) => !s.done)?.id ?? null };
}
