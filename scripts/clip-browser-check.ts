// The clip editor's browser checks (card W4a), run by hand, never by the test suite:
//
//   node scripts/clip-browser-check.ts [--browsers chrome,edge,firefox] [--only a,c,d]
//
// (a) the support check and a 300-frame encode and mux, the result checked by ffmpeg (decodes with
//     no error, moov before mdat) and played back through the browser's own decoder;
// (b) the same in Firefox when it is installed (it is driven through WebDriver BiDi);
// (c) quality and size on a text-heavy 1080p clip against the Windows app's own encode (libx264
//     veryfast, CRF 20, yuv420p, faststart, crates/recording/src/export.rs), at 0.5, 1 and 1.5 times
//     the source's bitrate and at the chosen rule, with SSIM and PSNR against the lossless master;
// (d) time and peak memory for a 60-second 1080p30 clip end to end, with trim, cut, speed and scale;
// (x) each browser's decoder on the other browsers' results of (a) and (d), once they exist;
// (m) a 10-minute 720p30 clip near the 50 MB limit made again whole: time, peak memory, size (not in the default set).
//
// Everything is headless (scripts/headless.ts), on 127.0.0.1 at a port of its own, with its files in
// the OS temp folder under dp-w4a-lab (kept between runs, so the clips are made once; delete it to
// start over). It needs ffmpeg and ffprobe on the PATH for the clips and the checks.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launch, watchMemory, type BrowserName } from "./headless.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DIR = join(tmpdir(), "dp-w4a-lab");
const OUT = join(DIR, "out");
mkdirSync(OUT, { recursive: true });

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
};
const BROWSERS = arg("browsers", "chrome,edge,firefox").split(",") as BrowserName[];
const ONLY = new Set(arg("only", "a,c,d").split(","));
const MB50 = 50 * 1024 * 1024;

function ff(args: string[], cwd = DIR): string {
  return execFileSync("ffmpeg", ["-hide_banner", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
}
/** ffmpeg's stderr, where it writes its errors and its filter reports, success or not. */
function stderrOf(args: string[]): string {
  const r = spawnSync("ffmpeg", ["-hide_banner", ...args], { cwd: DIR, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return String(r.stderr ?? "");
}
function ffErr(args: string[]): string {
  return stderrOf(args).trim();
}

/** SSIM (All) and PSNR (average) of `test` against `ref`, frame for frame, from ffmpeg's own report. */
function compare(test: string, ref: string): { ssim: number | null; psnr: number | null } {
  // Paired by frame number: the two files' time bases differ (the master's is 1/1000 s), and pairing by
  // time would match every third frame with its neighbour.
  const pair = "[0:v]settb=1/30,setpts=N[a];[1:v]settb=1/30,setpts=N[b];[a][b]";
  const s = /All:([0-9.]+)/.exec(stderrOf(["-i", test, "-i", ref, "-lavfi", pair + "ssim", "-f", "null", "-"]));
  const p = /average:([0-9.inf]+)/.exec(stderrOf(["-i", test, "-i", ref, "-lavfi", pair + "psnr", "-f", "null", "-"]));
  return { ssim: s ? Number(s[1]) : null, psnr: p ? Number(p[1]) : null };
}

/** The top-level boxes of an MP4, in order. */
function boxes(file: string): string[] {
  const b = readFileSync(file);
  const out: string[] = [];
  let at = 0;
  while (at + 8 <= b.length) {
    let size = b.readUInt32BE(at);
    const type = b.toString("latin1", at + 4, at + 8);
    if (size === 1) size = Number(b.readBigUInt64BE(at + 8));
    if (size < 8) break;
    out.push(type);
    at += size;
  }
  return out;
}

function probe(file: string) {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" })) as { streams: Record<string, unknown>[]; format: Record<string, unknown> };
  const v = j.streams.find((s) => s.codec_type === "video")!;
  return {
    streams: j.streams.map((s) => s.codec_type),
    codec: v.codec_name,
    profile: v.profile,
    level: v.level,
    pix_fmt: v.pix_fmt,
    size: `${v.width}x${v.height}`,
    r_frame_rate: v.r_frame_rate,
    avg_frame_rate: v.avg_frame_rate,
    frames: v.nb_frames,
    duration: j.format.duration,
    bit_rate: j.format.bit_rate,
  };
}

/** The test clips, made once with ffmpeg: synthetic frames full of small text. */
function makeClips(): void {
  if (!existsSync(join(DIR, "consola.ttf"))) copyFileSync("C:/Windows/Fonts/consola.ttf", join(DIR, "consola.ttf"));
  if (!existsSync(join(DIR, "lines.txt"))) {
    const words = ["const", "await", "worker", "frame", "encoder", "timeline", "cooldown", "raid", "healer", "assign", "player", "bitrate", "keyframe", "return", "error", "packet"];
    const lines: string[] = [];
    for (let i = 0; i < 400; i++) {
      let l = `${String(i + 1).padStart(4, " ")}  `;
      for (let j = 0; j < 14; j++) l += words[(i * 7 + j * 3) % words.length] + (j % 3 === 0 ? "(" + ((i * j) % 97) + ") " : " ");
      lines.push(l);
    }
    writeFileSync(join(DIR, "lines.txt"), lines.join("\n"));
    writeFileSync(join(DIR, "side.txt"), Array.from({ length: 60 }, (_, i) => `Menu item ${i + 1}  >  settings`).join("\n"));
  }
  const scene = (w: number, h: number, seconds: number) =>
    `color=c=0xf4f5f8:s=${w}x${h}:r=30:d=${seconds},drawbox=x=0:y=0:w=iw:h=${Math.round(h * 0.06)}:color=0x232a3b:t=fill,drawbox=x=0:y=${Math.round(h * 0.06)}:w=${Math.round(w * 0.17)}:h=ih:color=0xe3e6ee:t=fill,` +
    `drawtext=fontfile=consola.ttf:textfile=side.txt:fontsize=${Math.round(h / 80)}:fontcolor=0x333333:x=10:y=${Math.round(h * 0.07)}:line_spacing=6,` +
    `drawtext=fontfile=consola.ttf:textfile=lines.txt:fontsize=${Math.round(h / 77)}:fontcolor=0x111111:x=${Math.round(w * 0.19)}:y=${Math.round(h * 0.08)}-t*45:line_spacing=3,` +
    `drawbox=x='${Math.round(w * 0.6)}+100*sin(t)':y=${Math.round(h * 0.5)}:w=${Math.round(w * 0.15)}:h=${Math.round(h * 0.08)}:color=0x3d6bf2:t=fill,` +
    `drawtext=fontfile=consola.ttf:text='%{pts\\:hms}':fontsize=${Math.round(h / 40)}:fontcolor=white:x=20:y=${Math.round(h * 0.015)}`;
  const app = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart"];
  const make = (name: string, args: string[]) => {
    if (!existsSync(join(DIR, name))) ff(["-y", "-loglevel", "error", ...args, name]);
  };
  // (a) 300 frames, 720p, as the app writes.
  make("short.mp4", ["-f", "lavfi", "-i", scene(1280, 720, 10), ...app]);
  // (c) the lossless master and the app's encode of it, 1080p, 10 s.
  make("master.mkv", ["-f", "lavfi", "-i", scene(1920, 1080, 10), "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast", "-pix_fmt", "yuv420p"]);
  make("app1080.mp4", ["-i", "master.mkv", ...app]);
  // (d) 60 s, 1080p30, as the app writes.
  make("long60.mp4", ["-f", "lavfi", "-i", scene(1920, 1080, 60), ...app]);
  // (m) ten minutes of 720p30 at about 600 kbit/s: near the 50 MB limit, the longest clip the platform takes.
  if (ONLY.has("m")) make("ten-minutes.mp4", ["-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=600", "-c:v", "libx264", "-preset", "veryfast", "-b:v", "600k", "-maxrate", "700k", "-bufsize", "1400k", "-pix_fmt", "yuv420p", "-movflags", "+faststart"]);
  // A clip with sound, to see it removed.
  make("sound.mp4", ["-f", "lavfi", "-i", scene(640, 360, 4), "-f", "lavfi", "-i", "sine=frequency=440:duration=4", ...app, "-c:a", "aac", "-shortest"]);
}

async function bundles(): Promise<{ page: string; worker: string }> {
  const one = async (entry: string) =>
    (await build({ absWorkingDir: ROOT, entryPoints: [entry], bundle: true, format: "iife", target: "es2022", platform: "browser", minify: true, write: false, logLevel: "silent", legalComments: "none" })).outputFiles[0].text;
  return { page: await one("scripts/clip-lab-page.ts"), worker: await one("src/clip/worker.ts") };
}

async function serve(js: { page: string; worker: string }): Promise<{ origin: string; close: () => void }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, type: string, body: string | Buffer) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    if (req.method === "POST" && url.pathname.startsWith("/out/")) {
      const name = url.pathname.slice(5).replace(/[^a-z0-9.-]/gi, "");
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        writeFileSync(join(OUT, name), Buffer.concat(chunks));
        send(204, "text/plain", "");
      });
      return;
    }
    if (url.pathname === "/") return send(200, "text/html", '<!doctype html><meta charset="utf-8"><title>lab</title><script src="/lab.js"></script>');
    if (url.pathname === "/lab.js") return send(200, "text/javascript", js.page);
    if (url.pathname === "/w.js") return send(200, "text/javascript", js.worker);
    if (url.pathname.startsWith("/clip/") || url.pathname.startsWith("/outfile/")) {
      const base = url.pathname.startsWith("/clip/") ? DIR : OUT;
      const name = url.pathname.split("/").pop()!.replace(/[^a-z0-9.-]/gi, "");
      const f = join(base, name);
      if (!existsSync(f)) return send(404, "text/plain", "no");
      return send(200, "video/mp4", readFileSync(f));
    }
    send(404, "text/plain", "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { origin: `http://127.0.0.1:${port}`, close: () => server.close() };
}

const S = 1_000_000;
const none = (seconds: number) => ({ start: 0, end: seconds * S, cuts: [], speed: 1, scale: 1 });

async function main() {
  makeClips();
  const js = await bundles();
  const srv = await serve(js);
  const report: Record<string, unknown> = { workerBytes: Buffer.byteLength(js.worker), when: new Date().toISOString() };
  try {
    for (const name of BROWSERS) {
      const r: Record<string, unknown> = {};
      report[name] = r;
      let page;
      try {
        page = await launch(name);
      } catch (e) {
        r.error = String(e);
        continue;
      }
      try {
        await page.navigate(srv.origin + "/");
        r.probe = await page.evaluate("window.lab.probe()");
        console.log(name, "probe", JSON.stringify(r.probe));
        const supported = (r.probe as { support: { ok: boolean } }).support.ok;
        if (supported && ONLY.has("a")) {
          const run = await page.evaluate(`window.lab.run("/clip/short.mp4", ${JSON.stringify(none(10))}, ${MB50}, null, "a-${name}")`);
          const file = join(OUT, `a-${name}.mp4`);
          r.a = { run, ffmpegErrors: existsSync(file) ? ffErr(["-v", "error", "-i", file, "-f", "null", "-"]) || "none" : "no file", boxes: existsSync(file) ? boxes(file) : [], ffprobe: existsSync(file) ? probe(file) : null, playback: existsSync(file) ? await page.evaluate(`window.lab.verify("/outfile/a-${name}.mp4")`) : null };
          const s = await page.evaluate(`window.lab.run("/clip/sound.mp4", ${JSON.stringify(none(4))}, ${MB50}, null, "sound-${name}")`);
          r.sound = { run: s, ffprobe: existsSync(join(OUT, `sound-${name}.mp4`)) ? probe(join(OUT, `sound-${name}.mp4`)) : null };
          console.log(name, "a", JSON.stringify(r.a));
        }
        if (ONLY.has("x")) {
          // Cross playback: this browser's decoder on every other browser's results.
          const x: Record<string, unknown> = {};
          for (const other of ["edge", "chrome", "firefox"].filter((o) => o !== name)) {
            for (const kind of ["a", "d"]) {
              const f = `${kind}-${other}.mp4`;
              if (existsSync(join(OUT, f))) x[f] = await page.evaluate(`window.lab.verify("/outfile/${f}")`);
            }
          }
          r.x = x;
          console.log(name, "x", JSON.stringify(x));
        }
        if (supported && ONLY.has("c")) {
          const appBytes = statSync(join(DIR, "app1080.mp4")).size;
          const srcBps = (appBytes * 8) / 10;
          const c: Record<string, unknown> = { app: { bytes: appBytes, ...compare(join(DIR, "app1080.mp4"), join(DIR, "master.mkv")) } };
          for (const [label, mult] of [["x0.5", 0.5], ["x1", 1], ["x1.5", 1.5], ["rule", null]] as const) {
            const run = (await page.evaluate(`window.lab.run("/clip/app1080.mp4", ${JSON.stringify(none(10))}, ${MB50}, ${mult === null ? "null" : Math.round(srcBps * mult)}, "c-${name}-${label}")`)) as { out?: { bytes: number; bitrate: number } };
            const file = join(OUT, `c-${name}-${label}.mp4`);
            c[label] = { bytes: run.out?.bytes, askedBitrate: run.out?.bitrate, ...(existsSync(file) ? compare(file, join(DIR, "master.mkv")) : {}) };
            console.log(name, "c", label, JSON.stringify(c[label]));
          }
          r.c = c;
        }
        if (supported && ONLY.has("m")) {
          const stop = watchMemory(page.profile);
          const run = await page.evaluate(`window.lab.run("/clip/ten-minutes.mp4", ${JSON.stringify(none(600))}, ${MB50}, null, "m-${name}")`);
          const peak = await stop();
          const file = join(OUT, `m-${name}.mp4`);
          r.m = { run, peakPrivateBytes: peak, ffprobe: existsSync(file) ? probe(file) : null, boxes: existsSync(file) ? boxes(file) : [] };
          console.log(name, "m", JSON.stringify(r.m));
        }
        if (supported && ONLY.has("d")) {
          const edits = { start: 2 * S, end: 58 * S, cuts: [{ from: 20 * S, to: 30 * S }], speed: 1.5, scale: 0.75 };
          const stop = watchMemory(page.profile);
          const idle = (await new Promise((res) => setTimeout(res, 1500)), 0);
          void idle;
          const run = await page.evaluate(`window.lab.run("/clip/long60.mp4", ${JSON.stringify(edits)}, ${MB50}, null, "d-${name}")`);
          const peak = await stop();
          const file = join(OUT, `d-${name}.mp4`);
          const plain = await page.evaluate(`window.lab.run("/clip/long60.mp4", ${JSON.stringify(none(60))}, ${MB50}, null, "d1-${name}")`);
          r.d = { edits, run, peakPrivateBytes: peak, ffmpegErrors: existsSync(file) ? ffErr(["-v", "error", "-i", file, "-f", "null", "-"]) || "none" : "no file", ffprobe: existsSync(file) ? probe(file) : null, boxes: existsSync(file) ? boxes(file) : [], plainFull60s: plain };
          console.log(name, "d", JSON.stringify(r.d));
        }
      } catch (e) {
        r.error = String(e);
        console.log(name, "error", String(e));
      } finally {
        await page.close();
      }
    }
  } finally {
    srv.close();
  }
  writeFileSync(join(DIR, "report.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

await main();
