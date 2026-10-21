const hex = (c: string): [number, number, number] => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];

/** Blend two #rrggbb colours; t = 0 gives a, t = 1 gives b. */
export function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hex(a);
  const [br, bg, bb] = hex(b);
  const m = (x: number, y: number) => Math.round(x + (y - x) * Math.max(0, Math.min(1, t)));
  return `rgb(${m(ar, br)},${m(ag, bg)},${m(ab, bb)})`;
}

export function rgba(c: string, a: number): string {
  const [r, g, b] = hex(c);
  return `rgba(${r},${g},${b},${a})`;
}

const STEPS = 24;
const mixes = new Map<string, string>();

/** mixHex at one of 25 fixed steps, remembered, so a pulsing colour costs no string work per frame. */
export function mixStep(a: string, b: string, t: number): string {
  const q = Math.round(Math.max(0, Math.min(1, t)) * STEPS);
  const key = `${a}${b}${q}`;
  let v = mixes.get(key);
  if (v === undefined) {
    v = mixHex(a, b, q / STEPS);
    mixes.set(key, v);
  }
  return v;
}
