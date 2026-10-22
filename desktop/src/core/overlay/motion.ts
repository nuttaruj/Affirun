/** Pure animation maths for the overlay labels: easing, seeded randomness and the pose of a label at a local time. No canvas here. */

export type Entrance = "pop" | "slide" | "fadeUp" | "bounce" | "flicker" | "fade";
export type ExitKind = "fade" | "scale";
export type Idle = "float" | "wiggle" | "none";
export type Phase = "hidden" | "entering" | "idle" | "exiting";

export const ENTER_SEC = 0.25;
export const EXIT_SEC = 0.15;
/** The title's extra zoom-in settles within this time. */
export const PUNCH_SEC = 0.18;
/** The arrow starts drawing this long after the label appears and takes ARROW_SEC to finish. */
export const ARROW_DELAY_SEC = 0.2;
export const ARROW_SEC = 0.35;
/** Idle float amplitude as a fraction of the frame width (about 2.5 px at 720 wide). */
export const FLOAT_AMP = 0.0035;
export const WIGGLE_DEG = 1.5;
export const IDLE_PERIOD_SEC = 1.6;
export const TILT_DEG = 3;
export const TITLE_TILT_DEG = 1.5;
/** easeOutBack overshoot constant that peaks near 1.15. */
const BACK = 2.2;

export const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
export const easeOutCubic = (x: number): number => 1 - (1 - clamp01(x)) ** 3;
export const easeInCubic = (x: number): number => clamp01(x) ** 3;
export function easeOutBack(x: number): number {
  const t = clamp01(x) - 1;
  return 1 + (BACK + 1) * t ** 3 + BACK * t ** 2;
}
export function easeOutBounce(x: number): number {
  const t = clamp01(x);
  const n = 7.5625;
  const d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) return n * (t - 1.5 / d) * (t - 1.5 / d) + 0.75;
  if (t < 2.5 / d) return n * (t - 2.25 / d) * (t - 2.25 / d) + 0.9375;
  return n * (t - 2.625 / d) * (t - 2.625 / d) + 0.984375;
}

/** 32-bit FNV-1a. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One seed per clip, from its own text, so the same clip always gets the same tilts and curves. */
export const clipSeed = (title: string, callouts: readonly string[]): number => hashString([title, ...callouts].join("\u0001"));

/** The random stream of one label of the clip; draw from it in a fixed order. */
export const labelRng = (seed: number, index: number): (() => number) => mulberry32((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);

/** Tilt in radians, within +-maxDeg. */
export const tiltOf = (rng: () => number, maxDeg: number): number => ((rng() * 2 - 1) * maxDeg * Math.PI) / 180;

export interface AnimInput {
  /** Seconds since the label started. */
  local: number;
  /** The label's full time on screen. */
  duration: number;
  enter: Entrance;
  exit: ExitKind;
  idle: Idle;
  side: "center" | "left" | "right";
  isTitle: boolean;
  /** Extra title zoom at the start (0.2 = starts 20% big). */
  punch: number;
  /** Seconds, shifts the idle wave so labels do not move in step. */
  idlePhase: number;
}

export interface AnimState {
  phase: Phase;
  alpha: number;
  scale: number;
  /** Offsets as a fraction of the frame width. */
  dx: number;
  dy: number;
  /** Radians, added to the label's tilt. */
  rot: number;
  /** 0..1 stroke progress of the arrow. */
  arrow: number;
}

export const HIDDEN: AnimState = { phase: "hidden", alpha: 0, scale: 0, dx: 0, dy: 0, rot: 0, arrow: 0 };

/** A pure function of local time and the label's data. */
export function animState(i: AnimInput): AnimState {
  const { local, duration } = i;
  if (!(local >= 0 && local < duration)) return HIDDEN;
  const p = clamp01(local / ENTER_SEC);
  let alpha = 1;
  let scale = 1;
  let dx = 0;
  let dy = 0;
  switch (i.enter) {
    case "pop":
      scale = easeOutBack(p);
      alpha = clamp01(p * 4);
      break;
    case "slide": {
      const left = 1 - easeOutCubic(p);
      if (i.side === "center") dy = -left * 0.05;
      else dx = (i.side === "right" ? 1 : -1) * left * 0.05;
      alpha = clamp01(p * 3);
      break;
    }
    case "fadeUp":
      alpha = easeOutCubic(p);
      dy = (1 - easeOutCubic(p)) * 0.04;
      break;
    case "bounce":
      dy = -(1 - easeOutBounce(p)) * 0.06;
      alpha = clamp01(p * 5);
      break;
    case "flicker":
      alpha = p >= 1 ? 1 : Math.floor(p * 8) % 2 === 0 ? 0.35 + 0.65 * p : 0.12;
      break;
    case "fade":
      alpha = easeOutCubic(p);
      break;
  }
  if (i.isTitle && i.punch > 0) scale *= 1 + i.punch * (1 - easeOutCubic(local / PUNCH_SEC));

  const exitStart = duration - EXIT_SEC;
  const exiting = local >= exitStart;
  if (exiting) {
    const q = clamp01((local - exitStart) / EXIT_SEC);
    if (i.exit === "fade") alpha *= 1 - q;
    else {
      scale *= 1 - 0.4 * easeInCubic(q);
      alpha *= 1 - q * q;
    }
  }

  const amp = p;
  const wave = (2 * Math.PI * (local + i.idlePhase)) / IDLE_PERIOD_SEC;
  let rot = 0;
  if (i.idle === "float") dy += Math.sin(wave) * FLOAT_AMP * amp;
  else if (i.idle === "wiggle") rot = Math.sin(wave * 1.3) * ((WIGGLE_DEG * Math.PI) / 180) * amp;

  return {
    phase: exiting ? "exiting" : local < ENTER_SEC ? "entering" : "idle",
    alpha: clamp01(alpha),
    scale,
    dx,
    dy,
    rot,
    arrow: easeOutCubic((local - ARROW_DELAY_SEC) / ARROW_SEC),
  };
}
