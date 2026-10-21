import { useEffect, useRef, useState } from "react";
import { DEFAULT_PAGES, MAX_PAGES, clampPages } from "../../lib/collector";
import { listProducts, openDb, upsertProducts } from "../../lib/db";
import { CATEGORIES, STOP_TEXT, type CollectRequest, type CollectResponse, type PageMessage } from "../../lib/messages";
import { select, type Ranked } from "../../lib/research/score";
import { isShopeeImageUrl } from "../../lib/research/shopee";
import { createOpenRouterClient } from "../../lib/openrouter/http";
import { estimateOpenRouter } from "../../lib/openrouter/estimate";
import { listVideoModels, selectableDurations, selectableModels, type VideoModelInfo } from "../../lib/openrouter/video";
import {
  KEY_STORAGE_NOTE,
  getGeminiKey,
  getOpenRouterKey,
  getOpenRouterModel,
  getProvider,
  setGeminiKey,
  setOpenRouterKey,
  setOpenRouterModel,
  setProvider,
  testGeminiKey,
  type Provider,
} from "../../lib/settings";
import { createPageSink } from "../../lib/sink";
import { CLIP_LENGTHS, confirmText, createClipController, fmtUsd, type ClipController } from "./clips";
import type { Product } from "../../lib/research/shopee";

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
  const [, setTick] = useState(0);
  const [dialog, setDialog] = useState<{ product: Product; seconds: number } | null>(null);
  const clipsRef = useRef<ClipController | null>(null);
  const [provider, setProviderState] = useState<Provider>("gemini");
  const [orKey, setOrKey] = useState("");
  const [orModel, setOrModel] = useState("");
  const [catalog, setCatalog] = useState<VideoModelInfo[]>([]);
  const [orStatus, setOrStatus] = useState("");
  const orInfo = catalog.find((m) => m.id === orModel);
  const orDurations = orInfo ? selectableDurations(orInfo) : [];

  useEffect(() => {
    void getGeminiKey().then(setKey);
    void getProvider().then(setProviderState);
    void getOpenRouterKey().then(setOrKey);
    void getOpenRouterModel().then(setOrModel);
    const onMsg = (m: PageMessage, sender: chrome.runtime.MessageSender, sendResponse: (r: { ok: boolean }) => void) => {
      if (sender.id !== chrome.runtime.id || m?.type !== "affirun:page" || !sinkRef.current) return false;
      setStatus(`กำลังเก็บหน้า ${m.page}/${m.total} ...`);
      void sinkRef.current.push(m.page, m.items).then((ok) => sendResponse({ ok }), () => sendResponse({ ok: false }));
      return true;
    };
    chrome.runtime.onMessage.addListener(onMsg);
    return () => chrome.runtime.onMessage.removeListener(onMsg);
  }, []);

  // Clips: resume saved jobs once when the panel opens; Blob URLs are revoked when it closes.
  useEffect(() => {
    let off = false;
    void getDb().then((db) => {
      if (off) return;
      const c = createClipController({
        db,
        getKey: getGeminiKey,
        getOpenRouter: async () => ({ provider: await getProvider(), key: await getOpenRouterKey(), model: await getOpenRouterModel() }),
        download: (o) => chrome.downloads.download(o),
        onChange: () => setTick((n) => n + 1),
      });
      clipsRef.current = c;
      void c.mount();
    });
    return () => {
      off = true;
      clipsRef.current?.dispose();
      clipsRef.current = null;
    };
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

  const pickProvider = async (p: Provider) => {
    setProviderState(p);
    await setProvider(p);
  };

  const saveOrKey = async () => {
    await setOpenRouterKey(orKey);
    setOrStatus("บันทึก key แล้ว");
  };

  // The catalog is a GET; only models with an explicit audio flag and a known audio price are offered.
  const loadModels = async () => {
    setOrStatus("กำลังโหลดโมเดล ...");
    try {
      const models = selectableModels(await listVideoModels(createOpenRouterClient({ apiKey: orKey.trim() })));
      setCatalog(models);
      setOrStatus(models.length ? `พบ ${models.length} โมเดลที่รองรับเสียง` : "ไม่พบโมเดลที่รองรับเสียงและมีราคาชัดเจน");
      if (orModel && !models.some((m) => m.id === orModel)) await pickModel("");
    } catch {
      setOrStatus("โหลดรายการโมเดลไม่สำเร็จ ตรวจ key และอินเทอร์เน็ต");
    }
  };

  const pickModel = async (id: string) => {
    setOrModel(id);
    await setOpenRouterModel(id);
  };

  const autoLoaded = useRef(false);
  useEffect(() => {
    if (provider === "openrouter" && orKey.trim() && !autoLoaded.current) {
      autoLoaded.current = true;
      void loadModels();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider, orKey]);

  const orReady =provider !== "openrouter" || (orModel !== "" && orDurations.length > 0);

  const openDialog = (product: Product) => setDialog({ product, seconds: provider === "openrouter" ? (orDurations[0] ?? 0) : 20 });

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

  const clips = clipsRef.current;
  const est = dialog && clips ? (provider === "openrouter" ? estimateOpenRouter(orInfo, dialog.seconds) : clips.estimate(dialog.seconds)) : null;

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
        <p>
          <label>
            ผู้ให้บริการสร้างวิดีโอ{" "}
            <select value={provider} onChange={(e) => void pickProvider(e.target.value as Provider)}>
              <option value="gemini">Gemini</option>
              <option value="openrouter">OpenRouter</option>
            </select>
          </label>
        </p>
        {provider === "openrouter" && (
          <div>
            <label>
              OpenRouter API key <input type="password" autoComplete="off" value={orKey} onChange={(e) => setOrKey(e.target.value)} />
            </label>{" "}
            <button onClick={() => void saveOrKey()}>บันทึก</button> <button onClick={() => void loadModels()}>โหลดโมเดล</button>
            <p>
              <label>
                โมเดลวิดีโอ (เฉพาะที่รองรับเสียง){" "}
                <select value={orModel} onChange={(e) => void pickModel(e.target.value)}>
                  <option value="">-- เลือก --</option>
                  {catalog.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name ?? m.id}
                    </option>
                  ))}
                </select>
              </label>
            </p>
            <p role="status" style={{ margin: 0 }}>
              {orStatus}
            </p>
          </div>
        )}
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
                  <button disabled={!clips || !orReady || clips.isBusy(r.product.id)} onClick={() => openDialog(r.product)}>
                    สร้างคลิป
                  </button>
                  {clips?.views.get(r.product.id) && <ClipResultView c={clips} productId={r.product.id} link={r.product.affiliateLink} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {clips?.notice && <p role="status">{clips.notice}</p>}
      {clips && <p>ค่าใช้จ่ายรวมโดยประมาณ {fmtUsd(clips.totalCostUsd())}</p>}
      {dialog && est && (
        <div role="dialog" aria-label="ยืนยันสร้างคลิป" style={{ position: "fixed", inset: 8, background: "#fff", border: "1px solid #888", padding: 8, overflow: "auto" }}>
          <p>{dialog.product.title}</p>
          <label>
            ความยาวที่ขอ{" "}
            <select value={dialog.seconds} onChange={(e) => setDialog({ ...dialog, seconds: Number(e.target.value) })}>
              {(provider === "openrouter" ? orDurations : CLIP_LENGTHS).map((n) => (
                <option key={n} value={n}>
                  {n} วินาที
                </option>
              ))}
            </select>
          </label>
          <p role="alert">{confirmText(est)}</p>
          <button
            disabled={!est.allowed || !clips || clips.isBusy(dialog.product.id)}
            onClick={() => {
              const d = dialog;
              setDialog(null);
              void clips?.confirm(d.product, d.seconds);
            }}
          >
            ยืนยันและเริ่มสร้าง (เสียเงินตามจริง)
          </button>{" "}
          <button onClick={() => setDialog(null)}>ยกเลิก</button>
        </div>
      )}
    </main>
  );
}

function ClipResultView({ c, productId, link }: { c: ClipController; productId: string; link: string | null }) {
  const v = c.views.get(productId);
  if (!v) return null;
  return (
    <div style={{ marginTop: 4 }}>
      <div role="status">
        {v.message}
        {v.reason ? ` · ${v.reason}` : ""} · ค่าใช้จ่ายโดยประมาณ {fmtUsd(v.costUsd)}
      </div>
      {v.blobUrl && <video src={v.blobUrl} controls width={160} />}
      {v.caption && (
        <p>
          {v.caption} {(v.hashtags ?? []).join(" ")}
        </p>
      )}
      {v.blobUrl && link && <p>ลิงก์แอฟฟิลิเอต: {link}</p>}
      {v.phase === "paused" && !c.resuming && <button onClick={() => void c.resume()}>ทำต่อ</button>}
      {v.blobUrl && (
        <>
          <button onClick={() => void c.copyCaption(productId, (t) => navigator.clipboard.writeText(t), link)}>คัดลอกแคปชัน</button>{" "}
          <button onClick={() => void c.download(productId)}>ดาวน์โหลดซ้ำ</button>
        </>
      )}
      {(v.phase === "done" || v.phase === "failed" || v.phase === "needs_reconcile") && <button onClick={() => void c.remove(productId)}>ลบ</button>}
    </div>
  );
}
