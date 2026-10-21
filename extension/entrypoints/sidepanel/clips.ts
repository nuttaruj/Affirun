import { getVideo, listJobs, markClipped } from "../../lib/db";
import { estimate, type Estimate } from "../../lib/clip/cost";
import { isClipJob, type ClipJob, type ClipProgress, type ClipResult } from "../../lib/clip/job";
import { ClipRefusedError, resumeJobs as engineResume, runClip as engineRun, type ClipDeps } from "../../lib/clip/run";
import type { Product } from "../../lib/research/shopee";

export const CLIP_LENGTHS = [10, 20, 30, 40] as const;

export type ClipPhase = "running" | "resuming" | "paused" | "done" | "failed" | "needs_reconcile";

export interface ClipView {
  productId: string;
  itemId: string;
  jobId?: string;
  phase: ClipPhase;
  /** One line of Thai text for the row. */
  message: string;
  seconds?: number;
  costUsd: number;
  blobUrl?: string;
  caption?: string;
  hashtags?: string[];
  reason?: string;
}

/** Everything the controller touches outside itself; tests inject fakes, the panel injects the real ones. */
export interface ClipEnv {
  db: IDBDatabase;
  getKey: () => Promise<string>;
  runClip?: typeof engineRun;
  resumeJobs?: typeof engineResume;
  fetchImpl?: typeof fetch;
  /** Extra engine deps (sleep, intervals, clock); tests only. */
  engine?: Partial<ClipDeps>;
  download: (opts: { url: string; filename: string }) => Promise<unknown>;
  createObjectURL?: (b: Blob) => string;
  revokeObjectURL?: (u: string) => void;
  onChange: () => void;
}

const UNFINISHED = new Set(["planning", "generating"]);

/** The file name never carries a path separator from the itemId. */
export const downloadName = (itemId: string) => `Affirun/${itemId.replace(/[^A-Za-z0-9_-]/g, "_")}.mp4`;

export const fmtUsd = (n: number) => `~$${n.toFixed(2)}`;

export function confirmText(e: Estimate): string {
  return `ขอ ${e.requestedSeconds} → ได้ ~${e.seconds} วินาที (${e.segments} ช่วง) · ราคาประมาณ ${fmtUsd(e.usd)} (ประมาณการ ไม่ใช่ยอดจริง) · กรุณาเปิด panel นี้ไว้จนกว่าจะเสร็จ`;
}

const STATE_TEXT: Record<string, string> = {
  planning: "กำลังวางแผนคลิป",
  generating: "กำลังสร้างวิดีโอ",
  done: "เสร็จแล้ว",
  failed: "ไม่สำเร็จ",
  needs_reconcile: "ต้องตรวจสอบ",
};

export function createClipController(env: ClipEnv) {
  const runClip = env.runClip ?? engineRun;
  const resumeJobs = env.resumeJobs ?? engineResume;
  const mkUrl = env.createObjectURL ?? ((b: Blob) => URL.createObjectURL(b));
  const rmUrl = env.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));
  const views = new Map<string, ClipView>();
  /** Products with a runClip in flight (before and after its job exists). */
  const running = new Set<string>();
  let resuming = false;
  let mounted = false;
  let disposed = false;

  const set = (v: ClipView) => {
    views.set(v.productId, v);
    env.onChange();
  };

  const dropUrl = (v: ClipView | undefined) => {
    if (v?.blobUrl) rmUrl(v.blobUrl);
  };

  const deps = async (extra: Partial<ClipDeps> = {}): Promise<ClipDeps> => ({ ...env.engine, db: env.db, apiKey: await env.getKey(), fetchImpl: env.fetchImpl, ...extra });

  /** Fold one result into the view; a done clip starts the cooldown and gets one Blob URL. */
  async function settle(productId: string, itemId: string, r: ClipResult): Promise<void> {
    const old = views.get(productId);
    if (r.state === "done" && r.blob) {
      if (old?.jobId === r.jobId && old.blobUrl) return;
      if (disposed) return;
      dropUrl(old);
      try {
        await markClipped(env.db, productId);
      } catch {
        // The clip exists; a missing product row only means no cooldown mark.
      }
      set({ productId, itemId, jobId: r.jobId, phase: "done", message: STATE_TEXT.done!, seconds: r.seconds, costUsd: r.costUsd, blobUrl: mkUrl(r.blob), caption: r.caption, hashtags: r.hashtags });
      return;
    }
    const phase: ClipPhase = r.state === "failed" ? "failed" : r.state === "needs_reconcile" ? "needs_reconcile" : "paused";
    const message =
      phase === "needs_reconcile"
        ? "ไม่แน่ใจว่า Gemini รับคำขอหรือยัง จึงไม่ส่งซ้ำอัตโนมัติ (กันเสียเงินซ้ำ) ตรวจในบัญชี Gemini ก่อน"
        : phase === "paused"
          ? "พักไว้ (ติดโควตาหรือรอนาน) กด ทำต่อ เพื่อดำเนินการต่อ"
          : STATE_TEXT.failed!;
    set({ productId, itemId, jobId: r.jobId, phase, message, seconds: r.seconds, costUsd: r.costUsd, ...(r.reason ? { reason: r.reason } : {}) });
  }

  const progressFor = (productId: string, itemId: string, phase: "running" | "resuming") => (p: ClipProgress) => {
    const old = views.get(productId);
    set({ ...(old ?? { productId, itemId, costUsd: 0 }), productId, itemId, jobId: p.jobId, phase, message: `${STATE_TEXT[p.state] ?? p.state} (${p.segmentsDone}/${p.segmentsTotal} ช่วง)`, costUsd: old?.costUsd ?? 0 });
  };

  async function loadSaved(): Promise<Map<string, ClipJob>> {
    const byJob = new Map<string, ClipJob>();
    for (const j of await listJobs(env.db)) if (isClipJob(j)) byJob.set(j.id, j);
    return byJob;
  }

  return {
    views,
    /** Button state: any running, resuming or unfinished clip of this product, or any resume at all, blocks a new send. */
    isBusy(productId: string): boolean {
      if (resuming || running.has(productId)) return true;
      const v = views.get(productId);
      return v !== undefined && (v.phase === "running" || v.phase === "resuming" || v.phase === "paused" || v.phase === "needs_reconcile");
    },
    get resuming() {
      return resuming;
    },
    /** Sends nothing. */
    estimate,
    totalCostUsd: () => [...views.values()].reduce((a, v) => a + v.costUsd, 0),

    /** Panel start: show saved clips, lock unfinished items, then resume once. */
    async mount(): Promise<void> {
      if (mounted) return;
      mounted = true;
      resuming = true;
      env.onChange();
      try {
        const jobs = await loadSaved();
        const byProduct = new Map<string, ClipJob>();
        for (const j of [...jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) byProduct.set(j.productId, j);
        for (const j of byProduct.values()) {
          const base = { productId: j.productId, itemId: j.itemId, jobId: j.id, seconds: j.seconds, costUsd: j.costUsd };
          if (UNFINISHED.has(j.state)) set({ ...base, phase: "resuming", message: "กำลังทำต่อจากครั้งก่อน" });
          else if (j.state === "needs_reconcile") await settle(j.productId, j.itemId, { jobId: j.id, state: j.state, seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason: j.reason });
          else if (j.state === "failed") await settle(j.productId, j.itemId, { jobId: j.id, state: "failed", seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason: j.reason });
          else if (j.state === "done") {
            const vid = await getVideo(env.db, j.id);
            if (vid) set({ ...base, phase: "done", message: STATE_TEXT.done!, blobUrl: mkUrl(vid.blob), caption: j.plan?.postCaption, hashtags: j.plan?.hashtags });
          }
        }
        const results = await resumeJobs(await deps({ onProgress: (p) => {
          const j = jobs.get(p.jobId);
          if (j) progressFor(j.productId, j.itemId, "resuming")(p);
        } }));
        for (const r of results) {
          const j = jobs.get(r.jobId);
          if (j) await settle(j.productId, j.itemId, r);
        }
      } catch {
        // Unlock below; unfinished jobs stay saved and the next panel start resumes them.
      } finally {
        resuming = false;
        env.onChange();
      }
    },

    /** User pressed "ทำต่อ" on a paused clip. Same lock as mount. */
    async resume(): Promise<void> {
      if (resuming || running.size > 0) return;
      mounted = false;
      await this.mount();
    },

    /**
     * Called only by the dialog's confirm button: this is the one place that passes `confirm: true`.
     * A second call for a busy item is ignored.
     */
    async confirm(product: Product, seconds: number): Promise<void> {
      if (this.isBusy(product.id)) return;
      running.add(product.id);
      const old = views.get(product.id);
      dropUrl(old);
      set({ productId: product.id, itemId: product.itemId, phase: "running", message: "กำลังเริ่ม", costUsd: 0 });
      try {
        const r = await runClip(product, { seconds, confirm: true }, await deps({ onProgress: progressFor(product.id, product.itemId, "running") }));
        await settle(product.id, product.itemId, r);
      } catch (e) {
        const message =
          e instanceof ClipRefusedError
            ? e.code === "no_key"
              ? "ยังไม่ได้ตั้ง Gemini API key"
              : e.code === "bad_length"
                ? "ความยาวไม่ถูกต้อง (1-40 วินาที)"
                : "ยังไม่ได้ยืนยัน"
            : e instanceof Error
              ? `เริ่มไม่สำเร็จ: ${e.message}`
              : "เริ่มไม่สำเร็จ";
        set({ productId: product.id, itemId: product.itemId, phase: "failed", message, costUsd: 0 });
      } finally {
        running.delete(product.id);
        env.onChange();
      }
    },

    async copyCaption(productId: string, write: (t: string) => Promise<void>, link?: string | null): Promise<void> {
      const v = views.get(productId);
      if (!v?.caption) return;
      await write([v.caption, (v.hashtags ?? []).join(" "), link ?? ""].filter(Boolean).join("\n"));
    },

    async download(productId: string): Promise<void> {
      const v = views.get(productId);
      if (!v?.blobUrl) return;
      await env.download({ url: v.blobUrl, filename: downloadName(v.itemId) });
    },

    /** Deletes the job and its video blob from IndexedDB and frees the Blob URL. */
    async remove(productId: string): Promise<void> {
      const v = views.get(productId);
      if (!v || (v.phase !== "done" && v.phase !== "failed") || running.has(productId) || resuming) return;
      dropUrl(v);
      if (v.jobId) {
        const tx = env.db.transaction(["jobs", "videos"], "readwrite");
        tx.objectStore("jobs").delete(v.jobId);
        tx.objectStore("videos").delete(v.jobId);
        await new Promise<void>((res, rej) => {
          tx.oncomplete = () => res();
          tx.onerror = () => rej(tx.error ?? new Error("delete failed"));
          tx.onabort = () => rej(tx.error ?? new Error("delete aborted"));
        });
      }
      views.delete(productId);
      env.onChange();
    },

    /** Panel closing: every Blob URL is revoked. */
    dispose(): void {
      disposed = true;
      for (const v of views.values()) dropUrl(v);
    },
  };
}

export type ClipController = ReturnType<typeof createClipController>;
