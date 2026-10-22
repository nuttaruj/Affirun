import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScanState } from "../src/core/ipc";
import type { Product } from "../src/core/research/shopee";
import { CLICK_DELAY_MS, MAX_PAGES, MAX_STALE_PAGES, RESPONSE_TIMEOUT_MS, Scanner, type ClickResult, type PageDriver, type PageKind } from "../src/main/scan";
import { classifyUrl, createPageDriver, NEXT_BUTTON_SCRIPT, OFFER_URL } from "../src/main/scanDriver";

const prod = (id: string) => ({ id }) as Product;
const batch = (from: number, n: number) => Array.from({ length: n }, (_, i) => prod(`p${from + i}`));
const flush = () => vi.advanceTimersByTimeAsync(0);

class FakePage implements PageDriver {
  kind: PageKind = "ok";
  next: ClickResult = "clicked";
  loads = 0;
  clicks: number[] = [];
  async load() {
    this.loads++;
  }
  async inspect() {
    return this.kind;
  }
  async clickNext() {
    this.clicks.push(Date.now());
    return this.next;
  }
}

function setup(known: string[] = [], target?: number) {
  const page = new FakePage();
  const states: ScanState[] = [];
  const scanner = new Scanner({ driver: page, knownIds: async () => new Set(known), onState: (s) => void states.push(s), target });
  return { page, scanner, states };
}

beforeEach(() => vi.useFakeTimers({ now: 1_000_000 }));
afterEach(() => vi.useRealTimers());

describe("Scanner", () => {
  it("stops once the round has read 100 distinct products, old or new, and still counts the new ones", async () => {
    const { page, scanner, states } = setup(["p0", "p1", "p2"]);
    const run = scanner.start();
    await flush();
    scanner.onList(batch(0, 50), 50); // 47 new (p0..p2 known)
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    expect(page.clicks).toHaveLength(1);
    scanner.onList(batch(50, 50), 50); // 100 seen, 97 new
    await run;
    const last = states.at(-1)!;
    expect(last).toMatchObject({ running: false, page: 2, seenCount: 100, newCount: 97 });
    expect(last.reason).toBe("อ่านสินค้าล่าสุดครบ 100 ตัวแล้ว");
    expect(page.clicks).toHaveLength(1);
  });

  it("does not count the same new product twice", async () => {
    const { scanner, states } = setup();
    const run = scanner.start();
    await flush();
    scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    scanner.onList(batch(5, 10), 10); // p5..p9 repeat
    await flush();
    expect(states.filter((s) => s.running).at(-1)).toMatchObject({ page: 2, seenCount: 15, newCount: 15 });
    scanner.stop();
    await run;
  });

  it("clicks exactly 1 s after the response and never before it", async () => {
    const { page, scanner } = setup();
    const run = scanner.start();
    await flush();
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS - 1000); // no response yet: no click
    expect(page.clicks).toHaveLength(0);
    const t0 = Date.now();
    scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS - 1);
    expect(page.clicks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(page.clicks).toEqual([t0 + CLICK_DELAY_MS]);
    scanner.stop();
    await run;
  });

  it("does not click again until the next response arrives", async () => {
    const { page, scanner } = setup();
    const run = scanner.start();
    await flush();
    scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS - 1);
    expect(page.clicks).toHaveLength(1);
    scanner.stop();
    await run;
  });

  it("stops at the last page: a disabled next button, or an empty list", async () => {
    const a = setup();
    a.page.next = "disabled";
    const runA = a.scanner.start();
    await flush();
    a.scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    await runA;
    expect(a.states.at(-1)!.reason).toContain("หมดหน้า");

    const b = setup();
    const runB = b.scanner.start();
    await flush();
    b.scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    b.scanner.onList([], 0);
    await runB;
    expect(b.states.at(-1)!.reason).toContain("หมดหน้า");
    expect(b.page.clicks).toHaveLength(1);
  });

  it("a list whose items all failed to normalize is not the last page; only a truly empty response is", async () => {
    const { page, scanner, states } = setup();
    const run = scanner.start();
    await flush();
    scanner.onList([], 20); // 20 raw items, none usable
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    expect(page.clicks).toHaveLength(1);
    scanner.onList([], 0); // really empty
    await run;
    expect(states.at(-1)!.reason).toContain("หมดหน้า");
  });

  it("stops at the 30-page cap with a reason, without a 31st click", async () => {
    const { page, scanner, states } = setup();
    const run = scanner.start();
    await flush();
    for (let i = 0; i < MAX_PAGES; i++) {
      scanner.onList(batch(i * 2, 2), 2); // 2 new per page: never stale, never 100
      await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    }
    await run;
    expect(states.at(-1)).toMatchObject({ running: false, page: MAX_PAGES });
    expect(states.at(-1)!.reason).toContain("30 หน้า");
    expect(page.clicks).toHaveLength(MAX_PAGES - 1);
  });

  it("a round over all-known products stops at 100 seen (5 pages x 20), not as stale", async () => {
    const known = batch(0, 100);
    const { page, scanner, states } = setup(known.map((p) => p.id));
    const run = scanner.start();
    await flush();
    for (let i = 0; i < 5; i++) {
      scanner.onList(known.slice(i * 20, i * 20 + 20), 20);
      await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    }
    await run;
    expect(states.at(-1)).toMatchObject({ running: false, page: 5, seenCount: 100, newCount: 0 });
    expect(states.at(-1)!.reason).toBe("อ่านสินค้าล่าสุดครบ 100 ตัวแล้ว");
    expect(page.clicks).toHaveLength(4);
  });

  it("stops after 5 pages in a row that add no id seen this round (a pager repeating one page); an unseen id resets the count", async () => {
    const { page, scanner, states } = setup();
    const run = scanner.start();
    await flush();
    const same = batch(0, 10);
    for (let i = 0; i < MAX_STALE_PAGES; i++) {
      // page 1 adds 10 ids; pages 2..5 repeat it (stale 1..4)
      scanner.onList(same, 10);
      await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    }
    scanner.onList(batch(100, 1), 1); // an id not seen yet: resets
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    expect(states.at(-1)!.running).toBe(true);
    for (let i = 0; i < MAX_STALE_PAGES; i++) {
      scanner.onList(same, 10);
      await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    }
    await run;
    expect(states.at(-1)!.reason).toContain("5 หน้าติดกัน");
    expect(page.clicks).toHaveLength(10);
  });

  it("stops at a login page without waiting for a response, and a new press restarts", async () => {
    const { page, scanner, states } = setup();
    page.kind = "login";
    await scanner.start();
    expect(states.at(-1)).toMatchObject({ running: false, page: 0 });
    expect(states.at(-1)!.reason).toContain("เข้าสู่ระบบ");
    expect(page.clicks).toHaveLength(0);
    page.kind = "ok";
    const run = scanner.start();
    await flush();
    expect(page.loads).toBe(2);
    scanner.stop();
    await run;
  });

  it("stops on a captcha shown before a click, and says so", async () => {
    const { page, scanner, states } = setup();
    const run = scanner.start();
    await flush();
    scanner.onList(batch(0, 10), 10);
    page.kind = "captcha";
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    await run;
    expect(page.clicks).toHaveLength(0);
    expect(states.at(-1)!.reason).toContain("captcha");
  });

  it("stops when the owner presses stop, while waiting for a response", async () => {
    const { page, scanner, states } = setup();
    const run = scanner.start();
    await flush();
    scanner.stop();
    await run;
    expect(states.at(-1)!.reason).toContain("กดหยุด");
    expect(page.clicks).toHaveLength(0);
  });

  it("stops when the owner presses stop during the 1 s pause, without clicking", async () => {
    const { page, scanner } = setup();
    const run = scanner.start();
    await flush();
    scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS / 2);
    scanner.stop();
    await run;
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS * 2);
    expect(page.clicks).toHaveLength(0);
  });

  it("stops with a reason when no response arrives within 15 s", async () => {
    const { scanner, states } = setup();
    const run = scanner.start();
    await flush();
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS - 1);
    expect(states.at(-1)!.running).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await run;
    expect(states.at(-1)!.reason).toContain("15 วินาที");
  });

  it("a timeout on a captcha page reports the captcha", async () => {
    const { page, scanner, states } = setup();
    const run = scanner.start();
    await flush();
    page.kind = "captcha";
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS);
    await run;
    expect(states.at(-1)!.reason).toContain("captcha");
  });

  it("stops when the next button cannot be found", async () => {
    const { page, scanner, states } = setup();
    page.next = "missing";
    const run = scanner.start();
    await flush();
    scanner.onList(batch(0, 10), 10);
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    await run;
    expect(states.at(-1)!.reason).toContain("ปุ่ม");
  });

  it("counts a response that arrived while the page was still loading", async () => {
    const { page, scanner } = setup();
    page.load = async () => {
      scanner.onList(batch(0, 10), 10);
    };
    const run = scanner.start();
    await flush();
    await vi.advanceTimersByTimeAsync(CLICK_DELAY_MS);
    expect(page.clicks).toHaveLength(1);
    scanner.stop();
    await run;
  });

  it("ignores a second start while running and a response when idle", async () => {
    const { page, scanner } = setup();
    scanner.onList(batch(0, 5), 5);
    const run = scanner.start();
    await flush();
    void scanner.start();
    await flush();
    expect(page.loads).toBe(1);
    scanner.stop();
    await run;
  });
});

describe("page driver", () => {
  it("classifies login, verification and off-site pages by address", () => {
    expect(classifyUrl(OFFER_URL)).toBe("ok");
    expect(classifyUrl("https://shopee.co.th/buyer/login?next=x")).toBe("login");
    expect(classifyUrl("https://affiliate.shopee.co.th/login")).toBe("login");
    expect(classifyUrl("https://shopee.co.th/verify/captcha")).toBe("captcha");
    expect(classifyUrl("https://example.com/")).toBe("other");
    expect(classifyUrl("not a url")).toBe("other");
  });

  it("loads the offer page, reads the page state and runs the isolated next-button script", async () => {
    const calls: string[] = [];
    let url = OFFER_URL;
    const wc = {
      loadURL: async (u: string) => void calls.push(`load ${u}`),
      getURL: () => url,
      executeJavaScript: async (code: string) => {
        calls.push(code === NEXT_BUTTON_SCRIPT ? "next" : "state");
        return code === NEXT_BUTTON_SCRIPT ? "clicked" : "ok";
      },
    };
    const d = createPageDriver(wc);
    await d.load();
    expect(await d.inspect()).toBe("ok");
    expect(await d.clickNext()).toBe("clicked");
    expect(calls).toEqual([`load ${OFFER_URL}`, "state", "next"]);
    url = "https://shopee.co.th/buyer/login";
    expect(await d.inspect()).toBe("login");
  });

  it("the next-button script checks the origin before it clicks anything", () => {
    const run = (origin: string) => {
      const clicked: string[] = [];
      const btn = { offsetWidth: 1, getClientRects: () => [1], click: () => void clicked.push("x"), querySelector: () => null, getAttribute: () => null, className: "" };
      const doc = { querySelectorAll: () => [btn] };
      const result = new Function("location", "document", `return ${NEXT_BUTTON_SCRIPT}`)({ origin }, doc);
      return { result, clicked };
    };
    expect(run("https://affiliate.shopee.co.th")).toEqual({ result: "clicked", clicked: ["x"] });
    expect(run("https://evil.example")).toEqual({ result: "offsite", clicked: [] });
    expect(run("https://shopee.co.th")).toEqual({ result: "offsite", clicked: [] });
    expect(NEXT_BUTTON_SCRIPT.indexOf("location.origin")).toBeLessThan(NEXT_BUTTON_SCRIPT.indexOf(".click()"));
  });

  it("the next-button script clicks the live pager's page-next span and stops when it is disabled", () => {
    const run = (className: string) => {
      const asked: string[] = [];
      const clicked: string[] = [];
      const next = { offsetWidth: 16, getClientRects: () => [1], click: () => void clicked.push("next"), querySelector: () => null, getAttribute: () => null, className };
      const doc = { querySelectorAll: (s: string) => (asked.push(s), s === ".PaginationNoTotal__wrap .page-item.page-next" ? [next] : []) };
      const result = new Function("location", "document", `return ${NEXT_BUTTON_SCRIPT}`)({ origin: "https://affiliate.shopee.co.th" }, doc);
      return { result, clicked, first: asked[0] };
    };
    expect(run("fa page-item page-next")).toEqual({ result: "clicked", clicked: ["next"], first: ".PaginationNoTotal__wrap .page-item.page-next" });
    expect(run("fa page-item page-next disabled")).toMatchObject({ result: "disabled", clicked: [] });
  });

  it("an off-site answer from the script stops the scan like a missing button", async () => {
    const d = createPageDriver({ loadURL: async () => undefined, getURL: () => OFFER_URL, executeJavaScript: async () => "offsite" });
    expect(await d.clickNext()).toBe("missing");
  });

  it("a script error means 'missing' for the click and 'other' for the state, never a throw", async () => {
    const d = createPageDriver({ loadURL: async () => undefined, getURL: () => OFFER_URL, executeJavaScript: async () => Promise.reject(new Error("x")) });
    expect(await d.clickNext()).toBe("missing");
    expect(await d.inspect()).toBe("other");
  });
});
