import type { Product } from "../core/research/shopee";
import type { ScanState } from "../core/ipc";

export const SCAN_TARGET = 100;
/** The owner's rule: click next 1 s after the previous page's product list arrived, never earlier. */
export const CLICK_DELAY_MS = 1000;
export const RESPONSE_TIMEOUT_MS = 15_000;
/** Hard ceiling per round, and how many pages in a row may add nothing new before the round stops. */
export const MAX_PAGES = 30;
export const MAX_STALE_PAGES = 5;

export type PageKind = "ok" | "login" | "captcha" | "other";
export type ClickResult = "clicked" | "disabled" | "missing";

/** The only things the scanner does to the page. Both are what the owner would do by hand: look, and press the page's own button. */
export interface PageDriver {
  /** Opens the product offer page in the Shopee tab. */
  load(): Promise<void>;
  inspect(): Promise<PageKind>;
  clickNext(): Promise<ClickResult>;
}

export interface ScanDeps {
  driver: PageDriver;
  /** Ids already in the store; read once when a round starts. */
  knownIds(): Promise<ReadonlySet<string>>;
  onState(s: ScanState): void;
  target?: number;
}

const STOP_TEXT: Record<string, string> = {
  enough: "ได้สินค้าใหม่ครบแล้ว",
  lastPage: "หมดหน้าแล้ว",
  pageCap: "สแกนครบ 30 หน้าแล้ว จึงหยุด (เพดานต่อรอบ)",
  stale: "5 หน้าติดกันไม่มีสินค้าใหม่ จึงหยุด",
  owner: "คุณกดหยุด",
  login: "กรุณาเข้าสู่ระบบก่อน แล้วกดสแกนอีกครั้ง",
  captcha: "Shopee ขอให้ยืนยันตัวตน (captcha) จึงหยุด ทำให้เสร็จในหน้าเว็บแล้วกดสแกนอีกครั้ง",
  other: "ไปที่หน้าอื่นที่ไม่ใช่รายการสินค้า จึงหยุด",
  noButton: "หาปุ่มหน้าถัดไปไม่เจอ จึงหยุด",
  timeout: "ไม่มีผลสินค้าเข้ามาใน 15 วินาที จึงหยุด",
  loadFailed: "เปิดหน้า Shopee ไม่สำเร็จ",
  error: "สแกนหยุดเพราะเกิดข้อผิดพลาด",
};

type Wake = "response" | "timeout" | "stopped";

/**
 * Pages through the affiliate product list. It reads nothing itself: products arrive through ListCapture (`onList`),
 * which reads the responses the page requested. It never sends a request; it presses the page's own next button.
 */
export class Scanner {
  private state: ScanState;
  private stopping = false;
  private running = false;
  private waiter: { forResponse: boolean; done(r: Wake): void } | null = null;
  private buffered = false;
  private lastCount = 0;
  private baseline: ReadonlySet<string> = new Set();
  private fresh = new Set<string>();

  constructor(private readonly d: ScanDeps) {
    this.state = { running: false, page: 0, newCount: 0, target: d.target ?? SCAN_TARGET, reason: null };
  }

  snapshot(): ScanState {
    return this.state;
  }

  private publish(patch: Partial<ScanState>): void {
    this.state = { ...this.state, ...patch };
    try {
      this.d.onState(this.state);
    } catch {
      /* a failing listener must never stall the scan */
    }
  }

  /** Call for every parsed list response, after the products were stored. An empty list counts as a response. */
  onList(products: readonly Product[], rawCount: number): void {
    if (!this.running) return;
    for (const p of products) if (!this.baseline.has(p.id)) this.fresh.add(p.id);
    this.lastCount = rawCount; // the response's own item count: only a truly empty list means the last page
    if (this.waiter?.forResponse) this.waiter.done("response");
    else this.buffered = true;
  }

  stop(): void {
    if (!this.running) return;
    this.stopping = true;
    this.waiter?.done("stopped");
  }

  private wait(ms: number, forResponse: boolean): Promise<Wake> {
    return new Promise((resolve) => {
      if (this.stopping) return resolve("stopped");
      if (forResponse && this.buffered) {
        this.buffered = false;
        return resolve("response");
      }
      const done = (r: Wake) => {
        clearTimeout(timer);
        this.waiter = null;
        resolve(r);
      };
      const timer = setTimeout(() => done("timeout"), ms);
      this.waiter = { forResponse, done };
    });
  }

  /** Runs one round; resolves when it ended. A second call while running is ignored. */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.buffered = false;
    this.fresh = new Set();
    this.baseline = new Set();
    this.publish({ running: true, page: 0, newCount: 0, reason: null });
    let why = "error";
    try {
      this.baseline = await this.d.knownIds();
      why = await this.loop();
    } catch {
      why = "error";
    } finally {
      this.running = false;
      this.waiter = null;
      this.publish({ running: false, newCount: this.fresh.size, reason: STOP_TEXT[why] ?? STOP_TEXT["error"]! });
    }
  }

  private async blocked(): Promise<string | null> {
    const kind = await this.d.driver.inspect();
    return kind === "ok" ? null : kind;
  }

  private async loop(): Promise<string> {
    const { driver } = this.d;
    const target = this.state.target;
    try {
      await driver.load();
    } catch {
      return "loadFailed";
    }
    if (this.stopping) return "owner";
    const first = await this.blocked();
    if (first) return first;
    let stale = 0;
    let before = 0;
    for (let page = 1; ; page++) {
      const got = await this.wait(RESPONSE_TIMEOUT_MS, true);
      if (got === "stopped") return "owner";
      if (got === "timeout") return (await this.blocked()) ?? "timeout";
      this.publish({ page, newCount: this.fresh.size });
      stale = this.fresh.size === before ? stale + 1 : 0;
      before = this.fresh.size;
      if (this.fresh.size >= target) return "enough";
      if (page >= MAX_PAGES) return "pageCap";
      if (stale >= MAX_STALE_PAGES) return "stale";
      if (this.lastCount === 0) return "lastPage";
      if ((await this.wait(CLICK_DELAY_MS, false)) === "stopped") return "owner";
      const b = await this.blocked();
      if (b) return b;
      if (this.stopping) return "owner";
      this.buffered = false;
      const click = await driver.clickNext();
      if (click === "missing") return "noButton";
      if (click === "disabled") return "lastPage";
    }
  }
}
