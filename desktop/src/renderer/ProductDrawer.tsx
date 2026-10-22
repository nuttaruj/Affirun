import { useState } from "react";
import { isShopeeImageUrl } from "../core/research/shopee";
import type { ProductRow } from "../core/store/productStore";
import { commissionText, Thumb } from "./ProductCard";
import { CopyButton, Drawer, fmtDateTime } from "./ui";

const baht = (n: number) => `฿${n.toLocaleString("th-TH")}`;

function LinkRow({ label, value }: { label: string; value: string | null }) {
  return (
    <div className="kv">
      <span className="k">{label}</span>
      {value ? (
        <span className="v link-line">
          <span className="link-text" title={value}>
            {value}
          </span>
          <CopyButton text={value} />
        </span>
      ) : (
        <span className="v muted">ไม่มีข้อมูล</span>
      )}
    </div>
  );
}

interface Props {
  row: ProductRow;
  /** Why "สร้างคลิป" is off, or null when it can be pressed. */
  blockedReason: string | null;
  making: boolean;
  /** A clip of this product exists: offer to open it instead of making another. */
  hasClip: boolean;
  onViewClip: () => void;
  onMake: () => void;
  onClose: () => void;
}

export function ProductDrawer({ row, blockedReason, making, hasClip, onViewClip, onMake, onClose }: Props) {
  const p = row.product;
  const images = p.images.filter((u) => typeof u === "string" && isShopeeImageUrl(u));
  const [shown, setShown] = useState(0);
  const comm = commissionText(p);
  const off = p.priceBeforeTHB !== null && p.priceTHB !== null && p.priceBeforeTHB > p.priceTHB;
  return (
    <Drawer title="รายละเอียดสินค้า" onClose={onClose}>
      <div className="gallery">
        <div className="gallery-main">
          <Thumb key={images[shown] ?? "none"} src={images[shown] ?? null} />
        </div>
        {images.length > 1 && (
          <div className="gallery-strip">
            {images.map((u, i) => (
              <button key={u} className={`gallery-thumb${i === shown ? " on" : ""}`} aria-label={`รูปที่ ${i + 1}`} aria-pressed={i === shown} onClick={() => setShown(i)}>
                <Thumb src={u} />
              </button>
            ))}
          </div>
        )}
      </div>
      <h3 className="drawer-title">{p.title}</h3>
      <div className="pprice num">
        <span className="now">{p.priceTHB === null ? "-" : baht(p.priceTHB)}</span>
        {off && <s className="was">{baht(p.priceBeforeTHB!)}</s>}
      </div>
      <div className="kvs">
        <div className="kv">
          <span className="k">ค่าคอม</span>
          <span className="v num">{comm ? comm.replace(/^ค่าคอม\s*/, "") : "-"}</span>
        </div>
        <div className="kv">
          <span className="k">ขายแล้ว</span>
          <span className="v num">{p.sold === null ? "-" : p.sold.toLocaleString("th-TH")}</span>
        </div>
        <div className="kv">
          <span className="k">ร้านค้า</span>
          <span className="v">
            {p.shopName ?? "-"}
            {p.shopRating !== null && <span className="num muted"> · คะแนนร้าน {+p.shopRating.toFixed(1)}</span>}
          </span>
        </div>
        <div className="kv">
          <span className="k">คะแนนสินค้า</span>
          <span className="v num">{p.rating === null ? "ยังไม่มีรีวิว" : `${+p.rating.toFixed(1)} (${(p.ratingCount ?? 0).toLocaleString("th-TH")} รีวิว)`}</span>
        </div>
        <LinkRow label="ลิงก์แอฟฟิลิเอต" value={p.affiliateLink} />
        <LinkRow label="ลิงก์สินค้า" value={p.productUrl} />
        <div className="kv">
          <span className="k">เห็นครั้งแรก</span>
          <span className="v">{fmtDateTime(row.firstSeenAt)}</span>
        </div>
        <div className="kv">
          <span className="k">เห็นล่าสุด</span>
          <span className="v">{fmtDateTime(row.lastSeenAt)}</span>
        </div>
        <div className="kv">
          <span className="k">ทำคลิปเมื่อ</span>
          <span className="v">{row.clippedAt ? fmtDateTime(row.clippedAt) : "ยังไม่เคยทำคลิป"}</span>
        </div>
      </div>
      <div className="row">
        {hasClip ? (
          <button className="btn btn-primary" onClick={onViewClip}>
            ดูคลิป
          </button>
        ) : (
          <button className="btn btn-primary" disabled={blockedReason !== null} title={blockedReason ?? undefined} onClick={onMake}>
            {making ? "กำลังสร้าง…" : "สร้างคลิป"}
          </button>
        )}
        {blockedReason && <span className="note">{blockedReason}</span>}
      </div>
    </Drawer>
  );
}
