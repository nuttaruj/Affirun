import { useEffect, useRef, useState } from "react";
import { listProducts, openDb } from "../../lib/db";
import type { CapturedMessage } from "../../lib/messages";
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
import { getBatch, getRoundStart, isAffiliateUrl, refreshTab, resetRound, viewCandidates, type ViewMode } from "../../lib/sink";
import { CLIP_LENGTHS, confirmText, createClipController, fmtUsd, type ClipController } from "./clips";
import type { Product } from "../../lib/research/shopee";

async function findShopeeTab(): Promise<number | null> {
  const tabs = await chrome.tabs.query({ url: "https://affiliate.shopee.co.th/*" });
  return tabs.find((t) => t.id !== undefined)?.id ?? null;
}

// Full-page view is opened as sidepanel.html?view=full&tab=<affiliate tab id>; the side panel itself has no params.
const pageParams = new URLSearchParams(typeof location === "undefined" ? "" : location.search);
const IS_FULL = pageParams.get("view") === "full";
const FIXED_TAB = /^\d+$/.test(pageParams.get("tab") ?? "") ? Number(pageParams.get("tab")) : null;

/** The affiliate tab this view is bound to: the one in the URL (full page), else the active tab, else any affiliate tab. */
async function resolveTab(): Promise<number | null> {
  if (IS_FULL && FIXED_TAB !== null) return FIXED_TAB;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id !== undefined && isAffiliateUrl(active.url)) return active.id;
  return findShopeeTab();
}

let dbPromise: Promise<IDBDatabase> | null = null;
const getDb = () => (dbPromise ??= openDb());

async function rank(mode: ViewMode, tabId: number | null): Promise<{ rows: Ranked[]; roundCount: number; lastAt: string | null }> {
  const all = await listProducts(await getDb());
  const batch = tabId === null ? null : await getBatch(chrome.storage.session, tabId);
  const start = await getRoundStart(chrome.storage.session);
  const inRound = start === null ? [] : all.filter((p) => p.lastSeenAt >= start);
  const lastAt = inRound.reduce<string | null>((m, p) => (m === null || p.lastSeenAt > m ? p.lastSeenAt : m), null);
  return { rows: select(viewCandidates(all, mode, batch), { perShop: Infinity }), roundCount: inRound.length, lastAt };
}

export function App() {
  const [geminiKey, setKey] = useState("");
  const [keyStatus, setKeyStatus] = useState("");
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<Ranked[]>([]);
  const [roundCount, setRoundCount] = useState(0);
  const [lastAt, setLastAt] = useState<string | null>(null);
  const [hasTab, setHasTab] = useState<boolean | null>(null);
  const [mode, setMode] = useState<ViewMode>("page");
  const [refreshing, setRefreshing] = useState(false);
  const modeRef = useRef<ViewMode>("page");
  const tabRef = useRef<number | null>(null);
  const [, setTick] = useState(0);
  const [dialog, setDialog] = useState<{ product: Product; seconds: number } | null>(null);
  const clipsRef = useRef<ClipController | null>(null);
  const reloadRef = useRef<() => void>(() => undefined);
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
    const reload = () => {
      void rank(modeRef.current, tabRef.current).then(
        (r) => {
          setRows(r.rows);
          setRoundCount(r.roundCount);
          setLastAt(r.lastAt);
          setStatus("");
        },
        () => setStatus("อ่านรายการสินค้าที่บันทึกไว้ไม่สำเร็จ"),
      );
    };
    const checkTab = () =>
      void resolveTab().then(
        (id) => {
          setHasTab(id !== null);
          if (id !== tabRef.current) {
            tabRef.current = id;
            reload();
          }
        },
        () => setHasTab(null),
      );
    const onMsg = (m: CapturedMessage, sender: chrome.runtime.MessageSender) => {
      if (sender.id !== chrome.runtime.id || m?.type !== "captured") return false;
      if (m.tabId === tabRef.current) setRefreshing(false);
      reload();
      return false;
    };
    // The reloaded page finished loading: stop waiting even if it fetched no product list.
    const onTabUpdated = (id: number, change: { status?: string }) => {
      if (id === tabRef.current && change.status === "complete") setRefreshing(false);
      checkTab();
    };
    reloadRef.current = reload;
    reload();
    checkTab();
    chrome.runtime.onMessage.addListener(onMsg);
    chrome.tabs.onUpdated.addListener(onTabUpdated);
    chrome.tabs.onRemoved.addListener(checkTab);
    chrome.tabs.onActivated.addListener(checkTab);
    return () => {
      chrome.runtime.onMessage.removeListener(onMsg);
      chrome.tabs.onUpdated.removeListener(onTabUpdated);
      chrome.tabs.onRemoved.removeListener(checkTab);
      chrome.tabs.onActivated.removeListener(checkTab);
    };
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

  const newRound = async () => {
    await resetRound(chrome.storage.session);
    reloadRef.current();
  };

  const pickMode = (m: ViewMode) => {
    modeRef.current = m;
    setMode(m);
    reloadRef.current();
  };

  // Refresh only reloads the affiliate tab; the page refetches by itself and the capture hears it.
  const refresh = async () => {
    setRefreshing(true);
    try {
      const id = tabRef.current ?? (await resolveTab());
      if (!(await refreshTab((t) => chrome.tabs.reload(t), id))) {
        setRefreshing(false);
        setStatus("ไม่พบแท็บ affiliate.shopee.co.th กรุณาเปิดและเข้าสู่ระบบก่อน");
      }
    } catch {
      setRefreshing(false);
      setStatus("โหลดหน้าใหม่ไม่สำเร็จ แท็บอาจถูกปิดไปแล้ว");
    }
  };

  const openFull = () => {
    const q = tabRef.current === null ? "" : `&tab=${tabRef.current}`;
    void chrome.tabs.create({ url: chrome.runtime.getURL(`/sidepanel.html?view=full${q}` as "/sidepanel.html") });
  };

  const clips = clipsRef.current;
  const est = dialog && clips ? (provider === "openrouter" ? estimateOpenRouter(orInfo, dialog.seconds) : clips.estimate(dialog.seconds)) : null;

  return (
    <main style={{ fontFamily: "sans-serif", padding: 8, fontSize: 13 }}>
      <h1 style={{ fontSize: 16 }}>Affirun</h1>
      <p>
        <button onClick={() => void refresh()}>รีเฟรช</button>{" "}
        <button aria-pressed={mode === "page"} onClick={() => pickMode("page")}>
          หน้านี้
        </button>{" "}
        <button aria-pressed={mode === "all"} onClick={() => pickMode("all")}>
          ทั้งหมด
        </button>
        {!IS_FULL && (
          <>
            {" "}
            <button onClick={openFull}>ขยายเต็มหน้า</button>
          </>
        )}
      </p>
      {refreshing && <p role="status">กำลังโหลดหน้าใหม่…</p>}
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
      <p>เปิดหน้าข้อเสนอผลิตภัณฑ์ แล้วเลื่อนหรือเปลี่ยนหมวด ระบบจะเก็บสินค้าที่หน้านั้นโหลดมาให้เอง (แม้ปิดแผงนี้)</p>
      {hasTab === false && <p role="alert">ไม่พบแท็บ affiliate.shopee.co.th กรุณาเปิดและเข้าสู่ระบบก่อน</p>}
      <p role="status">
        เก็บแล้ว {roundCount} ตัวในรอบนี้{lastAt ? ` · เก็บล่าสุด ${new Date(lastAt).toLocaleTimeString("th-TH")}` : ""}{" "}
        <button onClick={() => void newRound()}>เริ่มรอบใหม่</button>
      </p>
      {hasTab && rows.length === 0 && <p>{mode === "page" ? "ยังไม่พบข้อมูลสินค้าจากหน้านี้ ลองกดรีเฟรช" : "ยังไม่มีสินค้าที่เก็บไว้"}</p>}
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
