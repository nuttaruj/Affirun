import { useEffect, useRef, useState } from "react";
import { ApiError, exportProduct, getRanked, isShopeeImageUrl, makeClipCommand, type ApiConfig, type RankedProduct } from "../../lib/api";
import { DEFAULT_PAGES, MAX_PAGES, clampPages } from "../../lib/collector";
import { CATEGORIES, STOP_TEXT, type CollectRequest, type CollectResponse, type PageMessage } from "../../lib/messages";
import { createPageSink } from "../../lib/sink";

const DEFAULT_URL = "http://127.0.0.1:8787";

const errText = (e: unknown): string => {
  if (e instanceof ApiError) {
    if (e.status === 401) return "token ไม่ถูกต้อง";
    if (e.status === 403) return "backend ไม่ยอมรับ extension นี้ (ตรวจ AFFIRUN_EXTENSION_ID)";
    if (e.status === 409) return "สินค้านี้ส่งไปทำคลิปแล้ว";
    if (e.status === 0) return "backend ตอบกลับในรูปแบบที่ไม่คาดคิด";
    return `backend ตอบ ${e.status} (${e.code})`;
  }
  return "เชื่อมต่อ backend ไม่ได้ ตรวจว่ารัน pnpm serve อยู่";
};

async function findShopeeTab(): Promise<number | null> {
  const tabs = await chrome.tabs.query({ url: "https://affiliate.shopee.co.th/*" });
  return tabs.find((t) => t.id !== undefined)?.id ?? null;
}

export function App() {
  const [baseUrl, setBaseUrl] = useState(DEFAULT_URL);
  const [token, setToken] = useState("");
  const [pages, setPages] = useState(DEFAULT_PAGES);
  const [collecting, setCollecting] = useState(false);
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const tabRef = useRef<number | null>(null);
  const sinkRef = useRef<ReturnType<typeof createPageSink> | null>(null);
  const [cat, setCat] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<RankedProduct[]>([]);
  const [exported, setExported] = useState<Record<string, { dir: string } | string>>({});

  useEffect(() => {
    void chrome.storage.local.get(["baseUrl", "token"]).then((v) => {
      if (typeof v.baseUrl === "string") setBaseUrl(v.baseUrl);
      if (typeof v.token === "string") setToken(v.token);
    });
    const onMsg = (m: PageMessage, sender: chrome.runtime.MessageSender, sendResponse: (r: { ok: boolean }) => void) => {
      if (sender.id !== chrome.runtime.id || m?.type !== "affirun:page" || !sinkRef.current) return false;
      setStatus(`กำลังเก็บหน้า ${m.page}/${m.total} ...`);
      void sinkRef.current.push(m.page, m.items).then((ok) => sendResponse({ ok }), () => sendResponse({ ok: false }));
      return true;
    };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, []);

  const cfg = (): ApiConfig => ({ baseUrl, token });
  const catId = cat === "" ? null : Number(cat);

  const saveSettings = async () => {
    await chrome.storage.local.set({ baseUrl, token });
    setStatus("บันทึกการตั้งค่าแล้ว");
  };

  const run = async () => {
    setBusy(true);
    setCollecting(true);
    setRows([]);
    try {
      const tabId = await findShopeeTab();
      if (tabId === null) {
        setStatus("ไม่พบแท็บ affiliate.shopee.co.th กรุณาเปิดและเข้าสู่ระบบก่อน แล้วกดเก็บสินค้าอีกครั้ง");
        return;
      }
      tabRef.current = tabId;
      const sink = createPageSink(cfg());
      sinkRef.current = sink;
      setStatus("กำลังเริ่มเก็บ...");
      const req: CollectRequest = { type: "affirun:collect", catId, pages: clampPages(pages) };
      let resp: CollectResponse | undefined;
      try {
        resp = (await chrome.tabs.sendMessage(tabId, req)) as CollectResponse | undefined;
      } catch {
        setStatus("ติดต่อหน้า Shopee ไม่ได้ ลองรีเฟรชแท็บนั้นแล้วกดใหม่");
        return;
      }
      if (!resp?.ok) {
        setStatus(resp && "error" in resp && resp.error === "already running" ? "กำลังเก็บอยู่แล้ว" : "เก็บสินค้าไม่สำเร็จ");
        return;
      }
      const { result } = resp;
      const { saved, skipped, pagesSaved, failed } = sink.result;
      let note = `${STOP_TEXT[result.stopped]}${result.detail ? ` (${result.detail})` : ""} · เก็บ ${result.pages} หน้า · บันทึก ${saved} ข้าม ${skipped}`;
      if (failed) note = `บันทึกหน้า ${failed.page} ไม่สำเร็จ: ${errText(failed.error)} · หน้าก่อนหน้า (${pagesSaved} หน้า) บันทึกแล้ว`;
      if (pagesSaved > 0) {
        try {
          setRows(await getRanked(cfg(), { top: 10, cat: catId }));
        } catch (e) {
          note += ` · ดึงรายการแนะนำไม่สำเร็จ: ${errText(e)}`;
        }
      }
      setStatus(note);
    } catch (e) {
      setStatus(e instanceof RangeError ? "จำนวนหน้าไม่ถูกต้อง" : errText(e));
    } finally {
      sinkRef.current = null;
      tabRef.current = null;
      setCollecting(false);
      setBusy(false);
    }
  };

  const cancel = () => {
    if (tabRef.current !== null) void chrome.tabs.sendMessage(tabRef.current, { type: "affirun:cancel" }).catch(() => undefined);
    setStatus("กำลังหยุดหลังหน้าปัจจุบัน...");
  };

  const send = async (id: string) => {
    if (sending[id]) return;
    setSending((s) => ({ ...s, [id]: true }));
    try {
      const { dir } = await exportProduct(cfg(), id);
      setExported((s) => ({ ...s, [id]: { dir } }));
    } catch (e) {
      setExported((s) => ({ ...s, [id]: errText(e) }));
    } finally {
      setSending((s) => ({ ...s, [id]: false }));
    }
  };

  return (
    <main style={{ fontFamily: "sans-serif", padding: 8, fontSize: 13 }}>
      <h1 style={{ fontSize: 16 }}>Affirun</h1>
      <fieldset>
        <legend>ตั้งค่า</legend>
        <label>
          Backend URL <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
        </label>
        <br />
        <label>
          Token <input type="password" value={token} onChange={(e) => setToken(e.target.value)} />
        </label>{" "}
        <button onClick={() => void saveSettings()}>บันทึก</button>
      </fieldset>
      <p>
        <label>
          หมวด{" "}
          <select value={cat} onChange={(e) => setCat(e.target.value)}>
            {CATEGORIES.map((c) => (
              <option key={c.id ?? "all"} value={c.id ?? ""}>
                {c.name}
              </option>
            ))}
          </select>
        </label>{" "}
        <label>
          จำนวนหน้า{" "}
          <input
            type="number"
            min={1}
            max={MAX_PAGES}
            value={pages}
            style={{ width: 48 }}
            onChange={(e) => {
              const n = Number(e.target.value);
              setPages(Number.isFinite(n) ? clampPages(n) : DEFAULT_PAGES);
            }}
          />
        </label>{" "}
        <button disabled={busy || !token} onClick={() => void run()}>
          เก็บสินค้า
        </button>{" "}
        <button disabled={!collecting} onClick={cancel}>
          หยุด
        </button>
      </p>
      <p role="status">{status}</p>
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>รูป</th>
              <th>ชื่อ</th>
              <th>ราคา</th>
              <th>ค่าคอม</th>
              <th>เหตุผล</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const ex = exported[r.product.id];
              return (
                <tr key={r.product.id}>
                  <td>{i + 1}</td>
                  <td>{r.product.images[0] && isShopeeImageUrl(r.product.images[0]) && <img src={r.product.images[0]} width={40} alt="" />}</td>
                  <td>{r.product.title}</td>
                  <td>{r.product.priceTHB === null ? "-" : `฿${r.product.priceTHB}`}</td>
                  <td>{r.product.commissionTHB === null ? "-" : `฿${r.product.commissionTHB.toFixed(0)}`}</td>
                  <td>{r.reason}</td>
                  <td>
                    <button disabled={typeof ex === "object" || sending[r.product.id] === true} onClick={() => void send(r.product.id)}>
                      ส่งไปทำคลิป
                    </button>
                    {typeof ex === "string" && <div role="alert">{ex}</div>}
                    {typeof ex === "object" && (
                      <div>
                        <div>บันทึกที่ {ex.dir}</div>
                        <code>{makeClipCommand(ex.dir)}</code>{" "}
                        <button onClick={() => void navigator.clipboard.writeText(makeClipCommand(ex.dir))}>คัดลอกคำสั่ง</button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </main>
  );
}
