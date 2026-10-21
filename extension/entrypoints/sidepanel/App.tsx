import { useEffect, useRef, useState } from "react";
import { DEFAULT_PAGES, MAX_PAGES, clampPages } from "../../lib/collector";
import { listProducts, openDb, upsertProducts } from "../../lib/db";
import { CATEGORIES, STOP_TEXT, type CollectRequest, type CollectResponse, type PageMessage } from "../../lib/messages";
import { select, type Ranked } from "../../lib/research/score";
import { isShopeeImageUrl } from "../../lib/research/shopee";
import { KEY_STORAGE_NOTE, getGeminiKey, setGeminiKey, testGeminiKey } from "../../lib/settings";
import { createPageSink } from "../../lib/sink";

async function findShopeeTab(): Promise<number | null> {
  const tabs = await chrome.tabs.query({ url: "https://affiliate.shopee.co.th/*" });
  return tabs.find((t) => t.id !== undefined)?.id ?? null;
}

let dbPromise: Promise<IDBDatabase> | null = null;
const getDb = () => (dbPromise ??= openDb());

async function rank(catId: number | null): Promise<Ranked[]> {
  const all = await listProducts(await getDb());
  return select(all, { top: 10, ...(catId !== null ? { catId } : {}) });
}

export function App() {
  const [geminiKey, setKey] = useState("");
  const [keyStatus, setKeyStatus] = useState("");
  const [pages, setPages] = useState(DEFAULT_PAGES);
  const [collecting, setCollecting] = useState(false);
  const tabRef = useRef<number | null>(null);
  const sinkRef = useRef<ReturnType<typeof createPageSink> | null>(null);
  const [cat, setCat] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Ranked[]>([]);
  const catId = cat === "" ? null : Number(cat);

  useEffect(() => {
    void getGeminiKey().then(setKey);
    const onMsg = (m: PageMessage, sender: chrome.runtime.MessageSender, sendResponse: (r: { ok: boolean }) => void) => {
      if (sender.id !== chrome.runtime.id || m?.type !== "affirun:page" || !sinkRef.current) return false;
      setStatus(`กำลังเก็บหน้า ${m.page}/${m.total} ...`);
      void sinkRef.current.push(m.page, m.items).then((ok) => sendResponse({ ok }), () => sendResponse({ ok: false }));
      return true;
    };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, []);

  // The list survives closing and reopening the panel: it is read back from IndexedDB, not kept in memory.
  useEffect(() => {
    void rank(catId).then(setRows, () => setStatus("อ่านรายการสินค้าที่บันทึกไว้ไม่สำเร็จ"));
  }, [catId]);

  const saveKey = async () => {
    await setGeminiKey(geminiKey);
    setKeyStatus("บันทึก key แล้ว");
  };

  const testKey = async () => {
    setKeyStatus("กำลังทดสอบ key ...");
    const r = await testGeminiKey(geminiKey);
    setKeyStatus(r.ok ? "key ใช้งานได้" : r.error);
  };

  const run = async () => {
    setBusy(true);
    setCollecting(true);
    try {
      const tabId = await findShopeeTab();
      if (tabId === null) {
        setStatus("ไม่พบแท็บ affiliate.shopee.co.th กรุณาเปิดและเข้าสู่ระบบก่อน แล้วกดเก็บสินค้าอีกครั้ง");
        return;
      }
      tabRef.current = tabId;
      const db = await getDb();
      const sink = createPageSink((products) => upsertProducts(db, products));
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
      if (failed) note = `บันทึกหน้า ${failed.page} ไม่สำเร็จ · หน้าก่อนหน้า (${pagesSaved} หน้า) บันทึกแล้ว`;
      setStatus(note);
      if (pagesSaved > 0) setRows(await rank(catId));
    } catch (e) {
      setStatus(e instanceof RangeError ? "จำนวนหน้าไม่ถูกต้อง" : "เก็บสินค้าไม่สำเร็จ");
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

  return (
    <main style={{ fontFamily: "sans-serif", padding: 8, fontSize: 13 }}>
      <h1 style={{ fontSize: 16 }}>Affirun</h1>
      <fieldset>
        <legend>ตั้งค่า</legend>
        <label>
          Gemini API key <input type="password" autoComplete="off" value={geminiKey} onChange={(e) => setKey(e.target.value)} />
        </label>{" "}
        <button onClick={() => void saveKey()}>บันทึก</button> <button onClick={() => void testKey()}>ทดสอบ key</button>
        <p style={{ margin: "4px 0" }}>{KEY_STORAGE_NOTE}</p>
        <p role="status" style={{ margin: 0 }}>
          {keyStatus}
        </p>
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
        <button disabled={busy} onClick={() => void run()}>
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
            {rows.map((r, i) => (
              <tr key={r.product.id}>
                <td>{i + 1}</td>
                <td>{r.product.images[0] && isShopeeImageUrl(r.product.images[0]) && <img src={r.product.images[0]} width={40} alt="" />}</td>
                <td>{r.product.title}</td>
                <td>{r.product.priceTHB === null ? "-" : `฿${r.product.priceTHB}`}</td>
                <td>{r.product.commissionTHB === null ? "-" : `฿${r.product.commissionTHB.toFixed(0)}`}</td>
                <td>{r.reason}</td>
                <td>
                  <button disabled title="เปิดใช้งานในขั้นตอนถัดไป">
                    สร้างคลิป
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
