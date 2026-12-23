/**
 * A still frame of a video, for pictures of a page. A background video that hasn't shown a frame
 * by the time the picture is taken (slow to load, or a kind this browser can't play, such as
 * H.264 in an open-source Chromium) would leave an empty dark area where the video belongs. The
 * file is fetched here (public addresses only, each redirect checked) and ffmpeg takes one frame.
 *
 * Returns null whenever a frame can't be had (no ffmpeg, too big, not a video): the picture is
 * then taken as it is.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicSite } from "./site-address.mjs";

const MAX_BYTES = 80 * 1024 * 1024;

async function download(address, deadline) {
  if (address.startsWith("data:")) {
    const m = address.match(/^data:[^,]*?(;base64)?,(.*)$/s);
    if (!m) return null;
    return m[1] ? Buffer.from(m[2], "base64") : Buffer.from(decodeURIComponent(m[2]));
  }
  let at = address;
  for (let hop = 0; hop < 5; hop++) {
    const u = new URL(at);
    if (!(await publicSite(u.origin))) return null;
    const res = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1000, deadline - Date.now())) });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      at = new URL(res.headers.get("location"), u).href;
      continue;
    }
    if (!res.ok || !res.body) return null;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) return null;
    const parts = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_BYTES) return null;
      parts.push(chunk);
    }
    return Buffer.concat(parts);
  }
  return null;
}

function ffmpeg(args, ms) {
  return new Promise((done) => {
    let child;
    try {
      child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return done(null);
    }
    const out = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.stdout.on("data", (d) => out.push(d));
    child.on("error", () => (clearTimeout(timer), done(null)));
    child.on("close", (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      done(code === 0 && buf.length > 500 ? buf : null);
    });
  });
}

/** One frame of the video at `address`, a little way in, as a JPEG no wider than `width`. */
export async function videoFrame(address, { width = 1280, timeoutMs = 20_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let dir = null;
  try {
    const bytes = await download(address, deadline);
    if (!bytes) return null;
    dir = await mkdtemp(join(tmpdir(), "frame-"));
    const file = join(dir, "video");
    await writeFile(file, bytes);
    const shot = (seek) =>
      ffmpeg(
        ["-v", "error", "-protocol_whitelist", "file", ...seek, "-i", file, "-frames:v", "1",
          "-vf", `scale='min(${width},iw)':-2`, "-q:v", "4", "-f", "image2", "-c:v", "mjpeg", "pipe:1"],
        Math.max(2000, deadline - Date.now()),
      );
    // A second in skips an opening fade from black; a clip shorter than that gives its first frame.
    return (await shot(["-ss", "1"])) ?? (await shot([]));
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
