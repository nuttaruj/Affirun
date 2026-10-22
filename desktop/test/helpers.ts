import type { DebuggerLike } from "../src/main/capture";
import type { FileIO } from "../src/core/store/productStore";
import type { SecretCodec } from "../src/main/keys";

/** Lets every queued promise step (the fakes resolve immediately) run to the end. */
export const flush = () => new Promise<void>((r) => setTimeout(r, 0));

export const LIST_URL = "https://affiliate.shopee.co.th/api/v3/offer/product/list?list_type=0&sort_type=1&page_offset=0&page_limit=20";

/** A scripted `webContents.debugger`: tests emit protocol events and answer getResponseBody. */
export class FakeDebugger implements DebuggerLike {
  attached = false;
  commands: Array<{ method: string; params?: object }> = [];
  bodies = new Map<string, { body: string; base64Encoded: boolean } | Error>();
  private onMessage: Array<(e: unknown, m: string, p: unknown, s?: string) => void> = [];

  attachCalls = 0;
  private onDetach: Array<(e: unknown, reason: string) => void> = [];

  attach(): void {
    if (this.attached) throw new Error("Another debugger is already attached");
    this.attachCalls++;
    this.attached = true;
  }
  /** What Electron does on a renderer crash or when DevTools takes over: attached becomes false and "detach" fires. */
  simulateDetach(reason = "render process gone"): void {
    this.attached = false;
    for (const cb of this.onDetach) cb({}, reason);
  }
  isAttached(): boolean {
    return this.attached;
  }
  async sendCommand(method: string, params?: object): Promise<unknown> {
    this.commands.push({ method, params });
    if (method === "Network.getResponseBody") {
      const r = this.bodies.get((params as { requestId: string }).requestId);
      if (r instanceof Error) throw r;
      if (!r) throw new Error("No resource with given identifier found");
      return r;
    }
    return {};
  }
  on(event: string, cb: (...a: never[]) => void): this {
    if (event === "message") this.onMessage.push(cb as never);
    if (event === "detach") this.onDetach.push(cb as never);
    return this;
  }
  emit(method: string, params: unknown, sessionId?: string): void {
    for (const cb of this.onMessage) cb({}, method, params, sessionId);
  }
  /** responseReceived + loadingFinished for one request, with the body the page "received". */
  respond(requestId: string, url: string, body: string, opts: { status?: number; base64?: boolean; sessionId?: string } = {}): void {
    this.bodies.set(requestId, { body: opts.base64 ? Buffer.from(body).toString("base64") : body, base64Encoded: opts.base64 === true });
    this.emit("Network.responseReceived", { requestId, response: { url, status: opts.status ?? 200 } }, opts.sessionId);
    this.emit("Network.loadingFinished", { requestId }, opts.sessionId);
  }
  bodyReads(): number {
    return this.commands.filter((c) => c.method === "Network.getResponseBody").length;
  }
}

export function memoryIO(initial: string | null = null): FileIO & { text: string | null; failNext: boolean; writes: number } {
  const io = {
    text: initial,
    failNext: false,
    writes: 0,
    async read() {
      return io.text;
    },
    async write(t: string) {
      if (io.failNext) {
        io.failNext = false;
        throw new Error("disk full");
      }
      io.writes++;
      io.text = t;
    },
  };
  return io;
}

/** Reversible and obviously not plain text, like safeStorage output is not. */
export const fakeCodec = (available = true): SecretCodec & { calls: string[] } => {
  const calls: string[] = [];
  return {
    calls,
    isAvailable: () => available,
    encrypt: (plain) => (calls.push("encrypt"), Uint8Array.from(Buffer.from(plain, "utf8"), (b) => b ^ 0x5a)),
    decrypt: (c) => (calls.push("decrypt"), Buffer.from(Uint8Array.from(c, (b) => b ^ 0x5a)).toString("utf8")),
  };
};

