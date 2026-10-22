import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { PLATFORMS, TAB_LABEL, type Platform } from "../core/platforms";
import { estimate } from "../core/clip/cost";
import { CLIP_LENGTHS, confirmText, fmtUsd } from "../core/clip/format";
import type { QueueItem } from "../core/clip/queue";
import type { ClipsSnapshot, ScanState, SettingsView, TabsState } from "../core/ipc";
import { estimateOpenRouter } from "../core/openrouter/estimate";
import { selectableDurations, type VideoModelInfo } from "../core/openrouter/video";
import type { Product } from "../core/research/shopee";
import type { ProductsSnapshot } from "../core/store/productStore";
import { SCENES, TEXT_STYLES, TONES } from "../core/style/catalog";
import { ClipCard, QueueBar } from "./Clips";
import { Choices, Settings } from "./Settings";
import { listenForOverlay } from "./overlayHost";
import { cleanTweak, labelOf, summaryOf, type Tweak } from "./styleText";

const EMPTY: ProductsSnapshot = { rows: [], roundCount: 0, total: 0, lastAt: null };
const EMPTY_CLIPS: ClipsSnapshot = {
  views: [],
  notice: "",
  queue: { running: false, stopping: false, total: 0, k: 0, ok: 0, failed: 0, skipped: [], pending: 0, lengths: "", stopReason: "" },
  resuming: false,
  queueRunning: false,
  busy: [],
  totalCostUsd: 0,
};
const baht = (n: number | null) => (n === null ? "-" : `฿${n.toLocaleString("th-TH")}`);

export function App() {
  const [tabs, setTabs] = useState<TabsState>({ active: "shopee", notice: null });
  const [snap, setSnap] = useState<ProductsSnapshot>(EMPTY);
  const [scan, setScan] = useState<ScanState>({ running: false, page: 0, newCount: 0, seenCount: 0, target: 100, reason: null });
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [clips, setClips] = useState<ClipsSnapshot>(EMPTY_CLIPS);
  const [catalog, setCatalog] = useState<VideoModelInfo[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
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
    const offScan = api.onScanState(setScan);
    const offTabs = api.onTabsState(setTabs);
    const offProducts = api.onProductsChanged(setSnap);
    const offClips = api.onClipsChanged(setClips);
    // The overlay listener must be in place before main may ask for a render: mount() is what can trigger one.
    const offOverlay = listenForOverlay(api);
    void api.clipsMount();
    return () => {
      offTabs();
      offScan();
      offProducts();
      offClips();
      offOverlay();
    };
  }, []);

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
  const lenBad = provider === "openrouter" && sel.length > 0 && defaults !== undefined && !orDurations.includes(defaults.seconds);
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
    const want = defaults.seconds;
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
    if (sel.length === 0) return;
    const items: QueueItem[] = sel.map((id) => {
      const override = cleanTweak(tweaks[id]);
      return { productId: id, ...(override ? { override } : {}) };
    });
    // The ticks and tweaks go only if the round was accepted; a refusal keeps them and the notice says why.
    setStartNote("");
    if (await window.affirun.startQueue(items)) {
      setSelected((s) => s.filter((id) => !sel.includes(id)));
      dropTweaks(sel);
    } else setStartNote("เริ่มไม่ได้ ดูข้อความด้านล่าง");
  };

  const est = dialog ? (provider === "openrouter" ? estimateOpenRouter(orInfo, dialog.seconds) : estimate(dialog.seconds)) : null;
  const q = clips.queue;

  return (
    <div className="shell">
      <div className="tabbar">
        {PLATFORMS.map((p) => (
          <div key={p} className={`tab${tabs.active === p ? " active" : ""}`}>
            <button className="tab-main" onClick={() => void window.affirun.selectTab(p)}>
              {TAB_LABEL[p]}
            </button>
            <button className="tab-logout" title={`ออกจากระบบ ${TAB_LABEL[p]}`} onClick={() => logout(p)}>
              ออกจากระบบ
            </button>
          </div>
        ))}
      </div>
      <aside className="panel">
        <header>
          <h1>สินค้า</h1>
          <span className="chip">รอบนี้ {snap.roundCount} ตัว</span>
          <span className="muted">ทั้งหมด {snap.total}</span>
          <button className="btn btn-sm" aria-expanded={settingsOpen} aria-controls="settings-panel" onClick={() => setSettingsOpen((o) => !o)}>
            ตั้งค่า
          </button>
        </header>
        {tabs.notice && <p className="notice">{tabs.notice}</p>}
        <div className="row">
          {scan.running ? (
            <button className="btn btn-sm" onClick={() => void window.affirun.stopScan()}>
              หยุดสแกน
            </button>
          ) : (
            <button className="btn btn-primary btn-sm" onClick={() => void window.affirun.startScan()}>
              สแกน
            </button>
          )}
          {(scan.running || scan.page > 0) && (
            <span className="muted">
              หน้า {scan.page} · อ่าน {scan.seenCount}/{scan.target} · ใหม่ {scan.newCount}
            </span>
          )}
        </div>
        {!scan.running && scan.reason && <p className="notice">สแกนหยุด: {scan.reason}</p>}

        {!settingsOpen && settings && !keySet && (
          <div className="banner">
            <p>ยังไม่ได้ตั้งค่า API key สำหรับสร้างคลิป</p>
            <button className="btn btn-primary btn-sm" onClick={() => setSettingsOpen(true)}>
              ไปตั้งค่า
            </button>
          </div>
        )}
        {settingsOpen && settings && <Settings settings={settings} onSettings={setSettings} catalog={catalog} onCatalog={setCatalog} />}

        {snap.lastAt && <p className="muted">เก็บล่าสุด {new Date(snap.lastAt).toLocaleTimeString("th-TH")}</p>}
        {snap.rows.length > 0 && (
          <div className="row">
            <button className="btn btn-sm" onClick={() => setSelected(snap.rows.map((r) => r.product.id))}>
              เลือกทั้งหมด
            </button>
            <button
              className="btn btn-sm"
              disabled={sel.length === 0}
              onClick={() => {
                dropTweaks(selected);
                setSelected([]);
              }}
            >
              ล้างที่เลือก
            </button>
          </div>
        )}
        {snap.rows.length === 0 ? (
          <p className="muted">ล็อกอิน Shopee affiliate ในแท็บซ้าย แล้วเลื่อนหน้าสินค้า</p>
        ) : (
          <ol className="rows">
            {snap.rows.map((r) => (
              <li key={r.product.id}>
                <input type="checkbox" className="pick" aria-label={`เลือก ${r.product.title}`} checked={selected.includes(r.product.id)} onChange={() => toggle(r.product.id)} />
                <span className="rank">{r.rank}</span>
                <div className="info">
                  <div className="title" title={r.product.title}>
                    {r.product.title}
                  </div>
                  <div className="muted">
                    {baht(r.product.priceTHB)} · {r.reason}
                  </div>
                  <div className="row card-actions">
                    <button className="btn btn-primary btn-sm" disabled={!settings || !orReady || isBusy(r.product.id)} onClick={() => openDialog(r.product)}>
                      สร้างคลิป
                    </button>
                    {selected.includes(r.product.id) && (
                      <button className="btn btn-sm" onClick={() => openTweak(r.product)}>
                        ปรับสไตล์
                      </button>
                    )}
                    {tweaks[r.product.id] && <span className="badge">ปรับเอง</span>}
                  </div>
                </div>
                <span className="score">{r.score.toFixed(1)}</span>
              </li>
            ))}
          </ol>
        )}

        {clips.notice && (
          <p role="status" className="status-line">
            {clips.notice}
          </p>
        )}
        {defaults && (sel.length > 0 || q.running || q.pending > 0 || q.total > 0) && (
          <QueueBar
            snap={clips}
            selectedCount={sel.length}
            summary={summaryOf(defaults)}
            titleOf={titleOf}
            canStart={orReady && keySet}
            lenBad={lenBad}
            note={startNote}
            onStart={() => void startQueue()}
          />
        )}

        {clips.views.length > 0 && (
          <section aria-label="คลิป">
            <h2>คลิป</h2>
            <ul className="clips">
              {clips.views.map((v) => (
                <ClipCard key={v.productId} v={v} snap={clips} />
              ))}
            </ul>
          </section>
        )}
        <p className="footer-cost num">ค่าใช้จ่ายรวมโดยประมาณ {fmtUsd(clips.totalCostUsd)}</p>
      </aside>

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
            <p className="note">{summaryOf({ ...defaults, ...tweaks[dialog.product.id], seconds: dialog.seconds })}</p>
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
