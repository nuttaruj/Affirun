import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { TAB_LABEL, type Platform } from "../core/platforms";
import { DEFAULT_AUTOPILOT, type AutopilotView } from "../core/autopilot";
import { AUTO_SECONDS, autoSeconds } from "../core/clip/autoLength";
import { estimate } from "../core/clip/cost";
import { CLIP_LENGTHS, confirmText } from "../core/clip/format";
import type { QueueItem } from "../core/clip/queue";
import type { ClipsSnapshot, ScanState, SettingsView, TabsState } from "../core/ipc";
import { isPage, type Page } from "../core/layout";
import { estimateOpenRouter } from "../core/openrouter/estimate";
import { selectableDurations, type VideoModelInfo } from "../core/openrouter/video";
import type { Product } from "../core/research/shopee";
import type { ProductsSnapshot } from "../core/store/productStore";
import { SCENES, TEXT_STYLES, TONES } from "../core/style/catalog";
import { AutopilotPage } from "./AutopilotPage";
import { ClipsPage } from "./Clips";
import { existingClip, HAS_CLIP_TEXT, ProductsPage } from "./ProductsPage";
import { Choices, Settings } from "./Settings";
import { AccountPage, Sidebar, StatusStrip } from "./Shell";
import { statusOf, type Alert, type ClipFilter } from "./model";
import { listenForOverlay } from "./overlayHost";
import { cleanTweak, labelOf, summaryOf, type Tweak } from "./styleText";

const EMPTY: ProductsSnapshot = { rows: [], roundCount: 0, total: 0, lastAt: null };
const EMPTY_CLIPS: ClipsSnapshot = {
  views: [],
  notice: "",
  queue: { running: false, stopping: false, total: 0, k: 0, ok: 0, failed: 0, skipped: [], pending: 0, lengths: "", stopReason: "" },
  resuming: false,
  queueRunning: false,
  autoRunning: false,
  busy: [],
  totalCostUsd: 0,
};

const PAGE_KEY = "affirun.page";
/** The last page of this session (sessionStorage: it survives a reload, not a restart). */
const loadPage = (): Page => {
  try {
    const v = window.sessionStorage.getItem(PAGE_KEY);
    return isPage(v) ? v : "products";
  } catch {
    return "products";
  }
};

export function App() {
  const [page, setPageState] = useState<Page>(loadPage);
  const [clipFilter, setClipFilter] = useState<ClipFilter>("all");
  const [openClip, setOpenClip] = useState<string | null>(null);
  const [openProduct, setOpenProduct] = useState<string | null>(null);
  const [tabs, setTabs] = useState<TabsState>({ active: "shopee", notice: null });
  const [snap, setSnap] = useState<ProductsSnapshot>(EMPTY);
  const [scan, setScan] = useState<ScanState>({ running: false, page: 0, newCount: 0, seenCount: 0, target: 100, reason: null });
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [clips, setClips] = useState<ClipsSnapshot>(EMPTY_CLIPS);
  const [auto, setAuto] = useState<AutopilotView>({ ...DEFAULT_AUTOPILOT, text: "", attention: false, madeToday: 0, spentToday: 0 });
  const [catalog, setCatalog] = useState<VideoModelInfo[]>([]);
  /** Product ids in the order they were ticked. */
  const [selected, setSelected] = useState<string[]>([]);
  const [tweaks, setTweaks] = useState<Record<string, Tweak>>({});
  const [dialog, setDialog] = useState<{ product: Product; seconds: number } | null>(null);
  const [tweakDlg, setTweakDlg] = useState<{ product: Product; value: Tweak } | null>(null);
  const [startNote, setStartNote] = useState("");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const api = window.affirun;
    void api.tabsState().then(setTabs);
    void api.listProducts().then(setSnap);
    void api.getSettings().then(setSettings);
    void api.clipsState().then(setClips);
    void api.scanState().then(setScan);
    void api.autopilot().then(setAuto);
    const offAuto = api.onAutopilotChanged(setAuto);
    const offScan = api.onScanState(setScan);
    const offTabs = api.onTabsState(setTabs);
    const offProducts = api.onProductsChanged(setSnap);
    const offClips = api.onClipsChanged(setClips);
    // The overlay listener must be in place before main may ask for a render: mount() is what can trigger one.
    const offOverlay = listenForOverlay(api);
    void api.clipsMount();
    return () => {
      offAuto();
      offTabs();
      offScan();
      offProducts();
      offClips();
      offOverlay();
    };
  }, []);

  // Main shows the embedded browser on the account page only; it learns the page here (also once at start).
  useEffect(() => {
    void window.affirun.setPage(page);
    try {
      window.sessionStorage.setItem(PAGE_KEY, page);
    } catch {
      /* storage unavailable: the page just is not remembered */
    }
  }, [page]);
  const go = (p: Page) => {
    setOpenProduct(null);
    setOpenClip(null);
    setPageState(p);
  };
  const onAlert = (a: Alert) => {
    if (a.clipFilter) setClipFilter(a.clipFilter);
    go(a.page);
  };

  const logout = (p: Platform) => {
    if (window.confirm(`ออกจากระบบ ${TAB_LABEL[p]}?`)) void window.affirun.logout(p);
  };

  const provider = settings?.provider ?? "gemini";
  const defaults = settings?.clipDefaults;
  const orInfo = catalog.find((m) => m.id === settings?.openrouterModel);
  const orDurations = orInfo ? selectableDurations(orInfo) : [];
  const orReady = provider !== "openrouter" || (settings?.openrouterModel !== "" && orDurations.length > 0);
  const keySet = settings ? settings.keys[provider] : true;
  const isBusy = (id: string) => clips.queueRunning || clips.resuming || clips.busy.includes(id);

  const rowIds = new Set(snap.rows.map((r) => r.product.id));
  const sel = selected.filter((id) => rowIds.has(id));
  const lenBad = provider === "openrouter" && sel.length > 0 && defaults !== undefined && !(defaults.autoLength ? AUTO_SECONDS.some((s) => orDurations.includes(s)) : orDurations.includes(defaults.seconds));
  const titleOf = (id: string) => snap.rows.find((r) => r.product.id === id)?.product.title ?? clips.views.find((v) => v.productId === id)?.title ?? id;
  const dropTweaks = (ids: string[]) => setTweaks((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !ids.includes(id))));
  // Unticking forgets that product's tweak, so a hidden tweak never lingers.
  const toggle = (id: string) => {
    if (selected.includes(id)) dropTweaks([id]);
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  };

  const openDialog = (product: Product) => {
    if (!defaults) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const want = (defaults.autoLength ? autoSeconds(product, provider === "openrouter" ? orDurations : undefined) : undefined) ?? defaults.seconds;
    setDialog({ product, seconds: provider === "openrouter" ? (orDurations.includes(want) ? want : (orDurations[0] ?? 0)) : want });
  };
  const openTweak = (product: Product) => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTweakDlg({ product, value: { ...tweaks[product.id] } });
  };
  const saveTweak = () => {
    if (!tweakDlg) return;
    const clean = cleanTweak(tweakDlg.value);
    setTweaks((all) => {
      const next = { ...all };
      if (clean) next[tweakDlg.product.id] = clean;
      else delete next[tweakDlg.product.id];
      return next;
    });
    setTweakDlg(null);
  };

  const dialogOpen = dialog !== null || tweakDlg !== null;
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
      setTweakDlg(null);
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

  // One click here confirms the whole round: it is the owner's go-ahead for every clip in it.
  const startQueue = async () => {
    // A product that already has a clip is skipped: remove the old clip first to make a new one.
    const todo = sel.filter((id) => !existingClip(clips, id));
    if (todo.length === 0) return setStartNote(HAS_CLIP_TEXT);
    const items: QueueItem[] = todo.map((id) => {
      const override = cleanTweak(tweaks[id]);
      return { productId: id, ...(override ? { override } : {}) };
    });
    // The ticks and tweaks go only if the round was accepted; a refusal keeps them and the notice says why.
    setStartNote("");
    if (await window.affirun.startQueue(items)) {
      setSelected((s) => s.filter((id) => !sel.includes(id)));
      dropTweaks(sel);
      if (todo.length < sel.length) setStartNote(`ข้าม ${sel.length - todo.length} ตัวที่มีคลิปแล้ว`);
    } else setStartNote("เริ่มไม่ได้ ดูข้อความด้านล่าง");
  };

  const est = dialog ? (provider === "openrouter" ? estimateOpenRouter(orInfo, dialog.seconds) : estimate(dialog.seconds)) : null;
  const status = statusOf(scan, clips.views, auto);

  return (
    <div className="shell">
      <Sidebar page={page} onGo={go} />
      <StatusStrip status={status} costUsd={clips.totalCostUsd} notice={tabs.notice} onAlert={onAlert} />
      <main className="content">
        {page === "products" && (
          <ProductsPage
            snap={snap}
            scan={scan}
            clips={clips}
            settings={settings}
            defaults={defaults}
            keySet={keySet}
            orReady={orReady}
            lenBad={lenBad}
            selected={sel}
            tweaks={tweaks}
            startNote={startNote}
            summary={defaults ? summaryOf(defaults) : ""}
            openId={openProduct}
            setOpenId={setOpenProduct}
            isBusy={isBusy}
            titleOf={titleOf}
            go={go}
            onToggle={toggle}
            onSelect={setSelected}
            onClearSelected={() => {
              dropTweaks(selected);
              setSelected([]);
            }}
            onMake={openDialog}
            onViewClip={(id) => {
              setOpenProduct(null);
              setOpenClip(id);
              go("clips");
            }}
            onTweak={openTweak}
            onStartQueue={() => void startQueue()}
          />
        )}
        {page === "clips" && (
          <ClipsPage
            snap={clips}
            filter={clipFilter}
            setFilter={setClipFilter}
            openId={openClip}
            setOpenId={setOpenClip}
            hasProduct={(id) => rowIds.has(id)}
            onJump={(id) => {
              go("products");
              setOpenProduct(id);
            }}
          />
        )}
        {page === "autopilot" && <AutopilotPage view={auto} auto={defaults?.autoLength ?? true} seconds={defaults?.seconds ?? 10} go={go} />}
        {page === "account" && <AccountPage active={tabs.active} onSelect={(p) => void window.affirun.selectTab(p)} onLogout={logout} />}
        {page === "settings" && (settings ? <Settings settings={settings} onSettings={setSettings} catalog={catalog} onCatalog={setCatalog} /> : <p className="empty">กำลังโหลดการตั้งค่า ...</p>)}
      </main>

      {dialog && est && defaults && (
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
            <p className="note">{summaryOf({ ...defaults, ...tweaks[dialog.product.id], autoLength: false, seconds: dialog.seconds })}</p>
            <div className="banner banner-warn" role="alert">
              <p>{confirmText(est)}</p>
            </div>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setDialog(null)}>
                ยกเลิก
              </button>
              <button
                className="btn btn-primary"
                disabled={!est.allowed || isBusy(dialog.product.id)}
                onClick={() => {
                  const d = dialog;
                  setDialog(null);
                  void window.affirun.confirmClip({ productId: d.product.id, seconds: d.seconds, ...(cleanTweak(tweaks[d.product.id]) ? { override: cleanTweak(tweaks[d.product.id])! } : {}) });
                }}
              >
                ยืนยันและเริ่มสร้าง (เสียเงินตามจริง)
              </button>
            </div>
          </div>
        </div>
      )}
      {tweakDlg && defaults && (
        <div className="scrim">
          <div className="dialog" role="dialog" aria-modal="true" aria-label="ปรับสไตล์สินค้า" tabIndex={-1} ref={dialogRef} onKeyDown={onDialogKey}>
            <p className="dialog-title">{tweakDlg.product.title}</p>
            {(
              [
                ["scene", "ฉาก", SCENES],
                ["tone", "โทนการพูด", TONES],
                ["text", "ตัวหนังสือบนคลิป", TEXT_STYLES],
              ] as const
            ).map(([key, label, list]) => (
              <label className="field" key={key}>
                {label}
                <select value={tweakDlg.value[key] ?? ""} onChange={(e) => setTweakDlg({ ...tweakDlg, value: { ...tweakDlg.value, [key]: e.target.value || undefined } })}>
                  <Choices list={list} blank={`ใช้ค่าเริ่มต้น (${labelOf(list, defaults[key])})`} />
                </select>
              </label>
            ))}
            <p className="note">ตัวละครปรับรายสินค้าไม่ได้ (ใช้ตัวเดียวกันทั้งรอบ)</p>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setTweakDlg(null)}>
                ยกเลิก
              </button>
              <button className="btn" onClick={() => setTweakDlg({ ...tweakDlg, value: {} })}>
                ใช้ค่าเริ่มต้นทั้งหมด
              </button>
              <button className="btn btn-primary" onClick={saveTweak}>
                ตกลง
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
