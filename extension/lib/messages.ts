import type { CollectResult } from "./collector";

export type CollectRequest = { type: "affirun:collect"; catId: number | null; pages: number };
/** content script -> side panel, one per page; the panel answers after it has saved the page. */
export type PageMessage = { type: "affirun:page"; page: number; total: number; items: unknown[] };
export type PageReply = { ok: boolean };
export type CancelRequest = { type: "affirun:cancel" };
export type CollectResponse = { ok: true; result: CollectResult } | { ok: false; error: string };

export const CATEGORIES: { id: number | null; name: string }[] = [
  { id: null, name: "ทั้งหมด" },
  { id: 100636, name: "เครื่องใช้ในบ้าน" },
  { id: 100630, name: "ความงาม" },
  { id: 100629, name: "อาหาร" },
  { id: 100638, name: "เครื่องเขียน" },
];

export const STOP_TEXT: Record<CollectResult["stopped"], string> = {
  done: "เก็บครบตามจำนวนหน้าแล้ว",
  http: "หยุด: Shopee ตอบ HTTP ไม่ใช่ 200",
  "not-json": "หยุด: Shopee ตอบกลับที่ไม่ใช่ JSON",
  "api-code": "หยุด: Shopee ตอบ code ไม่เป็น 0",
  empty: "หยุด: ไม่มีสินค้าในหน้านี้แล้ว",
  "login-redirect": "หยุด: ถูกพาไปหน้า login/captcha กรุณาเข้าสู่ระบบหรือยืนยันตัวตนในแท็บ Shopee เอง",
  network: "หยุด: เชื่อมต่อ Shopee ไม่ได้",
  cancelled: "หยุดตามที่สั่ง",
};
