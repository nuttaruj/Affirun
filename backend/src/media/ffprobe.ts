import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export interface MediaInfo {
  duration: number;
  fps: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export const ffprobeBin = (env: NodeJS.ProcessEnv = process.env): string => env.FFPROBE_PATH || "ffprobe";
export const ffmpegBin = (env: NodeJS.ProcessEnv = process.env): string => env.FFMPEG_PATH || "ffmpeg";

export async function probe(path: string, env: NodeJS.ProcessEnv = process.env): Promise<MediaInfo> {
  const { stdout } = await execFileP(
    ffprobeBin(env),
    ["-v", "error", "-show_entries", "stream=codec_type,width,height,r_frame_rate:format=duration", "-of", "json", path],
    { timeout: 30_000 },
  );
  const j = JSON.parse(stdout) as {
    streams?: { codec_type?: string; width?: number; height?: number; r_frame_rate?: string }[];
    format?: { duration?: string };
  };
  const v = j.streams?.find((s) => s.codec_type === "video");
  const [n, d] = (v?.r_frame_rate ?? "").split("/").map(Number);
  const duration = Number(j.format?.duration);
  if (!Number.isFinite(duration)) throw new Error(`ffprobe: no duration for ${path}`);
  // An audio-only file has no video stream: width/height/fps are 0.
  return {
    duration,
    fps: n && d ? n / d : 0,
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    hasAudio: !!j.streams?.some((s) => s.codec_type === "audio"),
  };
}
