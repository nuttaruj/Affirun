import type { Overlay } from "../plan/schema";

export const TITLE_END_SEC = 2.5;
export const CALLOUT_SEC = 1.5;
/** Pause between two labels, so no two are ever on screen together. */
export const GAP_SEC = 0.25;
/** The last second of the clip is left clean. */
export const TAIL_SEC = 1;

export interface Label {
  kind: "title" | "callout";
  text: string;
  /** Seconds from the start of the clip; shown while start <= t < end. */
  start: number;
  end: number;
  /** Where the box sits: title centred at the top, callouts alternate left and right. */
  side: "center" | "left" | "right";
  /** Vertical centre of the box as a fraction of the frame height. */
  yFrac: number;
}

/**
 * Timing and position of every label. Title 0-2.5 s at the top, then one callout per 1.5 s
 * alternating left/right around mid-screen; a callout that would end inside the last second is dropped.
 */
export function layoutOverlay(durationSec: number, overlay: Overlay): Label[] {
  const limit = durationSec - TAIL_SEC;
  if (!(limit > 0)) return [];
  const labels: Label[] = [];
  const titleEnd = Math.min(TITLE_END_SEC, limit);
  if (overlay.title.trim() !== "") labels.push({ kind: "title", text: overlay.title, start: 0, end: titleEnd, side: "center", yFrac: 0.12 });
  let start = titleEnd + GAP_SEC;
  overlay.callouts.forEach((text, i) => {
    const end = start + CALLOUT_SEC;
    if (end <= limit && text.trim() !== "") labels.push({ kind: "callout", text, start, end, side: i % 2 === 0 ? "left" : "right", yFrac: 0.5 });
    start = end + GAP_SEC;
  });
  return labels;
}

/** The label to draw at time t, if any. */
export const activeLabel = (labels: readonly Label[], t: number): Label | undefined => labels.find((l) => t >= l.start && t < l.end);

/** Largest font size (px, whole numbers) between min and base at which the text still fits maxWidth; `measure(size)` is the text width at that size. */
export function fitFontSize(measure: (size: number) => number, base: number, minSize: number, maxWidth: number): number {
  let size = Math.max(minSize, Math.floor(base));
  while (size > minSize && measure(size) > maxWidth) size -= 1;
  return size;
}

/** Left edge of a box of the given width for a label side, with a margin on each edge. */
export function boxX(side: Label["side"], frameWidth: number, boxWidth: number, margin: number): number {
  if (side === "left") return margin;
  if (side === "right") return frameWidth - margin - boxWidth;
  return Math.round((frameWidth - boxWidth) / 2);
}
