import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { buildAss, DEFAULT_FONT_FAMILY, DEFAULT_FONT_FILE, type Caption } from "./ass.js";
import { ffmpegBin, probe } from "./ffprobe.js";

const execFileP = promisify(execFile);

/** Voice may exceed the video by this much (float noise) before it counts as too long. */
const TOLERANCE_S = 0.05;

export class TimingError extends Error {
  constructor(
    readonly voiceDuration: number,
    readonly videoDuration: number,
  ) {
    super(`voice (${voiceDuration.toFixed(2)}s) is longer than video (${videoDuration.toFixed(2)}s)`);
    this.name = "TimingError";
  }
}

export interface ComposeOptions {
  clips: string[];
  voice: string;
  /** Omit or empty for no burned-in captions (works on an ffmpeg without libass). */
  captions?: Caption[];
  out: string;
  env?: NodeJS.ProcessEnv;
  /** Kills ffmpeg after this long; default 5 minutes. */
  timeoutMs?: number;
}

export async function compose(opts: ComposeOptions): Promise<void> {
  const env = opts.env ?? process.env;
  if (opts.clips.length === 0) throw new Error("compose: no clips");
  const clips = opts.clips.map((c) => resolve(c));
  const voice = resolve(opts.voice);
  const out = resolve(opts.out);

  const [voiceInfo, ...clipInfos] = await Promise.all([voice, ...clips].map((f) => probe(f, env)));
  clipInfos.forEach((c, i) => {
    if (!c.width) throw new Error(`compose: ${clips[i]} has no video stream`);
  });
  const videoDuration = clipInfos.reduce((s, c) => s + c.duration, 0);
  if (voiceInfo!.duration > videoDuration + TOLERANCE_S) throw new TimingError(voiceInfo!.duration, videoDuration);

  const work = await mkdtemp(join(tmpdir(), "affirun-compose-"));
  try {
    const n = clips.length;
    const chains = clips.map(
      (_, i) =>
        `[${i}:v]scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=30,format=yuv420p[v${i}]`,
    );
    const concat = `${clips.map((_, i) => `[v${i}]`).join("")}concat=n=${n}:v=1:a=0`;
    let graph: string;
    if (opts.captions?.length) {
      const fontFile = env.CAPTION_FONT_FILE || DEFAULT_FONT_FILE;
      await mkdir(join(work, "fonts"));
      await copyFile(fontFile, join(work, "fonts", basename(fontFile)));
      await writeFile(join(work, "captions.ass"), buildAss(opts.captions, env.CAPTION_FONT_FAMILY || DEFAULT_FONT_FAMILY));
      graph = [...chains, `${concat}[cat]`, `[cat]subtitles=captions.ass:fontsdir=fonts[v]`].join(";");
    } else {
      graph = [...chains, `${concat}[v]`].join(";");
    }

    const args = [
      "-hide_banner", "-loglevel", "error", "-y",
      ...clips.flatMap((c) => ["-i", c]),
      "-i", voice,
      "-filter_complex", graph,
      "-map", "[v]", "-map", `${n}:a:0`,
      "-t", voiceInfo!.duration.toFixed(3),
      "-r", "30",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-movflags", "+faststart",
      out,
    ];
    // cwd is the per-run dir so the subtitles/fontsdir filter args stay relative and need no escaping.
    await execFileP(ffmpegBin(env), args, { cwd: work, timeout: opts.timeoutMs ?? 300_000 });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
