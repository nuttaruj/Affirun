import type { ImageSource } from "../images";
import type { OverlayRenderer } from "../overlay/render";
import { QUOTA_FAILURE_RE } from "../plan/retry";
import { overlayIsEmpty } from "../plan/schema";
import type { Product } from "../research/shopee";
import { CLIP_SECONDS, type ClipDefaults, type ResolvedStyle } from "../style/catalog";
import { resolveStyle } from "../style/resolve";
import { estimate } from "./cost";
import { getJob, listJobs, listProducts, overlayVideoId, putJob, putVideo, type ClipDb, type ClipMeta } from "./db";
import { UNFINISHED_STATES, isClipJob, type ClipJob, type JobState, type ClipProgress, type ClipResult } from "./job";
import { QUEUE_LOCK, tryLock } from "./locks";
import { createQueue, type ClipQueue, type QueueArea, type QueueItem } from "./queue";
import { ClipRefusedError, recoverJobs as engineRecover, resumeJobs as engineResume, runClip as engineRun, type ClipDeps } from "./run";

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
  /** Product title, for the card (the product row may be gone from the ranked list once its cooldown starts). */
  title?: string;
  /** Shown as plain text only: it came from the page and is not a link the app opens. */
  link?: string | null;
  /** The video record to play: `<jobId>.overlay` once the text is burned in, else `<jobId>`. The renderer reads its bytes over IPC. */
  videoId?: string;
  caption?: string;
  hashtags?: string[];
  reason?: string;
}

/** Everything the controller touches outside itself; tests inject fakes, the main process injects the real ones. */
export interface ClipEnv {
  db: ClipDb;
  getKey: () => Promise<string>;
  /** Provider choice for NEW clips (default gemini when absent). The OpenRouter key stays in memory per call, never in a job. */
  getOpenRouter?: () => Promise<{ provider: "gemini" | "openrouter"; key: string; model: string }>;
  runClip?: typeof engineRun;
  resumeJobs?: typeof engineResume;
  recoverJobs?: typeof engineRecover;
  fetchImpl?: typeof fetch;
  /** Product pictures for the first frame (see core/images.ts). */
  images?: ImageSource;
  /** Extra engine deps (sleep, intervals, clock); tests only. */
  engine?: Partial<ClipDeps>;
  /** Burns the text into a finished clip. WebCodecs only exists in the renderer, so the app sends the bytes there and back (main/overlayBridge.ts). */
  renderOverlay?: OverlayRenderer;
  /** Where the unfinished queue is kept (userData/queue.json). Without it there is no queue. */
  queueArea?: QueueArea;
  /** The current global clip length; every queued clip uses it (a resumed queue too). Without it the round's stored defaults are used. */
  getSeconds?: () => Promise<number>;
  /** Whether this length may be used with the chosen provider/model now: null = yes, else a Thai notice. Checked before any queue item is taken. */
  checkSeconds?: (seconds: number) => Promise<string | null>;
  /** "ให้ระบบเลือก": null = off (one global length), a notice = no length can be made now, else the length of each product. */
  autoLength?: () => Promise<{ pick: (p: Product) => number } | { notice: string } | null>;
  /** How many clips a round (or the autopilot) makes at once. Default 1. */
  lanes?: number;
  /** Draws every "random" style choice; tests inject a fixed one. Default Math.random. */
  rng?: () => number;
  /** A clip reached done: the product's cooldown starts, so its ranking changes. */
  onClipped?: () => void;
  onChange: () => void;
}

export const OVERLAY_FAILED_TEXT = "ใส่ตัวหนังสือไม่สำเร็จ ได้คลิปไม่มีตัวหนังสือ";
export const PUBLISH_FAILED_TEXT = "บันทึกข้อมูลคลิปไม่สำเร็จ (คลิปยังอยู่ในเครื่อง)";
export const PAUSED_AT_START_TEXT = "งานค้างจากครั้งก่อน กด ทำต่อ เพื่อดำเนินการต่อ (ไม่ส่งซ้ำสำหรับช่วงที่ส่งไปแล้ว)";

export const SKIP_OPEN_JOB_TEXT = "มีคลิปค้างอยู่";
export const SKIP_HAS_CLIP_TEXT = "มีคลิปแล้ว";
export const AUTO_LENGTH_TEXT = "ระบบเลือก 10 หรือ 20 วินาที";
export const SKIP_NO_PRODUCT_TEXT = "ไม่พบสินค้า";
export const BAD_LENGTH_TEXT = "ความยาวคลิปที่ตั้งไว้ไม่ถูกต้อง ตั้งค่าใหม่ในสไตล์ก่อน";
export const AUTO_RUNNING_TEXT = "Autopilot กำลังทำงานอยู่ ถ้าจะสร้างเอง ให้ปิด Autopilot แล้วรอคลิปที่ทำอยู่เสร็จก่อน";
export const LOCKED_TEXT = "คิวกำลังทำงานอยู่";
/** A paused job whose reason says the provider answered 429 / quota used up. */
const QUOTA_PAUSED = /\(429\)|RESOURCE_EXHAUSTED/;
/** A planner-stage failure that says the quota is used up: the text `plannerFailureText` writes for a quota-exhausted 429. */
const QUOTA_TEXT = QUOTA_FAILURE_RE;

export interface QueueView {
  /** A round is being worked through. */
  running: boolean;
  /** "หยุดคิว" was pressed: the current clip finishes, no new one starts. */
  stopping: boolean;
  total: number;
  /** 1-based position of the clip being made (or the last one made). */
  k: number;
  ok: number;
  failed: number;
  skipped: { productId: string; reason: string }[];
  /** Items still stored and not started. */
  pending: number;
  /** The one length every waiting item will use, e.g. "10 วินาที"; no money. */
  lengths: string;
  /** Why the round paused by itself ("" when it did not). */
  stopReason: string;
}

export const NEEDS_RECONCILE_TEXT = "ส่งคำขอแล้วแต่ไม่รู้ผล — ตรวจในหน้า provider ก่อน; ระบบจะไม่ส่งซ้ำเอง";

const STATE_TEXT: Record<string, string> = {
  planning: "กำลังวางแผนคลิป",
  generating: "กำลังสร้างวิดีโอ",
  done: "เสร็จแล้ว",
  failed: "ไม่สำเร็จ",
  needs_reconcile: "ต้องตรวจสอบ",
};

/** Only an https URL goes into the files M3 reads; anything else from the page is dropped. */
const httpsOrNull = (v: unknown): string | null => {
  if (typeof v !== "string" || v.length > 2048) return null;
  try {
    return new URL(v).protocol === "https:" ? v : null;
  } catch {
    return null;
  }
};

export function createClipController(env: ClipEnv) {
  const runClip = env.runClip ?? engineRun;
  const resumeJobs = env.resumeJobs ?? engineResume;
  const recoverJobs = env.recoverJobs ?? engineRecover;
  const renderOverlay: OverlayRenderer =
    env.renderOverlay ??
    (async () => {
      throw new Error("overlay renderer unavailable");
    });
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
  const queue: ClipQueue | null = env.queueArea ? createQueue(env.queueArea) : null;
  const rng = env.rng ?? Math.random;
  /** True from a user click on start / resume until the last clip of the round has settled (overlay included). */
  let queueRunning = false;
  /** The autopilot is making clips. */
  let autoRunning = false;
  /** Last read of "ให้ระบบเลือก", for the sync resume-bar text. */
  let queueAuto = false;
  const lanes = Math.max(1, env.lanes ?? 1);
  /** Last read of the current global length, for the sync resume-bar text. */
  let queueSeconds: number | null = null;
  const validSeconds = (s: unknown): s is number => (CLIP_SECONDS as readonly unknown[]).includes(s);
  /** The global length now: `getSeconds` when it is one of CLIP_SECONDS, else the round's stored one when valid, else undefined. */
  async function pickSeconds(fallback?: number): Promise<number | undefined> {
    let s: unknown;
    try {
      s = env.getSeconds ? await env.getSeconds() : undefined;
    } catch {
      s = undefined;
    }
    const pick = validSeconds(s) ? s : validSeconds(fallback) ? fallback : undefined;
    if (pick !== undefined) queueSeconds = pick;
    return pick;
  }
  /** The length the next clip would use, or the Thai notice that says why none may start (nothing is taken from the queue then). */
  async function lengthGate(fallback?: number): Promise<{ pick: (p: Product) => number } | { notice: string }> {
    const auto = (await env.autoLength?.()) ?? null;
    queueAuto = auto !== null;
    if (auto) return auto;
    const seconds = await pickSeconds(fallback);
    if (seconds === undefined) return { notice: BAD_LENGTH_TEXT };
    let bad: string | null = null;
    try {
      bad = (await env.checkSeconds?.(seconds)) ?? null;
    } catch {
      bad = null;
    }
    return bad ? { notice: bad } : { pick: () => seconds };
  }
  let qp = { total: 0, k: 0, ok: 0, failed: 0, skipped: [] as { productId: string; reason: string }[] };
  let stopReason = "";

  const set = (v: ClipView) => {
    views.set(v.productId, { ...describe(v.productId), ...v });
    env.onChange();
  };

  /** Title and link of the products seen so far (filled by runOne and mount). */
  const info = new Map<string, { title: string; link: string | null }>();
  const remember = (p: Product) => info.set(p.id, { title: p.title, link: p.affiliateLink });
  function describe(productId: string): { title?: string; link?: string | null } {
    const i = info.get(productId);
    return i ? { title: i.title, link: i.link } : {};
  }

  let provider: "gemini" | "openrouter" = "gemini";
  const deps = async (extra: Partial<ClipDeps> = {}): Promise<ClipDeps> => {
    const o = await env.getOpenRouter?.();
    provider = o?.provider ?? "gemini";
    return {
      ...env.engine,
      db: env.db,
      apiKey: await env.getKey(),
      fetchImpl: env.fetchImpl,
      ...(env.images ? { images: env.images } : {}),
      ...(o ? { provider: o.provider, openrouterKey: o.key, openrouterModel: o.model } : {}),
      ...extra,
    };
  };

  /** Fold one result into the view; a done clip starts the cooldown and is shown as soon as its raw file is stored. */
  async function settle(productId: string, itemId: string, r: ClipResult): Promise<void> {
    const old = views.get(productId);
    costs.set(r.jobId, r.costUsd);
    if (r.state === "done" && r.blob) {
      if (old?.jobId === r.jobId && old.videoId) return;
      if (disposed) return;
      env.onClipped?.();
      set({ productId, itemId, jobId: r.jobId, phase: "done", message: STATE_TEXT.done!, seconds: r.seconds, costUsd: r.costUsd, videoId: r.jobId, caption: r.caption, hashtags: r.hashtags, ...(r.reason ? { reason: r.reason } : {}) });
      await addOverlay(productId, itemId, r.jobId, r.blob);
      await publish(productId, itemId, r.jobId);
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

  /** Clips are made side by side, but the text is burned in one at a time: each render holds the whole video in memory. */
  let renders: Promise<unknown> = Promise.resolve();
  const renderInTurn: OverlayRenderer = (o) => {
    const run = renders.then(() => renderOverlay(o));
    renders = run.catch(() => undefined);
    return run;
  };

  /**
   * Text on a clip that has just reached done. The raw clip is already stored and shown; on success the view switches to a second,
   * stored clip with the text. On any failure the raw clip stays and the reason says so.
   * Runs locally: no request is made. Skipped for "none", for a plan without overlay or with an empty one (every item dropped), and for a clip already published.
   */
  async function addOverlay(productId: string, itemId: string, jobId: string, raw: Blob): Promise<void> {
    let job: Awaited<ReturnType<typeof getJob>>;
    try {
      job = await getJob(env.db, jobId);
    } catch {
      return;
    }
    if (!job || !isClipJob(job) || job.publishedAt) return;
    const textStyle = job.style?.text;
    const overlay = job.plan?.overlay;
    if (!textStyle || textStyle === "none" || !overlay || overlayIsEmpty(overlay)) return;
    const shown = views.get(productId);
    if (!shown || shown.jobId !== jobId) return;
    set({ ...shown, message: "กำลังใส่ตัวหนังสือ" });
    try {
      const out = await renderInTurn({ blob: raw, overlay, textStyle });
      const id = overlayVideoId(jobId);
      await putVideo(env.db, { id, jobId, blob: out, createdAt: (env.engine?.now?.() ?? new Date()).toISOString() });
      await putJob(env.db, { ...job, overlayVideoId: id });
      const cur = views.get(productId);
      if (disposed || !cur || cur.jobId !== jobId) return;
      set({ ...cur, message: STATE_TEXT.done!, videoId: id });
    } catch {
      const cur = views.get(productId);
      if (cur && cur.jobId === jobId) set({ ...cur, message: STATE_TEXT.done!, reason: cur.reason ? `${cur.reason} · ${OVERLAY_FAILED_TEXT}` : OVERLAY_FAILED_TEXT });
    }
  }

  async function productOf(productId: string): Promise<{ title: string; link: string | null; url: string | null } | undefined> {
    try {
      const p = (await listProducts(env.db)).find((x) => x.id === productId);
      if (p) {
        remember(p);
        return { title: p.title, link: httpsOrNull(p.affiliateLink), url: httpsOrNull(p.productUrl) };
      }
    } catch {
      // the meta file is written without product details
    }
    const i = info.get(productId);
    return i ? { title: i.title, link: httpsOrNull(i.link), url: null } : undefined;
  }

  /**
   * Writes `<jobId>.json` next to the clip files, last: the posters read the clip only when it exists. `publishedAt` on the job stops a resume
   * or a reopen from doing it again. A clip that cannot be described stays in the list with the reason; the files are not lost.
   */
  async function publish(productId: string, itemId: string, jobId: string): Promise<void> {
    let job: Awaited<ReturnType<typeof getJob>>;
    try {
      job = await getJob(env.db, jobId);
    } catch {
      return;
    }
    if (!job || !isClipJob(job) || job.publishedAt) return;
    const p = await productOf(productId);
    const meta: ClipMeta = {
      jobId,
      itemId,
      title: p?.title ?? "",
      caption: job.plan?.postCaption ?? "",
      hashtags: job.plan?.hashtags ?? [],
      affiliateLink: p?.link ?? null,
      productUrl: p?.url ?? null,
      createdAt: job.createdAt,
    };
    try {
      await env.db.putMeta(meta);
      await putJob(env.db, { ...job, publishedAt: (env.engine?.now?.() ?? new Date()).toISOString() });
    } catch {
      const v = views.get(productId);
      if (v && v.jobId === jobId) set({ ...v, reason: v.reason ? `${v.reason} · ${PUBLISH_FAILED_TEXT}` : PUBLISH_FAILED_TEXT });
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

  /** This product has a clip in flight or unfinished, or a resume is running. The queue's own loop asks this one. */
  const busyFor = (productId: string): boolean => {
    if (resuming || running.has(productId)) return true;
    const v = views.get(productId);
    return v !== undefined && (v.phase === "running" || v.phase === "resuming" || v.phase === "paused" || v.phase === "needs_reconcile");
  };

  /**
   * One clip, start to settle (overlay included). `confirm: true` is passed here and only here, and every caller has the owner's consent:
   * the dialog's confirm button, the queue's start / resume button, or the autopilot switch (within its daily limits).
   */
  async function runOne(product: Product, seconds: number, style: ResolvedStyle | undefined, auto = false): Promise<"done" | "failed" | "skipped"> {
    running.add(product.id);
    notice = "";
    remember(product);
    const prev = views.get(product.id);
    set({ productId: product.id, itemId: product.itemId, phase: "running", message: "กำลังเริ่ม", costUsd: 0 });
    try {
      const r = await runClip(product, { seconds, confirm: true, ...(auto ? { auto } : {}), ...(style ? { style } : {}) }, await deps({ onProgress: progressFor(product.id, product.itemId, "running") }));
      await settle(product.id, product.itemId, r);
      return views.get(product.id)?.phase === "done" ? "done" : "failed";
    } catch (e) {
      if (e instanceof ClipRefusedError && (e.code === "busy" || e.code === "unfinished")) {
        // Nothing was started: the existing row stays exactly as it was.
        if (prev) views.set(product.id, prev);
        else views.delete(product.id);
        notice = "มีงานของสินค้านี้ค้างอยู่";
        return "skipped";
      }
      const message =
        e instanceof ClipRefusedError
          ? e.code === "no_key"
            ? provider === "openrouter" ? "ยังไม่ได้ตั้ง OpenRouter API key" : "ยังไม่ได้ตั้ง Gemini API key"
            : e.code === "bad_length"
              ? provider === "openrouter" ? "โมเดลนี้ไม่รองรับความยาวที่เลือก" : "ความยาวไม่ถูกต้อง (1-30 วินาที)"
              : e.code === "bad_model"
                ? "โมเดลวิดีโอที่เลือกใช้ไม่ได้ (ต้องรองรับเสียงและมีราคา) เลือกใหม่ในตั้งค่า"
                : e.code === "busy"
                  ? "สินค้านี้กำลังสร้างคลิปอยู่"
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
      return "failed";
    } finally {
      running.delete(product.id);
      env.onChange();
    }
  }

  /** The provider says the quota is used up: every next clip would hit it too. */
  const quotaHit = (id: string): boolean => {
    const v = views.get(id);
    return (v?.phase === "paused" && QUOTA_PAUSED.test(v.reason ?? "")) || (v?.phase === "failed" && QUOTA_TEXT.test(v.reason ?? ""));
  };

  interface Task {
    product: Product;
    seconds: number;
    style: ResolvedStyle | undefined;
  }
  /**
   * Makes clips in `lanes` lanes until `take` returns null. `take` runs one at a time and the product is marked as running before the next `take`,
   * so two lanes never get the same product. Returns only when every lane has ended, a failing one included: the caller holds the queue lock.
   */
  async function pool(take: () => Promise<Task | null>, onDone: (productId: string, out: "done" | "failed" | "skipped") => void, auto = false): Promise<void> {
    let turn: Promise<unknown> = Promise.resolve();
    const next = (): Promise<Task | null> => {
      const run = turn.then(async () => {
        const t = disposed ? null : await take();
        if (t) running.add(t.product.id);
        return t;
      });
      turn = run.catch(() => undefined);
      return run;
    };
    const lane = async () => {
      for (let t = await next(); t; t = await next()) onDone(t.product.id, await runOne(t.product, t.seconds, t.style, auto));
    };
    const ends = await Promise.allSettled(Array.from({ length: lanes }, lane));
    const bad = ends.find((e) => e.status === "rejected");
    if (bad) throw (bad as PromiseRejectedResult).reason;
  }

  /**
   * Works through the stored queue, `lanes` clips at a time: a lane takes its next one only after its last has settled.
   * Runs only inside a user click (start or resume). A failed clip or a skipped product never stops the round.
   */
  async function drive(begin: () => Promise<number | false>, restored: boolean, onStarted?: () => void): Promise<boolean> {
    queueRunning = true;
    stopReason = "";
    qp = { total: 0, k: 0, ok: 0, failed: 0, skipped: [] };
    let started = false;
    env.onChange();
    try {
      // One lock for the whole run, shared with a dialog clip and the autopilot: they never run on top of each other.
      // Nothing is disabled on a refusal: the notice says why, and a later click works as soon as the lock is free.
      const held = await tryLock(QUEUE_LOCK, async () => {
        const total = await begin();
        if (total === false || !queue) return;
        started = true;
        onStarted?.();
        qp.total = total;
        env.onChange();
        const products = new Map((await listProducts(env.db)).map((p) => [p.id, p]));
        // A restored queue drops products that no longer exist; a fresh round lists them as skipped.
        const known = restored ? new Set(products.keys()) : undefined;
        let inFlight = 0;
        const take = async (): Promise<Task | null> => {
          for (;;) {
            // Storage is read again for every item: a stale copy never decides what runs.
            // The length is checked first, so a bad one takes nothing out of the queue: it pauses with the reason.
            const round = queue.roundDefaults();
            if (!round || queue.stopped) return null;
            const gate = await lengthGate(round.seconds);
            if ("notice" in gate) {
              stopReason = `หยุดคิว: ${gate.notice}`;
              queue.stop();
              return null;
            }
            const n = await queue.next(known);
            if (!n) return null;
            qp.k = Math.min(qp.total, qp.ok + qp.failed + qp.skipped.length + inFlight + 1);
            env.onChange();
            const id = n.item.productId;
            const product = products.get(id);
            const skip = !product ? SKIP_NO_PRODUCT_TEXT : busyFor(id) ? SKIP_OPEN_JOB_TEXT : views.get(id)?.phase === "done" ? SKIP_HAS_CLIP_TEXT : null;
            if (!product || skip) {
              qp.skipped.push({ productId: id, reason: skip ?? SKIP_NO_PRODUCT_TEXT });
              continue;
            }
            const style = resolveStyle(n.defaults, n.item.override, rng);
            // Stop may have been pressed while the item was being taken: nothing is sent, the item goes back.
            if (queue.stopped) {
              await queue.putBack(n.item, n.defaults);
              return null;
            }
            inFlight++;
            return { product, seconds: gate.pick(product), style };
          }
        };
        await pool(take, (id, out) => {
          inFlight--;
          if (out === "done") qp.ok++;
          else if (out === "skipped") qp.skipped.push({ productId: id, reason: SKIP_OPEN_JOB_TEXT });
          else {
            qp.failed++;
            if (quotaHit(id)) {
              // A quota or rate limit would hit every next clip too: the round pauses, the rest stays stored.
              stopReason = `หยุดคิว: ${provider === "openrouter" ? "OpenRouter" : "Gemini"} จำกัดโควตา`;
              queue.stop();
            }
          }
        });
      });
      if (!held.ran) notice = LOCKED_TEXT;
    } catch {
      // A storage failure ends the round; what is still stored is shown as pending and never starts by itself.
    } finally {
      queueRunning = false;
      env.onChange();
    }
    return started;
  }

  /** Ids of the products that still exist, or undefined when they cannot be read. */
  async function knownProducts(): Promise<Set<string> | undefined> {
    try {
      return new Set((await listProducts(env.db)).map((p) => p.id));
    } catch {
      return undefined;
    }
  }

  /**
   * Re-reads the stored queue. Items whose product is gone are removed from storage too (under the lock: `locked` says the caller holds it;
   * otherwise it is taken if free, and the pruning is left for later if a run holds it).
   */
  async function loadQueue(locked: boolean): Promise<void> {
    if (!queue) return;
    const known = await knownProducts();
    if (known) {
      if (locked) await queue.prune(known);
      else await tryLock(QUEUE_LOCK, () => queue.prune(known));
    }
    await queue.load(known);
    const d = queue.roundDefaults();
    if (d) await lengthGate(d.seconds);
  }

  /** "10 วินาที": the one length the waiting queue would use, without any money figure. */
  function lengthsText(): string {
    const d = queue?.roundDefaults();
    if (!queue || !d || queue.pending().length === 0) return "";
    return queueAuto ? AUTO_LENGTH_TEXT : `${queueSeconds ?? d.seconds} วินาที`;
  }

  /** The owner's buttons say why nothing happens while the autopilot is making clips. */
  function blockedByAuto(): boolean {
    if (!autoRunning) return false;
    notice = AUTO_RUNNING_TEXT;
    env.onChange();
    return true;
  }

  return {
    views,
    get notice() {
      return notice;
    },
    /** Button state: any running, resuming or unfinished clip of this product, a resume, or a running round (queue or autopilot) blocks a new send. */
    isBusy(productId: string): boolean {
      return queueRunning || autoRunning || busyFor(productId);
    },
    /** Products whose own clip is in flight or unfinished. A running queue or a resume blocks every product on top of this. */
    busyIds(): string[] {
      return [...new Set([...views.keys(), ...running])].filter((id) => busyFor(id));
    },
    /** A round or the autopilot is making clips: nothing else may start. */
    get queueRunning() {
      return queueRunning || autoRunning;
    },
    get queue(): QueueView {
      return {
        running: queueRunning,
        stopping: queueRunning && (queue?.stopped ?? false),
        ...qp,
        pending: queue?.pending().length ?? 0,
        lengths: lengthsText(),
        stopReason,
      };
    },

    /**
     * User pressed "เริ่มสร้าง N คลิป": the click confirms the whole round. Ignored while anything runs.
     * A stored queue that is still waiting refuses it (the stored queue is never overwritten;
     * a stored queue whose products are all gone counts as empty). `onStarted` runs once the round is accepted. Returns whether it was.
     */
    async startQueue(items: QueueItem[], defaults: ClipDefaults, onStarted?: () => void): Promise<boolean> {
      if (blockedByAuto()) return false;
      if (!queue || queueRunning || autoRunning || resuming || running.size > 0 || items.length === 0) return false;
      notice = "";
      return drive(async () => {
        const gate = await lengthGate(defaults.seconds);
        if ("notice" in gate) {
          notice = gate.notice;
          return false;
        }
        if (!(await queue.start(items, defaults, await knownProducts()))) {
          notice = "มีคิวค้างอยู่ กด ทำต่อ หรือ ล้างคิว ก่อน";
          await loadQueue(true);
          return false;
        }
        return queue.pending().length;
      }, false, onStarted);
    },
    /** User pressed "ทำต่อ" on the waiting queue. What runs is whatever storage holds once the lock is taken. */
    async resumeQueue(): Promise<void> {
      if (blockedByAuto()) return;
      if (!queue || queueRunning || autoRunning || resuming || running.size > 0) return;
      notice = "";
      await drive(async () => {
        await loadQueue(true);
        const n = queue.pending().length;
        if (n === 0) return false;
        // Same gate as a new round, before any item is taken: a bad length leaves the queue as it is.
        const gate = await lengthGate(queue.roundDefaults()?.seconds);
        if ("notice" in gate) {
          notice = gate.notice;
          env.onChange();
          return false;
        }
        queue.resume();
        return n;
      }, true);
    },
    /**
     * The autopilot's clips. The switch the owner turned on is the consent; `take` checks its limits before every clip.
     * Shares the queue lock, so it never runs together with a round or a dialog clip. Does nothing when something else is running.
     */
    async runAuto(take: () => Promise<{ product: Product; seconds: number; style: ResolvedStyle } | null>, onDone: (productId: string, out: "done" | "failed" | "skipped", quota: boolean) => void): Promise<void> {
      if (queueRunning || autoRunning || resuming || running.size > 0) return;
      autoRunning = true;
      env.onChange();
      try {
        await tryLock(QUEUE_LOCK, () => pool(take, (id, out) => onDone(id, out, out === "failed" && quotaHit(id)), true));
      } finally {
        autoRunning = false;
        env.onChange();
      }
    },
    get autoRunning() {
      return autoRunning;
    },
    /** Something is being made or resumed right now. */
    get working() {
      return queueRunning || autoRunning || resuming || running.size > 0;
    },
    queuedIds: (): string[] => queue?.pending().map((i) => i.productId) ?? [],
    /** The global length changed: the resume bar shows the length the next click will use. */
    async refreshSeconds(): Promise<void> {
      if (!queue || disposed) return;
      await lengthGate(queue.roundDefaults()?.seconds);
      env.onChange();
    },
    /** Re-read the queue (and prune items whose product is gone, if the lock is free). */
    async refreshQueue(): Promise<void> {
      if (!queue || queueRunning || running.size > 0 || disposed) return;
      try {
        await loadQueue(false);
      } catch {
        // keep the view as it was
      }
      env.onChange();
    },
    /** Hides the finished-round summary. */
    dismissQueueSummary(): void {
      if (queueRunning) return;
      qp = { total: 0, k: 0, ok: 0, failed: 0, skipped: [] };
      stopReason = "";
      env.onChange();
    },
    /** "หยุดคิว": nothing new starts; the clip being made finishes. What is left stays stored. */
    stopQueue(): void {
      if (!queue || !queueRunning) return;
      queue.stop();
      env.onChange();
    },
    /** "ล้างคิว": forget what is not started. Clips already made or in flight are untouched. */
    async clearQueue(): Promise<void> {
      if (blockedByAuto()) return;
      if (!queue || queueRunning || running.size > 0) return;
      const r = await tryLock(QUEUE_LOCK, () => queue.clear());
      if (r.ran) {
        qp = { total: 0, k: 0, ok: 0, failed: 0, skipped: [] };
        stopReason = "";
      } else {
        notice = LOCKED_TEXT;
      }
      env.onChange();
    },
    get resuming() {
      return resuming;
    },
    /** Sends nothing. */
    estimate,
    totalCostUsd: () => [...costs.values()].reduce((a, v) => a + v, 0),

    /**
     * App start: show the saved clips and the waiting queue. With `resume: false` (the app's start) nothing goes on the wire: unfinished jobs are
     * listed as paused and wait for the "ทำต่อ" click, which calls `resume()`. With `resume: true` they are polled/continued once, then the free recovery runs.
     */
    async mount(opts: { resume?: boolean; maySend?: ClipDeps["maySend"] } = {}): Promise<void> {
      if (mounted) return;
      mounted = true;
      resuming = true;
      env.onChange();
      const doResume = opts.resume === true;
      // Overlay retries wait until paid in-flight jobs have been resumed: paid work is never delayed behind a render.
      const overlayRetries: { productId: string; itemId: string; jobId: string }[] = [];
      try {
        try {
          for (const p of await listProducts(env.db)) remember(p);
        } catch {
          // titles are missing until a product is seen again
        }
        // A queue left by a closed app is only shown (pending); it starts on the user's "ทำต่อ" click.
        if (queue && !queueRunning) {
          try {
            await loadQueue(false);
          } catch {
            // An unreadable queue is shown as empty; nothing starts.
          }
        }
        const jobs = await loadSaved();
        const byProduct = new Map<string, ClipJob>();
        for (const j of [...jobs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) byProduct.set(j.productId, j);
        for (const j of byProduct.values()) {
          if (j.dismissed) continue;
          const base = { productId: j.productId, itemId: j.itemId, jobId: j.id, seconds: j.seconds, costUsd: j.costUsd };
          if (UNFINISHED_STATES.has(j.state)) {
            if (doResume) set({ ...base, phase: "resuming", message: "กำลังทำต่อจากครั้งก่อน" });
            else set({ ...base, phase: "paused", message: PAUSED_AT_START_TEXT });
          } else if (j.state === "needs_reconcile") await settle(j.productId, j.itemId, { jobId: j.id, state: j.state, seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason: j.reason });
          else if (j.state === "failed") await settle(j.productId, j.itemId, { jobId: j.id, state: "failed", seconds: j.seconds, costUsd: j.costUsd, costEstimated: true, reason: j.reason });
          else if (j.state === "done") {
            // The clip with text is the one to show; the raw one is the fallback.
            const vid = j.overlayVideoId && (await env.db.hasVideo(j.overlayVideoId)) ? j.overlayVideoId : (await env.db.hasVideo(j.id)) ? j.id : undefined;
            if (vid && !disposed) {
              set({ ...base, phase: "done", message: STATE_TEXT.done!, videoId: vid, caption: j.plan?.postCaption, hashtags: j.plan?.hashtags, ...(j.reason ? { reason: j.reason } : {}) });
              // A render cut short by a closed app left a raw clip, perhaps no text and no meta file: finish it once more (below, after the resume).
              // addOverlay does nothing for a clip that needs no text or already has it; publish writes the meta file.
              if (!j.publishedAt) overlayRetries.push({ productId: j.productId, itemId: j.itemId, jobId: j.id });
            }
          }
        }
        if (doResume) {
          const results = await resumeJobs(await deps({ ...(opts.maySend ? { maySend: opts.maySend } : {}), onProgress: (p) => {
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
            // Nothing is lost: the job stays failed and the next resume click tries again.
          }
        }
        // A job resumeJobs did not report on must not stay "resuming" for ever.
        for (const v of views.values()) {
          if (v.phase === "resuming") set({ ...v, phase: "paused", message: STATE_TEXT.generating!, reason: "ยังทำต่อไม่ได้ในตอนนี้ กด ทำต่อ เพื่อลองอีกครั้ง" });
        }
        for (const o of overlayRetries) {
          if (disposed) break;
          const raw = await env.db.getVideo(o.jobId).catch(() => undefined);
          if (!raw) continue;
          await addOverlay(o.productId, o.itemId, o.jobId, raw.blob);
          await publish(o.productId, o.itemId, o.jobId);
        }
      } catch {
        // Unlock below; unfinished jobs stay saved and the next resume click continues them.
      } finally {
        resuming = false;
        env.onChange();
      }
    },

    /** User pressed "ทำต่อ" on a paused clip; the autopilot calls it too, with `maySend` deciding every paid request. */
    async resume(maySend?: ClipDeps["maySend"]): Promise<void> {
      if (resuming || running.size > 0 || queueRunning || autoRunning) return;
      mounted = false;
      await this.mount({ resume: true, maySend });
    },

    /**
     * Called by the dialog's confirm button (and, via runOne, by the queue's start / resume click): the only places that pass `confirm: true`.
     * A second call for a busy item, or any call while a queue runs, is ignored. `style` is already resolved by the caller.
     */
    async confirm(product: Product, seconds: number, style?: ResolvedStyle): Promise<void> {
      if (this.isBusy(product.id)) return;
      // Held first so a double click cannot pass the check twice; the queue lock keeps the dialog clip and any queue apart.
      running.add(product.id);
      try {
        const held = await tryLock(QUEUE_LOCK, () => runOne(product, seconds, style));
        if (!held.ran) notice = "มีคลิปหรือคิวกำลังทำงานอยู่";
      } finally {
        running.delete(product.id);
        env.onChange();
      }
    },

    /**
     * Deletes the clip files and hides the row. The job record and its cost stay (the total counts every job ever run),
     * and nothing is ever sent: a needs_reconcile job can be dismissed without a resend.
     */
    async remove(productId: string): Promise<void> {
      const v = views.get(productId);
      if (!v || (v.phase !== "done" && v.phase !== "failed" && v.phase !== "needs_reconcile") || running.has(productId) || resuming) return;
      try {
        if (v.jobId) {
          await env.db.removeClip(v.jobId);
          const job = await getJob(env.db, v.jobId);
          if (job) await putJob(env.db, { ...job, dismissed: true });
        }
      } catch {
        set({ ...v, reason: "ลบไม่สำเร็จ ลองอีกครั้ง" });
        return;
      }
      views.delete(productId);
      env.onChange();
    },

    dispose(): void {
      disposed = true;
    },
  };
}

export type ClipController = ReturnType<typeof createClipController>;
