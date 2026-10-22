import { useState, type ReactNode } from "react";
import { isShopeeImageUrl, type Product } from "../core/research/shopee";

const baht = (n: number) => `฿${n.toLocaleString("th-TH")}`;

/** The first product image that passes the host check, else null (the card then shows a neutral placeholder). */
export function thumbOf(p: Product): string | null {
  return p.images.find((u) => typeof u === "string" && isShopeeImageUrl(u)) ?? null;
}

export function commissionText(p: Product): string | null {
  if (p.commissionTHB === null && p.commissionRate === null) return null;
  const amount = p.commissionTHB === null ? "" : ` ${baht(p.commissionTHB)}`;
  const rate = p.commissionRate === null ? "" : ` (${+(p.commissionRate * 100).toFixed(1)}%)`;
  return `ค่าคอม${amount}${rate}`;
}

function Thumb({ src }: { src: string | null }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <div className="thumb thumb-empty" aria-hidden="true" />;
  return <img className="thumb" src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

interface Props {
  product: Product;
  reason: string;
  clipped: boolean;
  picked: boolean;
  onPick: () => void;
  /** The quiet per-card buttons. */
  children: ReactNode;
}

export function ProductCard({ product: p, reason, clipped, picked, onPick, children }: Props) {
  const off = p.priceBeforeTHB !== null && p.priceTHB !== null && p.priceBeforeTHB > p.priceTHB;
  const comm = commissionText(p);
  return (
    <li className={`pcard${picked ? " picked" : ""}`} title={reason}>
      <div className="thumb-wrap">
        <Thumb src={thumbOf(p)} />
        <input type="checkbox" className="pick" aria-label={`เลือก ${p.title}`} checked={picked} onChange={onPick} />
        {clipped && <span className="pbadge">ทำคลิปแล้ว</span>}
      </div>
      <div className="pbody">
        <div className="ptitle" title={p.title}>
          {p.title}
        </div>
        <div className="pprice num">
          <span className="now">{p.priceTHB === null ? "-" : baht(p.priceTHB)}</span>
          {off && <s className="was">{baht(p.priceBeforeTHB!)}</s>}
        </div>
        {comm && <div className="pmeta num">{comm}</div>}
        {p.sold !== null && <div className="pmeta num">ขายแล้ว {p.sold.toLocaleString("th-TH")}</div>}
        <div className="pactions">{children}</div>
      </div>
    </li>
  );
}
