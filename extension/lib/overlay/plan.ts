import { boxX, fitFontSize, type Label } from "./layout";
import { rgba } from "./color";
import { TILT_DEG, TITLE_TILT_DEG, animState, labelRng, tiltOf, type AnimState } from "./motion";
import type { OverlayLook } from "./styles";

/** The safe rectangle, as fractions of the frame. Every label, at every instant of its animation, stays inside it. */
/** Nothing below this fraction of the height: TikTok's caption and buttons live there. */
export const SAFE_BOTTOM = 0.8;
/** Nothing right of this fraction of the width, at any height: the right-hand button rail and the top-right icons. */
export const SAFE_RIGHT = 0.88;
export const SAFE_LEFT = 0.02;
export const SAFE_TOP = 0.02;
/** Envelope sampling step, a quarter of a 30 fps frame, so every frame time is a sample. */
const STEP_SEC = 1 / 120;
/** Where the product usually is, as a fraction of the frame; arrows point there. */
export const PRODUCT_Y = 0.56;

export interface Piece {
  text: string;
  /** Left edge from the start of the text. */
  x: number;
  w: number;
  keyword: boolean;
}

export interface Arrow {
  /** Local coordinates: the origin is the centre of the label box. */
  x0: number;
  y0: number;
  cx: number;
  cy: number;
  x1: number;
  y1: number;
  /** Arrowhead tips. */
  head: [number, number, number, number];
  length: number;
  width: number;
  /** Dash pattern that draws the stroke in; built once. */
  dash: number[];
}

export interface Rect {
  l: number;
  t: number;
  r: number;
  b: number;
}

export interface LabelPlan {
  label: Label;
  index: number;
  frameW: number;
  size: number;
  pieces: Piece[];
  textW: number;
  boxW: number;
  boxH: number;
  /** Centre of the box in the frame. */
  cx: number;
  cy: number;
  /** Left edge of the text, relative to the box centre. */
  textX: number;
  /** Icon slot: its centre relative to the box centre and its size; null for none. */
  icon: { x: number; size: number } | null;
  tilt: number;
  idlePhase: number;
  strokePx: number;
  arrow: Arrow | null;
  /** Flat [x, y, ...] points of the starburst, local coordinates; null for none. */
  burst: number[] | null;
  /** Sticker fill as a ready colour string; null when the style has no sticker. */
  stickerFill: string | null;
  /** Everything that can be drawn, relative to the box centre, before any pose: box, burst, arrow, stroke and shadow bleed. */
  local: Rect;
  /** Filled in by the painter on first use (it belongs to one canvas). */
  gradient: { fill: CanvasGradient | null };
}

export interface PlanInput {
  label: Label;
  index: number;
  look: OverlayLook;
  frameW: number;
  frameH: number;
  seed: number;
  /** Text width at a font size; the only thing that touches a canvas. */
  measure: (size: number, text: string) => number;
}

/** The word worth highlighting in a title: a token with a digit, else the longest one. Needs two or more words. */
export function splitKeyword(text: string): { pre: string; keyword: string; post: string } | null {
  const parts = text.split(/(\s+)/);
  const words = parts.map((p, i) => ({ p, i })).filter((x) => x.i % 2 === 0 && x.p !== "");
  if (words.length < 2) return null;
  const pick = words.find((x) => /\d/.test(x.p)) ?? words.reduce((a, b) => (b.p.length > a.p.length ? b : a));
  return { pre: parts.slice(0, pick.i).join(""), keyword: pick.p, post: parts.slice(pick.i + 1).join("") };
}

function arrowOf(boxW: number, boxH: number, cx: number, cy: number, W: number, H: number, size: number, sign: number, mag: number): Arrow | null {
  const tx = W / 2 - cx;
  const ty = H * PRODUCT_Y - cy;
  let sx: number;
  let sy: number;
  if (Math.abs(tx) - boxW / 2 > 0.06 * W) {
    sx = Math.sign(tx) * (boxW / 2 + size * 0.15);
    sy = boxH * 0.2;
  } else {
    sx = Math.max(-boxW * 0.3, Math.min(boxW * 0.3, tx));
    sy = boxH / 2 + size * 0.15;
  }
  let dx = tx - sx;
  let dy = ty - sy;
  let dist = Math.hypot(dx, dy);
  let L = Math.min(0.15 * W, dist * 0.8);
  // The product is right behind the box: point down and inward with a short arrow instead.
  if (dist < size * 2) {
    dx = (tx >= 0 ? 1 : -1) * 0.3;
    dy = 1;
    dist = Math.hypot(dx, dy);
    L = 0.1 * W;
  }
  const ux = dx / dist;
  const uy = dy / dist;
  const x1 = sx + ux * L;
  const y1 = sy + uy * L;
  const bend = sign * (0.25 + mag * 0.25) * L;
  const qx = (sx + x1) / 2 - uy * bend;
  const qy = (sy + y1) / 2 + ux * bend;
  let length = 0;
  let px = sx;
  let py = sy;
  for (let i = 1; i <= 16; i++) {
    const u = i / 16;
    const x = (1 - u) ** 2 * sx + 2 * (1 - u) * u * qx + u * u * x1;
    const y = (1 - u) ** 2 * sy + 2 * (1 - u) * u * qy + u * u * y1;
    length += Math.hypot(x - px, y - py);
    px = x;
    py = y;
  }
  const a = Math.atan2(y1 - qy, x1 - qx);
  const hl = size * 0.38;
  const spread = (150 * Math.PI) / 180;
  return {
    x0: sx,
    y0: sy,
    cx: qx,
    cy: qy,
    x1,
    y1,
    head: [x1 + Math.cos(a + spread) * hl, y1 + Math.sin(a + spread) * hl, x1 + Math.cos(a - spread) * hl, y1 + Math.sin(a - spread) * hl],
    length,
    width: Math.max(2, size * 0.1),
    dash: [length * 1.03, length * 1.03],
  };
}

const SPIKES = 14;

function burstOf(boxW: number, boxH: number, W: number, jitter: readonly number[]): number[] {
  const spikes = SPIKES;
  const rx = Math.min(boxW * 0.6, 0.38 * W);
  const ry = boxH * 0.95;
  const pts: number[] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const a = (i / (spikes * 2)) * Math.PI * 2 - Math.PI / 2;
    const k = i % 2 === 0 ? 0.92 + jitter[i / 2]! * 0.08 : 0.78;
    pts.push(Math.cos(a) * rx * k, Math.sin(a) * ry * k);
  }
  return pts;
}

/** Everything about a label that does not change from frame to frame: fonts, widths, boxes, arrow, tilt. Pure given `measure`. */
export function planLabel(i: PlanInput): LabelPlan {
  const { label, look, frameW: W, frameH: H } = i;
  const isTitle = label.kind === "title";
  const face = isTitle ? look.title : look.callout;
  const rng = labelRng(i.seed, i.index);
  // Fixed draw order keeps every value stable whatever the style.
  const tilt = tiltOf(rng, isTitle ? TITLE_TILT_DEG : TILT_DEG);
  const idlePhase = rng() * 1.6;
  const curveSign = rng() < 0.5 ? -1 : 1;
  const curveMag = rng();

  const jitter = Array.from({ length: SPIKES }, () => rng());

  const base = (isTitle ? look.titleSize : look.calloutSize) * W;
  const pad = base * 0.45;
  const hasIcon = !isTitle && look.icon !== null && look.sticker !== null;
  const iconSlot = hasIcon ? base * 1.05 : 0;
  const sticker = isTitle ? null : look.sticker;
  const safe: Rect = { l: SAFE_LEFT * W, r: SAFE_RIGHT * W, t: SAFE_TOP * H, b: SAFE_BOTTOM * H };

  const build = (maxBox: number): LabelPlan => {
  const size = fitFontSize((px) => i.measure(px, label.text), base, Math.max(6, Math.round(base * 0.25)), maxBox - pad * 2 - iconSlot);

  const kw = isTitle ? splitKeyword(label.text) : null;
  const pieces: Piece[] = [];
  if (kw) {
    let x = 0;
    for (const [text, keyword] of [[kw.pre, false], [kw.keyword, true], [kw.post, false]] as const) {
      if (text === "") continue;
      const w = i.measure(size, text);
      pieces.push({ text, x, w, keyword });
      x += w;
    }
  }
  const textW = pieces.length > 0 ? pieces.reduce((s, p) => s + p.w, 0) : i.measure(size, label.text);
  if (pieces.length === 0) pieces.push({ text: label.text, x: 0, w: textW, keyword: false });

  const boxW = textW + pad * 2 + iconSlot;
  const boxH = size + pad * 1.2;
  const left = boxX(label.side, W, boxW, W * (label.side === "right" ? 0.12 : 0.05));
  const cx = left + boxW / 2;
  const cy = label.yFrac * H;
  const textX = -boxW / 2 + pad + iconSlot;
  const icon = hasIcon ? { x: -boxW / 2 + pad + iconSlot / 2 - base * 0.05, size: iconSlot * 0.8 } : null;
  const arrow = isTitle ? null : arrowOf(boxW, boxH, cx, cy, W, H, size, curveSign, curveMag);
  const burst = isTitle && look.burst ? burstOf(boxW, boxH, W, jitter) : null;
  const strokePx = Math.max(2, size * face.strokeEm);

  // Local extent: box, burst, arrow, plus the stroke and the shadow bleed (the shadow falls further down).
  const side = strokePx / 2 + size * 0.1;
  const local: Rect = { l: -boxW / 2 - side, r: boxW / 2 + side, t: -boxH / 2 - side, b: boxH / 2 + strokePx / 2 + size * 0.5 };
  const grow = (x: number, y: number, m: number) => {
    local.l = Math.min(local.l, x - m);
    local.r = Math.max(local.r, x + m);
    local.t = Math.min(local.t, y - m);
    local.b = Math.max(local.b, y + m);
  };
  if (burst) for (let k = 0; k < burst.length; k += 2) grow(burst[k]!, burst[k + 1]!, side);
  if (arrow) for (const [x, y] of [[arrow.x0, arrow.y0], [arrow.cx, arrow.cy], [arrow.x1, arrow.y1], [arrow.head[0], arrow.head[1]], [arrow.head[2], arrow.head[3]]] as const) grow(x, y, arrow.width * 1.6);

  return { label, index: i.index, frameW: W, size, pieces, textW, boxW, boxH, cx, cy, textX, icon, tilt, idlePhase, strokePx, arrow, burst, stickerFill: sticker ? rgba(sticker.fill, sticker.fillAlpha) : null, local, gradient: { fill: null } };
  };

  // Shrink the text until the whole motion envelope (entrance offsets, peak scale, idle, wiggle, burst, arrow) fits the safe rectangle, then slide the label to sit inside it.
  let maxBox = (isTitle ? 0.72 : 0.6) * W;
  let plan = build(maxBox);
  for (let n = 0; n < 8; n++) {
    const env = envelopeOf(plan, look);
    const f = Math.min((safe.r - safe.l) / (env.r - env.l), (safe.b - safe.t) / (env.b - env.t));
    if (f >= 1) break;
    maxBox *= f * 0.97;
    plan = build(maxBox);
  }
  const env = envelopeOf(plan, look);
  let sx = 0;
  if (env.r > safe.r) sx = safe.r - env.r;
  if (env.l + sx < safe.l) sx = safe.l - env.l;
  let sy = 0;
  if (env.b > safe.b) sy = safe.b - env.b;
  if (env.t + sy < safe.t) sy = safe.t - env.t;
  return { ...plan, cx: plan.cx + sx, cy: plan.cy + sy };
}

/** The animation of a label at a time since it started; the same call the painter and the tests use. */
export const animAt = (p: LabelPlan, look: OverlayLook, local: number): AnimState =>
  animState({
    local,
    duration: p.label.end - p.label.start,
    enter: look.enter,
    exit: look.exit,
    idle: look.idle,
    side: p.label.side,
    isTitle: p.label.kind === "title",
    punch: look.punch,
    idlePhase: p.idlePhase,
  });

/** Frame rectangle covered by the label in one pose of its animation. */
export function planBounds(p: LabelPlan, st: Pick<AnimState, "scale" | "dx" | "dy" | "rot">): Rect {
  const a = p.tilt + st.rot;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const out: Rect = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
  const { l, r, t, b } = p.local;
  for (const [x, y] of [[l, t], [r, t], [l, b], [r, b]] as const) {
    const rx = (x * c - y * s) * st.scale;
    const ry = (x * s + y * c) * st.scale;
    out.l = Math.min(out.l, rx);
    out.r = Math.max(out.r, rx);
    out.t = Math.min(out.t, ry);
    out.b = Math.max(out.b, ry);
  }
  const ox = p.cx + st.dx * p.frameW;
  const oy = p.cy + st.dy * p.frameW;
  return { l: ox + out.l, r: ox + out.r, t: oy + out.t, b: oy + out.b };
}

/** Union of the label's rectangle over its whole time on screen, sampled four times per 30 fps frame. */
export function envelopeOf(p: LabelPlan, look: OverlayLook): Rect {
  const dur = p.label.end - p.label.start;
  const out: Rect = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
  for (let k = 0; k * STEP_SEC < dur; k++) {
    const st = animAt(p, look, k * STEP_SEC);
    if (st.phase === "hidden") continue;
    const q = planBounds(p, st);
    out.l = Math.min(out.l, q.l);
    out.r = Math.max(out.r, q.r);
    out.t = Math.min(out.t, q.t);
    out.b = Math.max(out.b, q.b);
  }
  return out;
}
