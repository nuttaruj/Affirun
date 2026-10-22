/** One frozen "now" for every test; other dates are written as offsets from it. */
export const NOW = new Date("2026-10-21T00:00:00Z");
export const DAY = 24 * 60 * 60 * 1000;
export const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
