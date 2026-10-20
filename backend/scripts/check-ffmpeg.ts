import { execFile } from "node:child_process";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { ffmpegBin } from "../src/media/ffprobe.js";

const execFileP = promisify(execFile);

export const INSTALL_HINT =
  "brew tap homebrew-ffmpeg/ffmpeg && brew uninstall ffmpeg && brew install homebrew-ffmpeg/ffmpeg/ffmpeg";

export async function hasSubtitlesFilter(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const { stdout } = await execFileP(ffmpegBin(env), ["-hide_banner", "-filters"], { timeout: 30_000 });
  return /^\s*\S+\s+subtitles\s/m.test(stdout);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  hasSubtitlesFilter().then(
    (ok) => {
      if (ok) {
        console.log("ffmpeg OK: subtitles filter (libass) available");
        return;
      }
      console.error(`ffmpeg has no 'subtitles' filter (libass missing). Install:\n${INSTALL_HINT}`);
      process.exit(1);
    },
    (e) => {
      console.error(`cannot run ffmpeg: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
