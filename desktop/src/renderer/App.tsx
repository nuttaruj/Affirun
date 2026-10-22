import { useEffect, useState } from "react";
import { PLATFORMS, TAB_LABEL, type Platform } from "../core/platforms";
import type { TabsState } from "../core/ipc";
import type { ProductsSnapshot } from "../core/store/productStore";

const EMPTY: ProductsSnapshot = { rows: [], roundCount: 0, total: 0, lastAt: null };
const baht = (n: number | null) => (n === null ? "-" : `฿${n.toLocaleString("th-TH")}`);

export function App() {
  const [tabs, setTabs] = useState<TabsState>({ active: "shopee", notice: null });
  const [snap, setSnap] = useState<ProductsSnapshot>(EMPTY);

  useEffect(() => {
    const api = window.affirun;
    void api.tabsState().then(setTabs);
    void api.listProducts().then(setSnap);
    const offTabs = api.onTabsState(setTabs);
    const offProducts = api.onProductsChanged(setSnap);
    return () => {
      offTabs();
      offProducts();
    };
  }, []);

  const logout = (p: Platform) => {
    if (window.confirm(`ออกจากระบบ ${TAB_LABEL[p]}?`)) void window.affirun.logout(p);
  };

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
        </header>
        {tabs.notice && <p className="notice">{tabs.notice}</p>}
        {snap.lastAt && <p className="muted">เก็บล่าสุด {new Date(snap.lastAt).toLocaleTimeString("th-TH")}</p>}
        {snap.rows.length === 0 ? (
          <p className="muted">ล็อกอิน Shopee affiliate ในแท็บซ้าย แล้วเลื่อนหน้าสินค้า</p>
        ) : (
          <ol className="rows">
            {snap.rows.map((r) => (
              <li key={r.product.id}>
                <span className="rank">{r.rank}</span>
                <div className="info">
                  <div className="title">{r.product.title}</div>
                  <div className="muted">
                    {baht(r.product.priceTHB)} · {r.reason}
                  </div>
                </div>
                <span className="score">{r.score.toFixed(1)}</span>
              </li>
            ))}
          </ol>
        )}
      </aside>
    </div>
  );
}
