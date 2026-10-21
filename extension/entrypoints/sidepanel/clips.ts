import { getJob, getVideo, listJobs, markClipped, putJob, putVideo } from "../../lib/db";
import type { OverlayRenderer } from "../../lib/overlay/render";
import { estimate, type Estimate } from "../../lib/clip/cost";
import { isClipJob, type ClipJob, type JobState, type ClipProgress, type ClipResult } from "../../lib/clip/job";
import { ClipRefusedError, recoverJobs as engineRecover, resumeJobs as engineResume, runClip as engineRun, type ClipDeps } from "../../lib/clip/run";
import type { Product } from "../../lib/research/shopee";

export const CLIP_LENGTHS = [10, 20, 30, 40] as const;

export type ClipPhase = "running" | "resuming" | "paused" | "done" | "failed" | "needs_reconcile";

export interface ClipView {
  productId: string;
  itemId: string;
  jobId?: string;
  phase: ClipPhase;
  /** Structured engine stage of the last progress report (drives the step bar); absent before the first report. */
  stage?: JobState;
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
  /** Provider choice for NEW clips (default gemini when absent). The OpenRouter key stays in memory per call, never in a job. */
  getOpenRouter?: () => Promise<{ provider: "gemini" | "openrouter"; key: string; model: string }>;
  runClip?: typeof engineRun;
  resumeJobs?: typeof engineResume;
  recoverJobs?: typeof engineRecover;
  fetchImpl?: typeof fetch;
  /** Extra engine deps (sleep, intervals, clock); tests only. */
  engine?: Partial<ClipDeps>;
  /** Burns the text into a finished clip; tests inject a fake (jsdom has no WebCodecs). Default: the mediabunny renderer, loaded on first use. */
  renderOverlay?: OverlayRenderer;
  download: (opts: { url: string; filename: string; conflictAction?: "uniquify"; saveAs?: boolean }) => Promise<unknown>;
  createObjectURL?: (b: Blob) => string;
  revokeObjectURL?: (u: string) => void;
  onChange: () => void;
}

const UNFINISHED = new Set(["planning", "generating", "download_failed"]);

/** The file name never carries a path separator from the itemId. */
export const downloadName = (itemId: string, now: Date = new Date()) => {
  const safe = itemId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `Affirun/${safe === "" ? `clip-${now.getTime()}` : safe}.mp4`;
};

export const OVERLAY_FAILED_TEXT = "ใส่ตัวหนังสือไม่สำเร็จ ได้คลิปไม่มีตัวหนังสือ";

/** Id of the clip-with-text record of a job. */
export const overlayVideoId = (jobId: string) => `${jobId}:overlay`;

export const NEEDS_RECONCILE_TEXT = "ส่งคำขอแล้วแต่ไม่รู้ผล — ตรวจในหน้า provider ก่อน; ระบบจะไม่ส่งซ้ำเอง";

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
  const recoverJobs = env.recoverJobs ?? engineRecover;
  const renderOverlay: OverlayRenderer = env.renderOverlay ?? (async (req) => (await import("../../lib/overlay/render")).renderOverlay(req));
  const mkUrl = env.createObjectURL ?? ((b: Blob) => URL.createObjectURL(b));
  const rmUrl = env.revokeObjectURL ?? ((u: string) => URL.revokeObjectURL(u));
  const views = new Map<string, ClipView>();
  /** One-line status shown by the panel (e.g. a refused duplicate); cleared on the next confirm. */
  let notice = "";
  /** Estimated cost of every job ever run, by job id. Deleting a clip never removes its entry. */
  const costs = new Map<string, number>();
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

  let provider: "gemini" | "openrouter" = "gemini";
  const deps = async (extra: Partial<ClipDeps> = {}): Promise<ClipDeps> => {
    const o = await env.getOpenRouter?.();
    provider = o?.provider ?? "gemini";
    return {
      ...env.engine,
      db: env.db,
      apiKey: await env.getKey(),
      fetchImpl: env.fetchImpl,
      ...(o ? { provider: o.provider, openrouterKey: o.key, openrouterModel: o.model } : {}),
      ...extra,
    };
  };

  /** Fold one result into the view; a done clip starts the cooldown and gets one Blob URL. */
  async function settle(productId: string, itemId: string, r: ClipResult): Promise<void> {
    const old = views.get(productId);
    costs.set(r.jobId, r.costUsd);
    if (r.state === "done" && r.blob) {
      if (old?.jobId === r.jobId && old.blobUrl) return;
      if (disposed) return;
      dropUrl(old);
      try {
        await markClipped(env.db, productId, env.engine?.now?.());
      } catch {
        // The clip exists; a missing product row only means no cooldown mark.
      }
      set({ productId, itemId, jobId: r.jobId, phase: "done", message: STATE_TEXT.done!, seconds: r.seconds, costUsd: r.costUsd, blobUrl: mkUrl(r.blob), caption: r.caption, hashtags: r.hashtags, ...(r.reason ? { reason: r.reason } : {}) });
      await addOverlay(productId, itemId, r.jobId, r.blob);
      await autoDownload(productId, itemId, r.jobId);
      return;
    }
    const phase: ClipPhase = r.state === "failed" ? "failed" : r.state === "needs_reconcile" ? "needs_reconcile" : "paused";
    const message =
      phase === "needs_reconcile"
        ? NEEDS_RECONCILE_TEXT
        : r.state === "download_failed"
          ? "วิดีโอสร้างเสร็จแล้วแต่บันทึกไม่สำเร็จ ปล่อยพื้นที่แล้วกด ทำต่อ (ไม่สร้างใหม่ ไม่เสียเงินซ้ำ)"
          : phase === "paused"
            ? "พักไว้ (ติดโควตาหรือรอนาน) กด ทำต่อ เพื่อดำเนินการต่อ"
            : STATE_TEXT.failed!;
    set({ productId, itemId, jobId: r.jobId, phase, message, seconds: r.seconds, costUsd: r.costUsd, ...(r.reason ? { reason: r.reason } : {}) });
  }

  const progressFor = (productId: string, itemId: string, phase: "running" | "resuming") => (p: ClipProgress) => {
    const old = views.get(productId);
    set({ ...(old ?? { productId, itemId, costUsd: 0 }), productId, itemId, jobId: p.jobId, phase, stage: p.state, message: p.notice ?? `${STATE_TEXT[p.state] ?? p.state} (${p.segmentsDone}/${p.segmentsTotal} ช่วง)`, costUsd: old?.costUsd ?? 0 });
  };

  const dlOpts = (url: string, itemId: string) => ({ url, filename: downloadName(itemId, env.engine?.now?.()), conflictAction: "uniquify" as const, saveAs: false });

  /**
   * Text on a clip that has just reached done. The raw clip is already stored and shown; on success the view switches to a second,
   * stored clip with the text, and that is the one downloaded. On any failure the raw clip stays and the reason says so.
   * Runs locally: no request is made. Skipped for "none", for a plan without overlay, and for a clip already downloaded.
   */
  async function addOverlay(productId: string, itemId: string, jobId: string, raw: Blob): Promise<void> {
    let job: Awaited<ReturnType<typeof getJob>>;
    try {
      job = await getJob(env.db, jobId);
    } catch {
      return;
    }
    if (!job || !isClipJob(job) || job.downloadedAt) return;
    const textStyle = job.style?.text;
    const overlay = job.plan?.overlay;
    if (!textStyle || textStyle === "none" || !overlay) return;
    const shown = views.get(productId);
    if (!shown || shown.jobId !== jobId) return;
    set({ ...shown, message: "กำลังใส่ตัวหนังสือ" });
    try {
      const out = await renderOverlay({ blob: raw, overlay, textStyle });
      const id = overlayVideoId(jobId);
      await putVideo(env.db, { id, jobId, blob: out, createdAt: (env.engine?.now?.() ?? new Date()).toISOString() });
      await putJob(env.db, { ...job, overlayVideoId: id });
      const cur = views.get(productId);
      if (disposed || !cur || cur.jobId !== jobId) return;
      dropUrl(cur);
      set({ ...cur, message: STATE_TEXT.done!, blobUrl: mkUrl(out) });
    } catch {
      const cur = views.get(productId);
      if (cur && cur.jobId === jobId) set({ ...cur, message: STATE_TEXT.done!, reason: cur.reason ? `${cur.reason} · ${OVERLAY_FAILED_TEXT}` : OVERLAY_FAILED_TEXT });
    }
  }

  /** A clip that has just reached done is saved to Downloads once; downloadedAt on the job stops a resume or reopen from doing it again. */
  async function autoDownload(productId: string, itemId: string, jobId: string): Promise<void> {
    const v = views.get(productId);
    if (!v?.blobUrl) return;
    let job: Awaited<ReturnType<typeof getJob>>;
    try {
      job = await getJob(env.db, jobId);
      if (job?.downloadedAt) return;
    } catch {
      job = undefined;
    }
    try {
      await env.download(dlOpts(v.blobUrl, itemId));
    } catch (e) {
      // The clip stays in IndexedDB; the button can try again.
      const failed = `ดาวน์โหลดอัตโนมัติไม่สำเร็จ: ${e instanceof Error ? e.message : "ไม่ทราบสาเหตุ"} (คลิปยังอยู่ในเครื่อง กด ดาวน์โหลดซ้ำ)`;
      set({ ...v, reason: v.reason ? `${v.reason} · ${failed}` : failed });
      return;
    }
    try {
      if (job) await putJob(env.db, { ...job, downloadedAt: (env.engine?.now?.() ?? new Date()).toISOString() });
    } catch {
      // The file was saved; only the marker is missing.
    }
  }

  async function loadSaved(): Promise<Map<string, ClipJob>> {
    const byJob = new Map<string, ClipJob>();
    for (const j of await listJobs(env.db)) {
      if (!isClipJob(j)) continue;
      byJob.set(j.id, j);
      costs.set(j.id, j.costUsd);
    }
    return byJob;
  }

  return {
    views,
    get notice() {
      return notice;
    },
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
    totalCostUsd: () => [...costs.values()].reduce((a, v) => a + v, 0),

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
          if (j.dismissed) continue;
          const base = { productId: j.productId, itemId: j.itemId, jobId: j.id, seconds: j.seconds, costUsd: j.costUsd };
          if (UNFINISHED.has(j.state)) set({ ...base, phase: "resuming", message: "กำลังทำต่อจากครั้งก่อน" });
          else if (j.state === "needs_reconcile") await settle(j.productId, j.itemId, { jobId: j.id, state: j.state, seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason: j.reason });
          else if (j.state === "failed") await settle(j.productId, j.itemId, { jobId: j.id, state: "failed", seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason: j.reason });
          else if (j.state === "done") {
            // The clip with text is the one to show and re-download; the raw one is the fallback.
            const vid = (j.overlayVideoId ? await getVideo(env.db, j.overlayVideoId) : undefined) ?? (await getVideo(env.db, j.id));
            if (vid && !disposed) {
              set({ ...base, phase: "done", message: STATE_TEXT.done!, blobUrl: mkUrl(vid.blob), caption: j.plan?.postCaption, hashtags: j.plan?.hashtags, ...(j.reason ? { reason: j.reason } : {}) });
              // A render cut short by a closed panel left a raw clip, no text and no download: try once more, then download whichever clip we end up with.
              if (!j.downloadedAt && !j.overlayVideoId && j.style && j.style.text !== "none" && j.plan?.overlay) {
                await addOverlay(j.productId, j.itemId, j.id, vid.blob);
                await autoDownload(j.productId, j.itemId, j.id);
              }
            }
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
        // Free (GET only): a failed job whose first segments finished gives back its shorter clip, so paid work is never stranded.
        try {
          const latest = new Map<string, string>();
          for (const j of [...jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) latest.set(j.productId, j.id);
          for (const r of await recoverJobs(await deps())) {
            const j = jobs.get(r.jobId);
            costs.set(r.jobId, r.costUsd);
            if (j && latest.get(j.productId) === j.id) await settle(j.productId, j.itemId, r);
          }
        } catch {
          // Nothing is lost: the job stays failed and the next panel start tries again.
        }
        // A job resumeJobs did not report on must not stay "resuming" for ever.
        for (const v of views.values()) {
          if (v.phase === "resuming") set({ ...v, phase: "paused", message: STATE_TEXT.generating!, reason: "ยังทำต่อไม่ได้ในตอนนี้ กด ทำต่อ เพื่อลองอีกครั้ง" });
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
      // mount() makes a fresh Blob URL for every saved clip: free the old ones first.
      for (const v of views.values()) {
        if (v.blobUrl) {
          dropUrl(v);
          delete v.blobUrl;
        }
      }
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
      notice = "";
      const prev = views.get(product.id);
      set({ productId: product.id, itemId: product.itemId, phase: "running", message: "กำลังเริ่ม", costUsd: 0 });
      try {
        const r = await runClip(product, { seconds, confirm: true }, await deps({ onProgress: progressFor(product.id, product.itemId, "running") }));
        dropUrl(prev);
        await settle(product.id, product.itemId, r);
      } catch (e) {
        if (e instanceof ClipRefusedError && (e.code === "busy" || e.code === "unfinished")) {
          // Nothing was started: the existing row (and its Blob URL) stays exactly as it was.
          if (prev) views.set(product.id, prev);
          else views.delete(product.id);
          notice = "มีงานของสินค้านี้ค้างอยู่";
          return;
        }
        dropUrl(prev);
        const message =
          e instanceof ClipRefusedError
            ? e.code === "no_key"
              ? provider === "openrouter" ? "ยังไม่ได้ตั้ง OpenRouter API key" : "ยังไม่ได้ตั้ง Gemini API key"
              : e.code === "bad_length"
                ? provider === "openrouter" ? "โมเดลนี้ไม่รองรับความยาวที่เลือก" : "ความยาวไม่ถูกต้อง (1-40 วินาที)"
                : e.code === "bad_model"
                  ? "โมเดลวิดีโอที่เลือกใช้ไม่ได้ (ต้องรองรับเสียงและมีราคา) เลือกใหม่ในตั้งค่า"
                  : e.code === "busy"
                    ? "สินค้านี้กำลังสร้างคลิปอยู่ในหน้าต่างอื่น"
                    : e.code === "unfinished"
                      ? "สินค้านี้มีคลิปที่ยังทำไม่เสร็จ กด ทำต่อ หรือลบก่อนสร้างใหม่"
                      : "ยังไม่ได้ยืนยัน"
            : e instanceof Error
              ? `เริ่มไม่สำเร็จ: ${e.message}`
              : "เริ่มไม่สำเร็จ";
        // Money may have been spent before the throw: read the saved job back into the ledger.
        const jobId = views.get(product.id)?.jobId;
        let spent = 0;
        if (jobId) {
          try {
            const j = await getJob(env.db, jobId);
            if (j && isClipJob(j)) {
              spent = j.costUsd;
              costs.set(jobId, spent);
            }
          } catch {
            // best effort
          }
        }
        set({ productId: product.id, itemId: product.itemId, ...(jobId ? { jobId } : {}), phase: "failed", message, costUsd: spent });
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
      await env.download(dlOpts(v.blobUrl, v.itemId));
    },

    /**
     * Deletes the video Blob and hides the row. The job record and its cost stay (the total counts every job ever run),
     * and nothing is ever sent: a needs_reconcile job can be dismissed without a resend. The URL is revoked only after the delete worked.
     */
    async remove(productId: string): Promise<void> {
      const v = views.get(productId);
      if (!v || (v.phase !== "done" && v.phase !== "failed" && v.phase !== "needs_reconcile") || running.has(productId) || resuming) return;
      try {
        if (v.jobId) {
          const tx = env.db.transaction("videos", "readwrite");
          tx.objectStore("videos").delete(v.jobId);
          tx.objectStore("videos").delete(overlayVideoId(v.jobId));
          await new Promise<void>((res, rej) => {
            tx.oncomplete = () => res();
            tx.onerror = () => rej(tx.error ?? new Error("delete failed"));
            tx.onabort = () => rej(tx.error ?? new Error("delete aborted"));
          });
          const job = await getJob(env.db, v.jobId);
          if (job) await putJob(env.db, { ...job, dismissed: true });
        }
      } catch {
        set({ ...v, reason: "ลบไม่สำเร็จ ลองอีกครั้ง" });
        return;
      }
      dropUrl(v);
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
