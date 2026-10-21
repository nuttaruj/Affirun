import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { clearProducts, listProducts, openDb } from "../../lib/db";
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
import { clearAll, getBatch, getRoundStart, isAffiliateUrl, refreshTab, viewCandidates, type ViewMode } from "../../lib/sink";
import { clipCooldowns, withCooldown } from "../../lib/clip/cooldown";
import { CLIP_LENGTHS, confirmText, createClipController, fmtUsd, type ClipController } from "./clips";
import type { Product } from "../../lib/research/shopee";
import "./style.css";

type IconName = "refresh" | "expand" | "gear" | "alert" | "info" | "inbox" | "tab" | "film" | "key" | "star";
const ICON_PATHS: Record<IconName, string> = {
  refresh: "M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7",
  expand: "M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z",
  alert: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  info: "M12 16v-4M12 8h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z",
  inbox: "M22 12h-6l-2 3h-4l-2-3H2M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z",
  tab: "M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 9h18",
  film: "M4 4h16v16H4zM8 4v16M16 4v16M4 12h16",
  key: "M21 2l-2 2m-7.6 7.6a5.5 5.5 0 1 1-7.8 7.8 5.5 5.5 0 0 1 7.8-7.8zm0 0L15.5 7.5m0 0 3 3L22 7l-3-3",
  star: "M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z",
};
function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" className={className}>
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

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
  if (IS_FULL && FIXED_TAB !== null) {
    // The id comes from the URL: it must be a live tab on the affiliate site, else this view is bound to nothing.
    try {
      const t = await chrome.tabs.get(FIXED_TAB);
      return isAffiliateUrl(t.url) ? FIXED_TAB : null;
    } catch {
      return null;
    }
  }
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.id !== undefined && isAffiliateUrl(active.url)) return active.id;
  return findShopeeTab();
}

let dbPromise: Promise<IDBDatabase> | null = null;
const getDb = () => (dbPromise ??= openDb());

async function rank(mode: ViewMode, tabId: number | null): Promise<{ rows: Ranked[]; roundCount: number; lastAt: string | null; total: number }> {
  const all = await listProducts(await getDb());
  const batch = tabId === null ? null : await getBatch(chrome.storage.session, tabId);
  const start = await getRoundStart(chrome.storage.session);
  const inRound = start === null ? [] : all.filter((p) => p.lastSeenAt >= start);
  const lastAt = inRound.reduce<string | null>((m, p) => (m === null || p.lastSeenAt > m ? p.lastSeenAt : m), null);
  return { rows: select(viewCandidates(withCooldown(all, await clipCooldowns(await getDb())), mode, batch), { perShop: Infinity }), roundCount: inRound.length, lastAt, total: all.length };
}

export function App() {
  const [geminiKey, setKey] = useState("");
  const [keyStatus, setKeyStatus] = useState("");
  const [status, setStatus] = useState("");
  const [rows, setRows] = useState<Ranked[]>([]);
  const [roundCount, setRoundCount] = useState(0);
  const [storedCount, setStoredCount] = useState(0);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearMsg, setClearMsg] = useState("");
  const [lastAt, setLastAt] = useState<string | null>(null);
  const [hasTab, setHasTab] = useState<boolean | null>(null);
  const [mode, setMode] = useState<ViewMode>("page");
  const [refreshing, setRefreshing] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const modeRef = useRef<ViewMode>("page");
  const tabRef = useRef<number | null>(null);
  const [, setTick] = useState(0);
  const [dialog, setDialog] = useState<{ product: Product; seconds: number } | null>(null);
  const clipsRef = useRef<ClipController | null>(null);
  const reloadRef = useRef<() => void>(() => undefined);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const rankSeq = useRef(0);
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
      const seq = ++rankSeq.current;
      void rank(modeRef.current, tabRef.current).then(
        (r) => {
          if (seq !== rankSeq.current) return; // a newer request superseded this one
          setRows(r.rows);
          setRoundCount(r.roundCount);
          setStoredCount(r.total);
          setLastAt(r.lastAt);
          setStatus("");
        },
        () => {
          if (seq === rankSeq.current) setStatus("อ่านรายการสินค้าที่บันทึกไว้ไม่สำเร็จ");
        },
      );
    };
    const checkTab = () =>
      void resolveTab().then(
        (id) => {
          setHasTab(id !== null);
          if (id !== tabRef.current) {
            tabRef.current = id;
            setRefreshing(false);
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

  const openDialog = (product: Product) => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDialog({ product, seconds: provider === "openrouter" ? (orDurations[0] ?? 0) : 20 });
  };

  const dialogOpen = dialog !== null || confirmClear;
  useEffect(() => {
    if (dialogOpen) dialogRef.current?.focus();
    else {
      openerRef.current?.focus();
      openerRef.current = null;
    }
  }, [dialogOpen]);

  // Escape cancels (never confirms); Tab cycles inside the dialog.
  const onDialogKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      setDialog(null);
      setConfirmClear(false);
      return;
    }
    if (e.key !== "Tab") return;
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:not([disabled]), select:not([disabled]), input:not([disabled])"));
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items[items.length - 1]!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === e.currentTarget)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const openClear = () => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setConfirmClear(true);
  };

  // The tab to act on, validated again (full page: the ?tab= tab must still be an affiliate tab).
  const boundTab = async () => (IS_FULL ? await resolveTab() : (tabRef.current ?? (await resolveTab())));

  // Products only: jobs, videos and the cost ledger stay. Then the round and page batches reset and the tab reloads.
  const clearAllProducts = async () => {
    setConfirmClear(false);
    setClearMsg("");
    try {
      const r = await clearAll({
        clearProducts: async () => clearProducts(await getDb()),
        store: chrome.storage.session,
        reload: (t) => chrome.tabs.reload(t),
        tabId: await boundTab(),
      });
      if (r.reloaded) setRefreshing(true);
      if (r.resetFailed) setClearMsg("ลบสินค้าแล้วแต่รีเซ็ตตัวนับไม่สำเร็จ");
    } catch (e) {
      // Nothing was deleted or reloaded; keep the reason on screen (a rank would not clear it: it has its own line).
      setClearMsg(`ล้างสินค้าไม่สำเร็จ: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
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
      // The full page re-validates its bound tab right before reloading it.
      const id = await boundTab();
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
    <main className="app">
      <header className="app-header">
        <div className="brand">
          <span className="brand-mark">
            <Icon name="film" size={16} />
          </span>
          <h1>Affirun</h1>
        </div>
        <span className="round-chip num">รอบนี้ {roundCount} ตัว</span>
        <div className="header-actions">
          <button className="icon-btn" aria-label="รีเฟรช" title="รีเฟรช" onClick={() => void refresh()}>
            <Icon name="refresh" className={refreshing ? "spin" : undefined} />
          </button>
          {!IS_FULL && (
            <button className="icon-btn" aria-label="ขยายเต็มหน้า" title="ขยายเต็มหน้า" onClick={openFull}>
              <Icon name="expand" />
            </button>
          )}
          <button className="icon-btn" aria-label="ตั้งค่า" title="ตั้งค่า" aria-expanded={settingsOpen} aria-controls="settings-panel" onClick={() => setSettingsOpen((o) => !o)}>
            <Icon name="gear" />
          </button>
        </div>
      </header>

      {!settingsOpen && (provider === "openrouter" ? !orKey.trim() : !geminiKey.trim()) && (
        <div className="banner banner-info">
          <Icon name="key" />
          <div className="banner-body">
            <p>ยังไม่ได้ตั้งค่า API key สำหรับสร้างคลิป</p>
            <button className="btn btn-primary btn-sm" onClick={() => setSettingsOpen(true)}>
              ไปตั้งค่า
            </button>
          </div>
        </div>
      )}

      {settingsOpen && (
        <section className="settings" id="settings-panel" aria-label="ตั้งค่า">
          <h2>ตั้งค่า</h2>
          <label className="field">
            ผู้ให้บริการสร้างวิดีโอ
            <select value={provider} onChange={(e) => void pickProvider(e.target.value as Provider)}>
              <option value="gemini">Gemini</option>
              <option value="openrouter">OpenRouter</option>
            </select>
          </label>
          <label className="field">
            Gemini API key
            <input type="password" autoComplete="off" value={geminiKey} onChange={(e) => setKey(e.target.value)} />
          </label>
          <div className="row">
            <button className="btn btn-primary btn-sm" onClick={() => void saveKey()}>
              บันทึก
            </button>
            <button className="btn btn-sm" onClick={() => void testKey()}>
              ทดสอบ key
            </button>
          </div>
          <p className="note">{KEY_STORAGE_NOTE}</p>
          <p role="status" className="status-line">
            {keyStatus}
          </p>
          {provider === "openrouter" && (
            <div>
              <label className="field">
                OpenRouter API key
                <input type="password" autoComplete="off" value={orKey} onChange={(e) => setOrKey(e.target.value)} />
              </label>
              <div className="row">
                <button className="btn btn-primary btn-sm" onClick={() => void saveOrKey()}>
                  บันทึก
                </button>
                <button className="btn btn-sm" onClick={() => void loadModels()}>
                  โหลดโมเดล
                </button>
              </div>
              <label className="field">
                โมเดลวิดีโอ (เฉพาะที่รองรับเสียง)
                <select value={orModel} onChange={(e) => void pickModel(e.target.value)}>
                  <option value="">-- เลือก --</option>
                  {catalog.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name ?? m.id}
                    </option>
                  ))}
                </select>
              </label>
              <p role="status" className="status-line">
                {orStatus}
              </p>
            </div>
          )}
        </section>
      )}

      <div className="toolbar">
        <div className="segmented">
          <button aria-pressed={mode === "page"} onClick={() => pickMode("page")}>
            หน้านี้
          </button>
          <button aria-pressed={mode === "all"} onClick={() => pickMode("all")}>
            ทั้งหมด
          </button>
        </div>
        <div className="meta num">
          <span role="status">
            เก็บแล้ว {roundCount} ตัวในรอบนี้{lastAt ? ` · เก็บล่าสุด ${new Date(lastAt).toLocaleTimeString("th-TH")}` : ""}
          </span>
          <button className="btn btn-quiet" onClick={openClear}>
            ล้างสินค้าทั้งหมด
          </button>
        </div>
      </div>

      <p role="status" className="status-line">
        {refreshing ? "กำลังโหลดหน้าใหม่…" : ""}
      </p>
      <p className="hint">เปิดหน้าข้อเสนอผลิตภัณฑ์ แล้วเลื่อนหรือเปลี่ยนหมวด ระบบจะเก็บสินค้าที่หน้านั้นโหลดมาให้เอง (แม้ปิดแผงนี้)</p>
      {hasTab === false && (
        <div className="banner banner-error" role="alert">
          <Icon name="alert" />
          <p>ไม่พบแท็บ affiliate.shopee.co.th กรุณาเปิดและเข้าสู่ระบบก่อน</p>
        </div>
      )}
      {hasTab && rows.length === 0 && (
        <div className="empty">
          <Icon name="inbox" size={36} />
          <p>{mode === "page" ? "ยังไม่พบข้อมูลสินค้าจากหน้านี้ ลองกดรีเฟรช" : "ยังไม่มีสินค้าที่เก็บไว้"}</p>
        </div>
      )}
      <p role="status" className="status-line">
        {status}
      </p>
      <p role="alert" className="status-line">
        {clearMsg}
      </p>
      {rows.length > 0 && (
        <ul className="grid">
          {rows.map((r, i) => (
            <li key={r.product.id} className="card">
              <div className="card-top">
                <div className="thumb">
                  {r.product.images[0] && isShopeeImageUrl(r.product.images[0]) && <img src={r.product.images[0]} alt="" />}
                  <span className="rank num">{i + 1}</span>
                </div>
                <div className="card-main">
                  <h3 className="title">{r.product.title}</h3>
                  <div className="price num">{r.product.priceTHB === null ? "-" : `฿${r.product.priceTHB}`}</div>
                </div>
              </div>
              <dl className="stats num">
                <div>
                  <dt>ค่าคอม</dt>
                  <dd className="commission">{r.product.commissionTHB === null ? "-" : `฿${r.product.commissionTHB.toFixed(0)}/ชิ้น`}</dd>
                </div>
                {r.product.commissionRate !== null && (
                  <div>
                    <dt>อัตรา</dt>
                    <dd>{(r.product.commissionRate * 100).toFixed(0)}%</dd>
                  </div>
                )}
                {r.product.sold !== null && (
                  <div>
                    <dt>ขายแล้ว</dt>
                    <dd>{r.product.sold.toLocaleString("th-TH")}</dd>
                  </div>
                )}
                {r.product.rating !== null && (
                  <div>
                    <dt>
                      <Icon name="star" size={12} />
                    </dt>
                    <dd>
                      <span className="sr-only">คะแนน </span>
                      {r.product.rating.toFixed(1)}
                    </dd>
                  </div>
                )}
              </dl>
              <p className="reason">{r.reason}</p>
              <button className="btn btn-primary" disabled={!clips || !orReady || clips.isBusy(r.product.id)} onClick={() => openDialog(r.product)}>
                สร้างคลิป
              </button>
              {clips?.views.get(r.product.id) && <ClipResultView c={clips} productId={r.product.id} link={r.product.affiliateLink} />}
            </li>
          ))}
        </ul>
      )}
      <p role="status" className="status-line">
        {clips?.notice ?? ""}
      </p>
      {clips && <p className="footer-cost num">ค่าใช้จ่ายรวมโดยประมาณ {fmtUsd(clips.totalCostUsd())}</p>}
      {confirmClear && (
        <div className="scrim">
          <div className="dialog" role="dialog" aria-modal="true" aria-label="ยืนยันล้างสินค้า" tabIndex={-1} ref={dialogRef} onKeyDown={onDialogKey}>
            <div className="banner banner-warn" role="alert">
              <Icon name="alert" />
              <p className="num">ลบสินค้าที่เก็บไว้ทั้งหมด {storedCount} ตัว? คลิป ประวัติค่าใช้จ่าย และการกันทำซ้ำ 14 วันจะยังอยู่</p>
            </div>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setConfirmClear(false)}>
                ยกเลิก
              </button>
              <button className="btn btn-primary" onClick={() => void clearAllProducts()}>
                ล้างสินค้าทั้งหมด
              </button>
            </div>
          </div>
        </div>
      )}
      {dialog && est && (
        <div className="scrim">
          <div className="dialog" role="dialog" aria-modal="true" aria-label="ยืนยันสร้างคลิป" tabIndex={-1} ref={dialogRef} onKeyDown={onDialogKey}>
            <p className="dialog-title">{dialog.product.title}</p>
            <label className="field">
              ความยาวที่ขอ
              <select value={dialog.seconds} onChange={(e) => setDialog({ ...dialog, seconds: Number(e.target.value) })}>
                {(provider === "openrouter" ? orDurations : CLIP_LENGTHS).map((n) => (
                  <option key={n} value={n}>
                    {n} วินาที
                  </option>
                ))}
              </select>
            </label>
            <div className="banner banner-warn" role="alert">
              <Icon name="alert" />
              <p>{confirmText(est)}</p>
            </div>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setDialog(null)}>
                ยกเลิก
              </button>
              <button
                className="btn btn-primary"
                disabled={!est.allowed || !clips || clips.isBusy(dialog.product.id)}
                onClick={() => {
                  const d = dialog;
                  setDialog(null);
                  void clips?.confirm(d.product, d.seconds);
                }}
              >
                ยืนยันและเริ่มสร้าง (เสียเงินตามจริง)
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

function ClipResultView({ c, productId, link }: { c: ClipController; productId: string; link: string | null }) {
  const v = c.views.get(productId);
  if (!v) return null;
  const working = v.phase === "running" || v.phase === "resuming";
  const stage = v.phase === "done" || v.stage === "done" ? 2 : v.stage === "generating" ? 1 : 0;
  const steps = ["วางแผน", "สร้างวิดีโอ", "เสร็จแล้ว"];
  return (
    <div className="clip">
      <p role="status" className="clip-msg">
        {v.message}
        {v.reason ? ` · ${v.reason}` : ""} <span className="clip-cost num">· ค่าใช้จ่ายโดยประมาณ {fmtUsd(v.costUsd)}</span>
      </p>
      {(working || v.phase === "done") && (
        <ol className="steps" aria-label="ขั้นตอนการสร้างคลิป">
          {steps.map((s, i) => (
            <li key={s} data-state={v.phase === "done" || i < stage ? "done" : i === stage ? "active" : "todo"}>
              {s}
            </li>
          ))}
        </ol>
      )}
      {v.blobUrl && <video src={v.blobUrl} controls />}
      {v.caption && (
        <p className="caption">
          {v.caption} {(v.hashtags ?? []).join(" ")}
        </p>
      )}
      {v.blobUrl && link && <p className="link">ลิงก์แอฟฟิลิเอต: {link}</p>}
      <div className="row">
        {v.phase === "paused" && !c.resuming && (
          <button className="btn btn-primary btn-sm" onClick={() => void c.resume()}>
            ทำต่อ
          </button>
        )}
        {v.blobUrl && (
          <>
            <button className="btn btn-sm" onClick={() => void c.copyCaption(productId, (t) => navigator.clipboard.writeText(t), link)}>
              คัดลอกแคปชัน
            </button>
            <button className="btn btn-sm" onClick={() => void c.download(productId)}>
              ดาวน์โหลดซ้ำ
            </button>
          </>
        )}
        {(v.phase === "done" || v.phase === "failed" || v.phase === "needs_reconcile") && (
          <button className="btn btn-sm btn-danger" onClick={() => void c.remove(productId)}>
            ลบ
          </button>
        )}
      </div>
    </div>
  );
}
