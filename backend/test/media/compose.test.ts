import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildAss, escapeAss } from "../../src/media/ass.js";
import { compose, TimingError } from "../../src/media/compose.js";
import { ffmpegBin, probe } from "../../src/media/ffprobe.js";

const execFileP = promisify(execFile);
const ff = (args: string[]) => execFileP(ffmpegBin(), ["-hide_banner", "-loglevel", "error", "-y", ...args]);

const filters = (await execFileP(ffmpegBin(), ["-hide_banner", "-filters"])).stdout;
const hasSubtitles = /^\s*\S+\s+subtitles\s/m.test(filters);
if (!hasSubtitles) {
  console.warn(
    "\n!!! WARNING: ffmpeg has no 'subtitles' filter (libass) - CAPTION TESTS SKIPPED. Install: " +
      "brew tap homebrew-ffmpeg/ffmpeg && brew uninstall ffmpeg && brew install homebrew-ffmpeg/ffmpeg/ffmpeg\n",
  );
}

const outDir = new URL("../.out/", import.meta.url).pathname;
let dir: string;
const clips: string[] = [];
let voice5: string;
let voice7: string;

async function makeClip(name: string, size: string): Promise<string> {
  const p = join(dir, name);
  await ff([
    "-f", "lavfi", "-i", `testsrc=size=${size}:rate=25:duration=2`,
    "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", p,
  ]);
  return p;
}

async function makeVoice(name: string, secs: number): Promise<string> {
  const p = join(dir, name);
  await ff(["-f", "lavfi", "-i", `sine=frequency=220:duration=${secs}`, "-c:a", "aac", p]);
  return p;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "compose-test-"));
  await mkdir(outDir, { recursive: true });
  clips.push(await makeClip("a.mp4", "640x360"), await makeClip("b.mp4", "480x480"), await makeClip("c.mp4", "360x640"));
  voice5 = await makeVoice("v5.m4a", 5);
  voice7 = await makeVoice("v7.m4a", 7);
}, 60_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ass", () => {
  it("escapes braces, backslashes and newlines", () => {
    const t = escapeAss("a {b} \\ c\nd");
    expect(t).not.toContain("\n");
    expect(t).toContain("\\N");
    expect(t).toContain("\\{");
    expect(t.replace(/\\N|\\\{/g, "")).not.toContain("\\");
  });

  it("builds a 720x1280 script", () => {
    const ass = buildAss([{ start: 0, end: 1.5, text: "สวัสดี" }]);
    expect(ass).toContain("PlayResX: 720");
    expect(ass).toContain("PlayResY: 1280");
    expect(ass).toContain("Dialogue: 0,0:00:00.00,0:00:01.50,Default,,0,0,0,,สวัสดี");
  });
});

describe("compose (no captions)", () => {
  it("makes 720x1280 30fps with only the voice audio, trimmed to voice length", async () => {
    const out = join(dir, "out.mp4");
    await compose({ clips, voice: voice5, out });
    const info = await probe(out);
    expect([info.width, info.height]).toEqual([720, 1280]);
    expect(info.fps).toBeCloseTo(30, 1);
    expect(info.hasAudio).toBe(true);
    expect(info.duration).toBeGreaterThan(4.9);
    expect(info.duration).toBeLessThan(5.1);
  }, 60_000);

  it("rejects voice longer than video before rendering", async () => {
    const out = join(dir, "never.mp4");
    await expect(compose({ clips: clips.slice(0, 3).map((c) => c), voice: voice7, out })).rejects.toBeInstanceOf(TimingError);
    await expect(stat(out)).rejects.toThrow();
  });
});

describe.skipIf(!hasSubtitles)("compose (captions, needs libass)", () => {
  it("burns Thai captions with tricky characters and writes a frame", async () => {
    const out = join(dir, "cap.mp4");
    await compose({
      clips,
      voice: voice5,
      captions: [
        { start: 0, end: 2.5, text: "ทดสอบ {สระ} \\ น้ำ ปั่น" },
        { start: 2.5, end: 5, text: "สวัสดีครับ\nสินค้าดีมาก" },
      ],
      out,
    });
    const info = await probe(out);
    expect([info.width, info.height]).toEqual([720, 1280]);
    await ff(["-ss", "1", "-i", out, "-frames:v", "1", join(outDir, "caption-frame.png")]);
    expect((await stat(join(outDir, "caption-frame.png"))).size).toBeGreaterThan(1000);
  }, 60_000);
});
