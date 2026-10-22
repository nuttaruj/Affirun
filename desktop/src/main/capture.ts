import { isListUrl, MAX_BODY_CHARS, parseListResponse } from "../core/capture/guard";
import { normalize, type Product } from "../core/research/shopee";

/** The slice of Electron's `webContents.debugger` this file uses. */
export interface DebuggerLike {
  attach(protocolVersion?: string): void;
  isAttached(): boolean;
  sendCommand(method: string, params?: object): Promise<unknown>;
  on(event: "message", cb: (event: unknown, method: string, params: unknown, sessionId?: string) => void): unknown;
  on(event: "detach", cb: (event: unknown, reason: string) => void): unknown;
}

export interface CaptureDeps {
  debugger: DebuggerLike;
  /** Receives only normalized products, never the body. */
  onProducts(products: Product[], skipped: number): Promise<void> | void;
  /** After every parsed list response, once its products are stored; also for an empty list. Receives no body. */
  onList?(products: Product[], rawCount: number): void;
  /** A short generic message for the panel. Never contains response content. */
  onNotice?(text: string): void;
  now?: () => Date;
}

const MAX_PENDING = 64;

interface ResponseReceived {
  requestId?: unknown;
  response?: { url?: unknown; status?: unknown };
}
interface RequestEnded {
  requestId?: unknown;
}

/**
 * Read-only: attaches the DevTools protocol, enables the Network domain and reads the body of the product-list response
 * that the page itself requested. It never sends a request and never touches the page's JS.
 */
export class ListCapture {
  private pending = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly d: CaptureDeps) {}

  private wired = false;
  private attaching: Promise<void> | null = null;
  private enabled = false;

  /**
   * Attaches and enables Network when the debugger is not attached; a no-op when it is.
   * Call it after every page load and renderer crash: a detach (crash, DevTools) leaves capture off until the next call.
   * Listeners are registered once.
   */
  start(): Promise<void> {
    const dbg = this.d.debugger;
    if (!this.wired) {
      this.wired = true;
      dbg.on("message", (_e, method, params, sessionId) => {
        if (sessionId) return; // only the page's own target
        this.handle(method, params);
      });
      dbg.on("detach", () => {
        this.pending.clear();
        this.enabled = false;
      });
    }
    if (dbg.isAttached() && this.enabled) return Promise.resolve();
    this.attaching ??= (async () => {
      try {
        if (!dbg.isAttached()) dbg.attach("1.3");
        await dbg.sendCommand("Network.enable");
        this.enabled = true;
      } finally {
        this.attaching = null;
      }
    })();
    return this.attaching;
  }

  private notify(text: string): void {
    try {
      this.d.onNotice?.(text);
    } catch {
      /* a failing notice must never stall the capture chain */
    }
  }

  private handle(method: string, params: unknown): void {
    if (method === "Network.responseReceived") {
      const p = params as ResponseReceived | null;
      const id = p?.requestId;
      const url = p?.response?.url;
      if (typeof id !== "string" || typeof url !== "string" || p?.response?.status !== 200 || !isListUrl(url)) return;
      if (this.pending.size >= MAX_PENDING) this.pending.clear();
      this.pending.set(id, url);
    } else if (method === "Network.loadingFinished") {
      const id = (params as RequestEnded | null)?.requestId;
      if (typeof id !== "string") return;
      const url = this.pending.get(id);
      if (url === undefined) return;
      this.pending.delete(id);
      this.chain = this.chain.then(() => this.read(id, url)).catch(() => undefined);
    } else if (method === "Network.loadingFailed") {
      const id = (params as RequestEnded | null)?.requestId;
      if (typeof id === "string") this.pending.delete(id);
    }
  }

  private async read(requestId: string, url: string): Promise<void> {
    try {
      const res = (await this.d.debugger.sendCommand("Network.getResponseBody", { requestId })) as { body?: unknown; base64Encoded?: unknown } | null;
      if (!res || typeof res.body !== "string") return;
      const text = decode(res.body, res.base64Encoded === true);
      if (text === null) return;
      const items = parseListResponse(url, text);
      if (!items) return;
      const { products, skipped } = normalize(items, this.d.now?.() ?? new Date());
      if (products.length > 0) await this.d.onProducts(products, skipped);
      this.d.onList?.(products, items.length);
    } catch {
      this.notify("อ่านรายการสินค้าจากหน้านี้ไม่สำเร็จ");
    }
  }
}

/** A base64 body of n chars decodes to about 3n/4; refuse before decoding anything oversized. */
function decode(body: string, base64: boolean): string | null {
  if (!base64) return body.length > MAX_BODY_CHARS ? null : body;
  if (body.length > Math.ceil((MAX_BODY_CHARS * 4) / 3) + 4) return null;
  return Buffer.from(body, "base64").toString("utf8");
}
