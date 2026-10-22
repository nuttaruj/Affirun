import type { Estimate } from "./cost";

/** The lengths the owner can pick, in seconds. */
export const CLIP_LENGTHS = [10, 20, 30] as const;

export const fmtUsd = (n: number) => `~$${n.toFixed(2)}`;

export function confirmText(e: Estimate): string {
  return `ขอ ${e.requestedSeconds} → ได้ ~${e.seconds} วินาที (${e.segments} ช่วง) · ราคาประมาณ ${fmtUsd(e.usd)} (ประมาณการ ไม่ใช่ยอดจริง) · กรุณาเปิดแอปนี้ไว้จนกว่าจะเสร็จ`;
}
