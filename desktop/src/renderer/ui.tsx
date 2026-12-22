import { useEffect, useRef, useState, type ReactNode } from "react";

/** Copies text to the clipboard; links are only ever copied, never opened or navigated to. */
export function CopyButton({ text, label = "คัดลอก" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      className="btn btn-sm"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => setDone(true));
      }}
    >
      {done ? "คัดลอกแล้ว" : label}
    </button>
  );
}

/** A right-side panel over the page. Escape and the close button close it; focus goes in on open and back to the opener on close. */
export function Drawer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.focus();
    return () => opener?.focus();
  }, []);
  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside
        className="drawer"
        role="dialog"
        aria-label={title}
        tabIndex={-1}
        ref={ref}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="drawer-head">
          <h2>{title}</h2>
          <button className="btn btn-sm" onClick={onClose}>
            ปิด
          </button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
    </>
  );
}

const ICONS = {
  products: "M3 7l9-4 9 4v10l-9 4-9-4V7zM3 7l9 4 9-4M12 11v10",
  clips: "M4 5h16v14H4zM10 9l5 3-5 3z",
  autopilot: "M12 3a9 9 0 109 9M12 7v5l3 2M17 3l4 2-2 4",
  account: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 3.6-7 8-7s8 3 8 7",
  settings: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4v6M8 14v6",
  check: "M5 12.5l4.5 4.5L19 7.5",
} as const;

/** Small outline icons drawn inline (no icon font, no image files). */
export function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export const fmtDateTime =(iso: string | null | undefined): string => {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString("th-TH", { dateStyle: "medium", timeStyle: "short" });
};
