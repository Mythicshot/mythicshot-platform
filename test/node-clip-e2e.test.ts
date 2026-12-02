// The clip editor end to end in a real headless browser (card W4a), never in the normal suite: it
// runs only with CLIP_E2E set to edge, chrome or firefox, and needs that browser installed and ffmpeg
// on the PATH (scripts/headless.ts, scripts/clip-browser-check.ts make the test clip):
//
//   CLIP_E2E=edge npx vitest run -c vitest.node.config.ts test/node-clip-e2e.test.ts
//
// A scratch Node site on http://localhost:<free port> (this target's own app, database and files in
// the OS temp folder), one account with a session, a 10 s 720p clip uploaded as the app does; then the
// page at /gifs/<id>/edit: trim the start and end, cut out a part, 1.5x, 50%, Replace this clip. Then
// the item is checked: its last_replace is the replace the page made, its file through the signed-in
// route and the public file route is the new one (ffprobe: H.264, 640x360, 30 fps, no sound, moov
// before mdat, the frame count of the edit), and no address answers the old file. With chrome or
// edge it also measures the layout at 1440, 1280, 1024, 800 and 400 px and keeps a screenshot of each.
// Everything it writes is under the OS temp folder, dp-w4a-lab/e2e.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import { PART_BYTES } from "../src/media.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { launch, type BrowserName } from "../scripts/headless.ts";
import { send } from "./bundle.ts";

const BROWSER = process.env.CLIP_E2E as BrowserName | undefined;
// The system temp folder as it was before the run folder took its place (test/run-folder.ts), so the files outlive the run.
const LAB = join(process.env.DP_TEST_REAL_TMPDIR ?? tmpdir(), "dp-w4a-lab");
const OUT = join(LAB, "e2e");
const S = 1_000_000;

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The source clip: 10 s of 1280x720 at 30 fps, as the Windows app writes one (libx264, yuv420p, faststart). */
function sourceClip(): Uint8Array {
  mkdirSync(OUT, { recursive: true });
  const f = join(OUT, "source.mp4");
  if (!existsSync(f)) execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=30:d=10", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", f]);
  return new Uint8Array(readFileSync(f));
}

function probe(file: string) {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-count_frames", "-of", "json", file], { encoding: "utf8" })) as { streams: Record<string, unknown>[]; format: Record<string, unknown> };
  const v = j.streams.find((s) => s.codec_type === "video")!;
  const b = readFileSync(file);
  const boxes: string[] = [];
  for (let at = 0; at + 8 <= b.length; ) {
    const size = b.readUInt32BE(at);
    boxes.push(b.toString("latin1", at + 4, at + 8));
    if (size < 8) break;
    at += size;
  }
  return { streams: j.streams.map((s) => s.codec_type), codec: v.codec_name, profile: v.profile, pix_fmt: v.pix_fmt, width: v.width, height: v.height, rate: v.r_frame_rate, frames: Number(v.nb_read_frames), duration: Number(j.format.duration), boxes };
}

describe.skipIf(BROWSER === undefined)(`the clip editor in headless ${BROWSER ?? "(none)"}`, () => {
  it("trim, cut, speed and scale, then Replace: the item holds the new file, confirmed, and no address answers the old one", async () => {
    const report: Record<string, unknown> = { browser: BROWSER };
    const { deps } = await makeDeps();
    const server = serve({ fetch: (req) => app.fetch(req), hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as AddressInfo).port;
    const site = `http://localhost:${port}`;
    // The tight policy of a site whose address is known, as production has it.
    deps.config = { ...deps.config, siteHost: `localhost:${port}` };
    const app = createApp(deps);
    const page = await launch(BROWSER!);
    try {
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edge", null);
      const cookie = `${SESSION_COOKIE}=${made!.secret}`;
      // The source, uploaded through the API as the app sends a clip.
      const file = sourceClip();
      const created = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "clip", content_type: "video/mp4", bytes: file.length, width: 1280, height: 720, duration_ms: 10_000, title: "Timeline pop out, short" }), headers: { "content-type": "application/json" } });
      const id = created.json.id as string;
      for (let n = 0; n * PART_BYTES < file.length; n++) expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/${n}`, { token: a.token, body: file.slice(n * PART_BYTES, (n + 1) * PART_BYTES) as NonNullable<RequestInit["body"]> })).status).toBe(204);
      const committed = await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token });
      const link = committed.json.link_id as string;
      const oldPublic = await send(deps, "GET", `/r/${link}.mp4`);
      expect(sha(oldPublic.bytes)).toBe(sha(file));

      await page.setCookie(SESSION_COOKIE, made!.secret, site);
      const t0 = Date.now();
      await page.navigate(`${site}/gifs/${id}/edit`);
      const ready = async () => page.evaluate<boolean>(`!document.getElementById("ce").hidden && !document.getElementById("ce-replace").disabled`);
      for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
      report.openMs = Date.now() - t0;
      report.opened = await page.evaluate(`({ name: document.getElementById("ce-name").textContent, about: document.getElementById("ce-about").textContent, after: document.getElementById("ce-after").textContent, frame: document.getElementById("ce-frame").textContent, problem: document.getElementById("ce-problem").hidden ? null : document.getElementById("ce-problem").textContent, message: document.getElementById("ce-message").textContent })`);
      expect(await ready()).toBe(true);

      // The edits, through the page's own buttons and lists.
      const at = (s: number) => page.evaluate(`new Promise((r) => { const v = document.getElementById("ce-video"); v.addEventListener("seeked", () => r(true), { once: true }); v.currentTime = ${s}; })`);
      const click = (idName: string) => page.evaluate(`(document.getElementById(${JSON.stringify(idName)}).click(), true)`);
      const choose = (idName: string, value: string) => page.evaluate(`(() => { const s = document.getElementById(${JSON.stringify(idName)}); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event("change")); return true; })()`);
      await at(2);
      await click("ce-start");
      await at(8.5);
      await click("ce-end");
      await at(4);
      await click("ce-cut");
      await at(5);
      await click("ce-cut");
      await choose("ce-speed", "1.5");
      await choose("ce-scale", "0.5");
      report.edited = await page.evaluate(`({ state: document.getElementById("ce-state").textContent, after: document.getElementById("ce-after").textContent, undo: !document.getElementById("ce-undo").disabled })`);
      // Undo and Redo once, to see them work, then Replace.
      await click("ce-undo");
      report.afterUndo = await page.evaluate(`document.getElementById("ce-after").textContent`);
      await click("ce-redo");
      // Cancel mid-run, pressed twice and Escape after it: the run ends once, nothing is created, and the page can run again.
      await page.evaluate(`(document.getElementById("ce-replace").click(), document.getElementById("ce-cancel").click(), document.getElementById("ce-cancel").click(), document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), true)`);
      for (let i = 0; i < 200 && !(await page.evaluate<boolean>(`document.getElementById("ce-dialog").hidden && !document.getElementById("ce-replace").disabled`)); i++) await wait(100);
      report.cancel = await page.evaluate(`({ message: document.getElementById("ce-message").textContent, replaceOn: !document.getElementById("ce-replace").disabled, after: document.getElementById("ce-after").textContent })`);
      expect(report.cancel).toMatchObject({ message: "Cancelled. Nothing was changed.", replaceOn: true });
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);
      const t1 = Date.now();
      await click("ce-replace");
      const hints = new Set<string>();
      let message = "";
      for (let i = 0; i < 1200; i++) {
        const s = await page.evaluate<{ hint: string; open: boolean; message: string }>(`({ hint: document.getElementById("ce-dialog-hint").textContent, open: !document.getElementById("ce-dialog").hidden, message: document.getElementById("ce-message").textContent })`);
        if (s.open && s.hint) hints.add(s.hint.replace(/\d+/g, "#"));
        if (!s.open && s.message !== "") {
          message = s.message;
          break;
        }
        await wait(100);
      }
      report.replaceMs = Date.now() - t1;
      report.hints = [...hints];
      report.message = message;
      expect(message).toBe("The clip is replaced.");

      // The item: its last replace is the one the page made, and every address answers the new file.
      const item = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json;
      report.item = { width: item.width, height: item.height, duration_ms: item.duration_ms, bytes: item.bytes, last_replace: item.last_replace, has_preview: item.has_preview, title: item.title, link_id: item.link_id };
      expect(item.last_replace).toMatch(/^med_[0-9a-f]{24}$/);
      expect([item.width, item.height, item.link_id, item.title]).toEqual([640, 360, link, "Timeline pop out, short"]);
      const viaFile = await send(deps, "GET", `/api/v1/media/${id}/file`, { headers: { cookie } });
      const viaPublic = await send(deps, "GET", `/r/${link}.mp4`);
      expect([viaFile.status, viaPublic.status]).toEqual([200, 200]);
      expect(sha(viaFile.bytes)).toBe(sha(viaPublic.bytes));
      expect(sha(viaFile.bytes)).not.toBe(sha(file));
      expect(viaFile.bytes.length).toBe(item.bytes);
      const out = join(OUT, `replaced-${BROWSER}.mp4`);
      writeFileSync(out, viaFile.bytes);
      const p = probe(out);
      report.result = p;
      // Kept: 2 s to 8.5 s less 4 s to 5 s, 5.5 s at 1.5x is 3.667 s, 110 frames at 30 fps.
      expect([p.streams, p.codec, p.pix_fmt, p.width, p.height, p.rate, p.frames, p.boxes.slice(0, 3)]).toEqual([["video"], "h264", "yuv420p", 640, 360, "30/1", 110, ["ftyp", "moov", "mdat"]]);
      expect(Math.abs(item.duration_ms - 3667)).toBeLessThanOrEqual(1);
      report.ffmpegErrors = execFileSync("ffmpeg", ["-v", "error", "-i", out, "-f", "null", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) || "none";
      // The replace's own id is no item, and the old bytes are served by no address any more.
      expect((await send(deps, "GET", `/api/v1/media/${item.last_replace}`, { token: a.token })).status).toBe(404);
      for (const r of [viaFile, viaPublic, await send(deps, "GET", `/r/${link}/download`)]) expect(sha(r.bytes)).not.toBe(sha(file));
      // No replace or unfinished upload of this run is left.
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);

      // The layout at five widths (Chrome and Edge, which can set the page's size).
      if (page.setViewport !== undefined && page.screenshot !== undefined) {
        const layout: Record<string, unknown> = {};
        for (const width of [1440, 1280, 1024, 800, 400]) {
          await page.setViewport(width, 900);
          await wait(300);
          layout[width] = await page.evaluate(`(() => {
            const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)]; };
            const top = document.querySelector(".ed-top");
            const buttons = [...top.querySelectorAll("button")].map((b) => Math.round(b.getBoundingClientRect().top));
            return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, top: r("ce").toString(), canvas: r("ce-canvas"), video: r("ce-video"), props: r("ce-props"), timeline: r("ce-tl"), topBarRows: new Set(buttons).size, timelineRowHeight: Math.round(document.querySelector(".tl-row").getBoundingClientRect().height) };
          })()`);
          writeFileSync(join(OUT, `layout-${width}.png`), await page.screenshot());
        }
        report.layout = layout;
        for (const [w, l] of Object.entries(layout)) expect((l as { scrollWidth: number; clientWidth: number }).scrollWidth, `no sideways scroll at ${w}`).toBeLessThanOrEqual((l as { clientWidth: number }).clientWidth);
      }
    } finally {
      writeFileSync(join(OUT, `report-${BROWSER}.json`), JSON.stringify(report, null, 2));
      await page.close();
      server.close();
    }
  }, 300_000);
});

void S;
