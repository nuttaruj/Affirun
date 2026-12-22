import { estimate } from "./clip/cost";
import { UNFINISHED_STATES, isClipJob, type ClipJob } from "./clip/job";
import { BrokenJobError, type Job } from "./clip/db";
import type { Product } from "./research/shopee";
import type { ProductRow } from "./store/productStore";

export interface AutopilotSettings {
  /** The owner's one standing consent to paid clips, inside the two limits below. Survives a restart. */
  enabled: boolean;
  clipsPerDay: number;
  dailyCapUsd: number;
}
export const DEFAULT_AUTOPILOT: AutopilotSettings = { enabled: false, clipsPerDay: 10, dailyCapUsd: 20 };
export const MAX_CLIPS_PER_DAY = 50;
export const MIN_DAILY_CAP_USD = 1;
export const MAX_DAILY_CAP_USD = 500;

const clamp = (v: unknown, lo: number, hi: number, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : dflt);
/** Stored or sent JSON is untrusted. Only a literal `true` switches paid work on. */
export function cleanAutopilot(v: unknown): AutopilotSettings {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  return {
    enabled: o.enabled === true,
    clipsPerDay: Math.floor(clamp(o.clipsPerDay, 1, MAX_CLIPS_PER_DAY, DEFAULT_AUTOPILOT.clipsPerDay)),
    dailyCapUsd: clamp(o.dailyCapUsd, MIN_DAILY_CAP_USD, MAX_DAILY_CAP_USD, DEFAULT_AUTOPILOT.dailyCapUsd),
  };
}

/** Only the valid fields of a change sent by the screen; a bad value never replaces a limit with a default. */
export function autopilotPatch(v: unknown): Partial<AutopilotSettings> {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
  return {
    ...(typeof o.enabled === "boolean" ? { enabled: o.enabled } : {}),
    ...(num(o.clipsPerDay) ? { clipsPerDay: o.clipsPerDay } : {}),
    ...(num(o.dailyCapUsd) ? { dailyCapUsd: o.dailyCapUsd } : {}),
  };
}

export interface AutopilotView extends AutopilotSettings {
  /** What it is doing or waiting for, one Thai line. */
  text: string;
  /** Needs the owner (a key, a login): shown as a warning. */
  attention: boolean;
  madeToday: number;
  /** Spent today plus what clips in flight are still expected to cost. Always an estimate. */
  spentToday: number;
}

export const FRESH_DAYS = 3;
export const TICK_MS = 30_000;
export const RESCAN_MS = 6 * 3600_000;
export const RESUME_EVERY_MS = 30 * 60_000;
export const COOL_OFF_MS = 60 * 60_000;
export const MAX_FAILS_IN_A_ROW = 3;

/** The owner's calendar day (local time). */
export const dayOf = (at: Date | string): string => {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

/** A video request left for the provider, or may have. */
const videoSent = (j: ClipJob) => j.segments.some((s) => s.interactionId !== undefined || s.status === "submitting" || s.status === "submitted" || s.status === "completed");
const fullPrice = (j: ClipJob) => j.estimateUsd ?? estimate(j.seconds).usd;
const remainder = (j: ClipJob) => Math.max(0, fullPrice(j) - j.costUsd);
/** The part of the remainder already on its way: segments sent and not yet settled. */
const inFlight = (j: ClipJob) => Math.min(remainder(j), (fullPrice(j) / j.segments.length) * j.segments.filter((s) => s.status === "submitting" || s.status === "submitted").length);

const OFF = "ปิดอยู่";
const NOTHING_NEW = "ยังไม่มีสินค้าใหม่ให้ทำ จะสแกนหาอีกครั้งเอง";
const dayFull = (s: AutopilotSettings) => `วันนี้ครบ ${s.clipsPerDay} คลิปแล้ว จะเริ่มใหม่หลังเที่ยงคืน`;

/**
 * Today's clips and money, from the job files (deleted clips included: they were paid for). `spent` = finished parts plus what is on its way.
 * `usd` adds what the autopilot's own unfinished clips still need, whatever day they began. A paused clip the owner started adds nothing more:
 * the autopilot never pays for it. `reserved` = clips handed out whose job may not be on disk yet.
 */
export function usageOf(jobs: readonly Job[], now: Date, reserved: ReadonlyMap<string, number> = new Map()): { made: number; usd: number; spent: number } {
  const today = dayOf(now);
  let made = 0;
  let spent = 0;
  let owed = 0;
  const known = new Set<string>();
  for (const j of jobs) {
    if (!isClipJob(j)) continue;
    const isToday = dayOf(j.createdAt) === today;
    if (isToday) spent += j.plannerCostUsd ?? 0;
    for (const s of j.segments) if (dayOf(s.finishedAt ?? j.createdAt) === today) spent += s.costUsd ?? 0;
    const unfinished = UNFINISHED_STATES.has(j.state);
    // needs_reconcile: the provider may have billed it, so the day it was sent counts it in full.
    if (j.state === "needs_reconcile" && isToday) spent += remainder(j);
    if (unfinished) {
      spent += inFlight(j);
      if (j.auto) owed += remainder(j) - inFlight(j);
    }
    if (unfinished || isToday) known.add(j.productId);
    if (isToday && (j.state !== "failed" || videoSent(j))) made++;
  }
  for (const [id, est] of reserved) {
    if (known.has(id)) continue;
    made++;
    owed += est;
  }
  return { made, usd: spent + owed, spent };
}

/**
 * Ranked products the autopilot may make: seen in the last FRESH_DAYS days and never made before, a deleted clip included.
 * The one exception is a job that failed before any video request, on an earlier day: it cost next to nothing and may be tried again.
 */
export function candidatesOf(rows: readonly ProductRow[], jobs: readonly Job[], now: Date, skip: ReadonlySet<string>): Product[] {
  const today = dayOf(now);
  const used = new Set<string>();
  for (const j of jobs) if (!isClipJob(j) || j.state !== "failed" || videoSent(j) || dayOf(j.createdAt) === today) used.add(j.productId);
  const oldest = now.getTime() - FRESH_DAYS * 86_400_000;
  return rows.filter((r) => Date.parse(r.lastSeenAt) >= oldest && r.clippedAt === null && !used.has(r.product.id) && !skip.has(r.product.id)).map((r) => r.product);
}

export interface AutoClip {
  product: Product;
  seconds: number;
}
export type AutoOutcome = "done" | "failed" | "skipped";

export interface AutopilotDeps {
  settings: () => Promise<AutopilotSettings>;
  /** Null when clips can be made now, else what the owner has to fix. */
  problem: () => Promise<string | null>;
  rows: () => Promise<ProductRow[]>;
  jobs: () => Promise<Job[]>;
  /** Products waiting in the owner's own queue. */
  queued: () => readonly string[];
  /** The length and the estimated price of this product's clip; null when it cannot be priced (then it is never made). */
  price: (p: Product) => Promise<{ seconds: number; usd: number } | null>;
  /** A clip, a queue or a resume is running. */
  busy: () => boolean;
  /** Continues unfinished clips; a segment already sent is polled, never sent again. `maySend` is asked before every paid request. */
  resume: (maySend: (job: ClipJob) => Promise<string | null>) => Promise<void>;
  /** One scan round; resolves with why it ended. Null = not now (the owner is using the browser): asked again at the next tick. */
  scan: () => Promise<{ reason: string | null; needsOwner: boolean } | null>;
  /** Makes clips until `take` returns null. `take` is called one at a time. */
  run: (take: () => Promise<AutoClip | null>, onDone: (productId: string, out: AutoOutcome, quota: boolean) => void) => Promise<void>;
  onChange: (v: AutopilotView) => void;
  now?: () => Date;
}

/**
 * Makes clips by itself while the switch is on. Every limit is checked again before each clip, from the job files, so a restart, a clip the owner
 * makes by hand and a second lane all count. It decides what to make; the clip controller is still the only thing that sends.
 */
export class Autopilot {
  private view: AutopilotView = { ...DEFAULT_AUTOPILOT, text: OFF, attention: false, madeToday: 0, spentToday: 0 };
  private readonly reserved = new Map<string, number>();
  /** Products handed out, with the day: never offered twice in one day even when no job file was written. */
  private readonly tried = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stepping = false;
  private again = false;
  private nextScan = 0;
  private nextResume = 0;
  private coolUntil = 0;
  private coolText = "";
  private fails = 0;
  private scanNote: { text: string; needsOwner: boolean } | null = null;

  constructor(private readonly d: AutopilotDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }
  snapshot(): AutopilotView {
    return this.view;
  }
  private publish(patch: Partial<AutopilotView>): void {
    this.view = { ...this.view, ...patch };
    this.d.onChange(this.view);
  }
  private say(text: string, attention = false): void {
    this.publish({ text, attention });
  }

  /** Called once the app is ready to make clips. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
  /** The owner changed a setting: old waits no longer apply (but for the scan, which keeps its 6 hours). */
  async changed(): Promise<void> {
    this.nextResume = 0;
    this.coolUntil = 0;
    this.fails = 0;
    this.publish(await this.d.settings());
    if (!this.view.enabled) this.say(this.stepping ? "กำลังหยุด คลิปที่ทำอยู่จะทำจนเสร็จ" : OFF);
    if (this.timer) void this.tick();
  }

  async tick(): Promise<void> {
    if (this.stepping) {
      this.again = true;
      return;
    }
    this.stepping = true;
    try {
      do {
        this.again = false;
        await this.step();
      } while (this.again);
    } catch (e) {
      this.say(e instanceof BrokenJobError ? `ไฟล์งาน ${e.file} เสีย จึงหยุดไว้ก่อนเพื่อไม่ให้จ่ายเงินซ้ำ` : "อ่านข้อมูลไม่สำเร็จ จะลองใหม่เอง", true);
    } finally {
      this.stepping = false;
    }
  }

  private async usage(): Promise<{ s: AutopilotSettings; jobs: Job[]; made: number; usd: number; spent: number }> {
    const jobs = await this.d.jobs();
    const s = await this.d.settings(); // last: a switch-off during the read counts
    const u = usageOf(jobs, this.now(), this.reserved);
    this.publish({ ...s, madeToday: u.made, spentToday: u.usd });
    return { s, jobs, ...u };
  }

  private async candidates(jobs: Job[]): Promise<Product[]> {
    const today = dayOf(this.now());
    for (const [id, day] of this.tried) if (day !== today) this.tried.delete(id);
    return candidatesOf(await this.d.rows(), jobs, this.now(), new Set([...this.d.queued(), ...this.tried.keys(), ...this.reserved.keys()]));
  }

  /** Whether a paused clip's next paid request may go out: only the autopilot's own clips, only while on, only inside today's money. */
  private async maySend(job: ClipJob): Promise<string | null> {
    if (!job.auto) return "รอคุณกด ทำต่อ (Autopilot ไม่จ่ายเงินให้คลิปที่คุณเริ่มเอง)";
    let u;
    try {
      u = await this.usage();
    } catch {
      return "อ่านข้อมูลไม่สำเร็จ จึงยังไม่ส่งต่อ"; // unknown spend: never send on a guess
    }
    if (!u.s.enabled) return "Autopilot ปิดอยู่ กด ทำต่อ เพื่อดำเนินการต่อ";
    return u.spent + remainder(job) > u.s.dailyCapUsd ? `เพดาน $${u.s.dailyCapUsd} ของวันนี้ไม่พอสำหรับส่วนที่เหลือ` : null;
  }

  private async step(): Promise<void> {
    let u = await this.usage();
    if (!u.s.enabled) return this.say(OFF);
    const problem = await this.d.problem();
    if (problem) return this.say(problem, true);
    if (this.d.busy()) return this.say("รองานที่กำลังทำอยู่ให้เสร็จก่อน");
    const t = this.now().getTime();
    if (t < this.coolUntil) return this.say(this.coolText, true);

    if (t >= this.nextResume && u.jobs.some((j) => isClipJob(j) && !j.dismissed && UNFINISHED_STATES.has(j.state) && (j.auto || j.state === "download_failed" || inFlight(j) > 0))) {
      this.nextResume = t + RESUME_EVERY_MS;
      this.say("กำลังทำคลิปที่ค้างอยู่ต่อ");
      await this.d.resume((j) => this.maySend(j));
      u = await this.usage();
      if (!u.s.enabled) return this.say(OFF);
    }
    if (u.made >= u.s.clipsPerDay) return this.say(dayFull(u.s));

    let list = await this.candidates(u.jobs);
    // The stored products say when Shopee was last read, so a restart or the owner's own scan counts too.
    const lastSeen = (await this.d.rows()).reduce((m, r) => Math.max(m, Date.parse(r.lastSeenAt) || 0), 0);
    if (list.length < u.s.clipsPerDay - u.made && t >= Math.max(this.nextScan, lastSeen + RESCAN_MS)) {
      this.nextScan = t + RESCAN_MS;
      this.say("กำลังสแกนหาสินค้าใหม่");
      const r = await this.d.scan();
      if (r === null) {
        this.nextScan = 0;
        if (list.length === 0) return this.say("รอสแกนสินค้า จะเริ่มเมื่อคุณออกจากหน้าบัญชี");
      } else this.scanNote = r.reason === null ? null : { text: r.reason, needsOwner: r.needsOwner };
      u = await this.usage();
      if (!u.s.enabled) return this.say(OFF);
      list = await this.candidates(u.jobs);
    }
    if (list.length === 0) {
      return this.scanNote?.needsOwner ? this.say(`สแกนไม่ได้: ${this.scanNote.text}`, true) : this.say(NOTHING_NEW);
    }

    this.say("กำลังสร้างคลิป");
    let stop = "";
    await this.d.run(
      async () => {
        const next = await this.take();
        if (typeof next !== "string") return next;
        stop = next;
        return null;
      },
      (id, out, quota) => this.settled(id, out, quota),
    );
    this.reserved.clear(); // every lane has ended
    await this.usage();
    if (this.now().getTime() < this.coolUntil) this.say(this.coolText, true);
    else this.say(stop || "รอรอบถัดไป");
  }

  /** The next clip, or why there is none. The reservation is made before returning, so the other lane already counts it. */
  private async take(): Promise<AutoClip | string> {
    if (this.now().getTime() < this.coolUntil) return this.coolText;
    const problem = await this.d.problem();
    if (problem) return problem;
    const u = await this.usage();
    if (!u.s.enabled) return OFF;
    if (u.made >= u.s.clipsPerDay) return dayFull(u.s);
    const product = (await this.candidates(u.jobs))[0];
    if (!product) return NOTHING_NEW;
    const price = await this.d.price(product);
    if (!price) return "ประเมินราคาคลิปไม่ได้ จึงไม่สร้าง";
    if (price.usd > u.s.dailyCapUsd) return `เพดาน $${u.s.dailyCapUsd} ต่อวันไม่พอสำหรับ 1 คลิป (ประมาณ $${price.usd.toFixed(2)}) เพิ่มเพดานก่อน`;
    if (u.usd + price.usd > u.s.dailyCapUsd) return `ใกล้ถึงเพดาน $${u.s.dailyCapUsd} ของวันนี้แล้ว จะเริ่มใหม่หลังเที่ยงคืน`;
    // Read last: a switch-off while the lines above were waiting still wins.
    if (!(await this.d.settings()).enabled) return OFF;
    this.reserved.set(product.id, price.usd);
    this.tried.set(product.id, dayOf(this.now()));
    this.publish({ madeToday: u.made + 1, spentToday: u.usd + price.usd });
    return { product, seconds: price.seconds };
  }

  private settled(id: string, out: AutoOutcome, quota: boolean): void {
    this.reserved.delete(id);
    if (out === "done") this.fails = 0;
    else if (out === "failed") this.fails++;
    if (!quota && this.fails < MAX_FAILS_IN_A_ROW) return;
    this.coolText = quota ? "ผู้ให้บริการจำกัดโควตา พัก 1 ชั่วโมงแล้วลองใหม่เอง" : `สร้างไม่สำเร็จ ${MAX_FAILS_IN_A_ROW} คลิปติดกัน พัก 1 ชั่วโมงแล้วลองใหม่เอง`;
    this.coolUntil = this.now().getTime() + COOL_OFF_MS;
    this.fails = 0;
  }
}
