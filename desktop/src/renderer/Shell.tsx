import { fmtUsd } from "../core/clip/format";
import { PAGES, PAGE_LABEL, type Page } from "../core/layout";
import { PLATFORMS, TAB_LABEL, type Platform } from "../core/platforms";
import type { StatusView } from "./model";
import { Icon } from "./ui";

export function Sidebar({ page, onGo }: { page: Page; onGo: (p: Page) => void }) {
  return (
    <nav className="sidebar" aria-label="เมนูหลัก">
      <div className="brand">Affirun</div>
      {PAGES.map((p) => (
        <button key={p} className={`nav${page === p ? " active" : ""}`} aria-current={page === p ? "page" : undefined} onClick={() => onGo(p)}>
          <Icon name={p} />
          {PAGE_LABEL[p]}
        </button>
      ))}
    </nav>
  );
}

export function StatusStrip({ status, costUsd, notice, onAlert }: { status: StatusView; costUsd: number; notice: string | null; onAlert: (a: StatusView["alerts"][number]) => void }) {
  const alert = status.alerts[0];
  return (
    <header className="strip">
      <div className="strip-work" role="status">
        {status.work.length === 0 ? <span className="muted">ไม่มีงานที่กำลังทำ</span> : status.work.map((w) => <span key={w} className="work"><span className="pulse" aria-hidden="true" />{w}</span>)}
      </div>
      {alert && (
        <div className="strip-alert" role="alert">
          <span className="dot" aria-hidden="true" />
          <span className="alert-text">{alert.text}</span>
          {status.alerts.length > 1 && <span className="muted num">+{status.alerts.length - 1}</span>}
          <button className="btn btn-sm" onClick={() => onAlert(alert)}>
            {alert.action}
          </button>
        </div>
      )}
      {notice && !alert && <span className="strip-notice" title={notice}>{notice}</span>}
      <span className="strip-cost num">ค่าใช้จ่ายรวมโดยประมาณ {fmtUsd(costUsd)}</span>
    </header>
  );
}

export function AccountPage({ active, onSelect, onLogout }: { active: Platform; onSelect: (p: Platform) => void; onLogout: (p: Platform) => void }) {
  return (
    <div className="account">
      <div className="tabbar">
        {PLATFORMS.map((p) => (
          <div key={p} className={`tab${active === p ? " active" : ""}`}>
            <button className="tab-main" onClick={() => onSelect(p)}>
              {TAB_LABEL[p]}
            </button>
            <button className="tab-logout" title={`ออกจากระบบ ${TAB_LABEL[p]}`} onClick={() => onLogout(p)}>
              ออกจากระบบ
            </button>
          </div>
        ))}
        <span className="muted tab-hint">ล็อกอินที่นี่ครั้งเดียว แอปจะอ่านรายการสินค้าให้เอง</span>
      </div>
      <p className="muted account-fallback">กำลังเปิดเบราว์เซอร์ ...</p>
    </div>
  );
}
