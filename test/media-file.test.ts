// An item's own file for its signed-in owner (src/media-file.ts, card W4a; images from card I1): GET
// /api/v1/media/{id}/file, which the clip editor reads a clip through and the image editor an image.
// On both targets: who may read it (a session of the item's workspace only; a token, no credential,
// another workspace and anything that is not an online item answer as the API answers them, another
// workspace's item exactly as one that never existed),
// the paid gate on a site with billing, Range, the headers, a 38-part item within the call budget, and
// a replace: from its commit the route answers the new file. The cross-workspace rows are also in
// test/isolation.test.ts with every other route's.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { FILE_ANSWER_PARTS, FILE_HEADERS, FILE_LOOKUP_CALLS } from "../src/media-file.ts";
import { PART_BYTES } from "../src/media.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { MAX_SERVED_PARTS } from "../src/limits.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { gif, jpeg, mp4, png, send } from "./bundle.ts";
import { BILLING_ALL, withBilling } from "./fake-stripe.ts";

const JSON_HEADERS = { "content-type": "application/json" };
const NO_ITEM = '{"error":"not_found","detail":"no such item"}';
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const SLOW = { timeout: 300_000 };

async function cookieOf(deps: Deps, userId: string): Promise<Record<string, string>> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), BROWSER, null);
  return { cookie: `${SESSION_COOKIE}=${made!.secret}` };
}

type Spec = { kind: "image" | "clip"; content_type: string; bytes: number; width: number; height: number; duration_ms?: number };
const CLIP: Spec = { kind: "clip", content_type: "video/mp4", bytes: 2 * PART_BYTES + 345_678, width: 1280, height: 720, duration_ms: 9000 };

function fileOf(spec: Spec, fill: number): Uint8Array {
  if (spec.content_type === "image/png") return png(spec.width, spec.height, spec.bytes, fill);
  if (spec.content_type === "image/jpeg") return jpeg(spec.width, spec.height, spec.bytes, fill);
  if (spec.content_type === "image/gif") return gif(spec.width, spec.height, spec.bytes, fill);
  return mp4(spec.bytes, fill);
}

/** Creates (or with `replaces`, replaces), sends and optionally commits an item; its id and file. */
async function share(deps: Deps, token: string, spec: Spec, opts: { fill?: number; commit?: boolean; replaces?: string } = {}): Promise<{ id: string; file: Uint8Array }> {
  const body = opts.replaces === undefined ? spec : (({ kind: _k, ...rest }) => rest)(spec);
  const made = await send(deps, "POST", opts.replaces === undefined ? "/api/v1/media" : `/api/v1/media/${opts.replaces}/replace`, { token, body: JSON.stringify(body), headers: JSON_HEADERS });
  if (made.status !== 201) throw new Error(`create: ${made.status} ${made.text}`);
  const id = made.json.id as string;
  const file = fileOf(spec, opts.fill ?? 0);
  for (let n = 0; n * PART_BYTES < file.length; n++) {
    const r = await send(deps, "PUT", `/api/v1/media/${id}/parts/${n}`, { token, body: file.slice(n * PART_BYTES, (n + 1) * PART_BYTES) as NonNullable<RequestInit["body"]> });
    if (r.status !== 204) throw new Error(`part ${n}: ${r.status} ${r.text}`);
  }
  if (opts.commit !== false) {
    const done = await send(deps, "POST", `/api/v1/media/${id}/commit`, { token });
    if (done.status !== 200) throw new Error(`commit: ${done.status} ${done.text}`);
  }
  return { id, file };
}

const read = (deps: Deps, id: string, headers: Record<string, string>, method = "GET") => send(deps, method, `/api/v1/media/${id}/file`, { headers });

async function setup(config: Parameters<typeof makeDeps>[0] = {}) {
  const ctx = await makeDeps(config);
  await seedAccount(ctx.deps, { admin: true });
  const a = await seedAccount(ctx.deps);
  const b = await seedAccount(ctx.deps);
  return { ...ctx, a, b, sa: await cookieOf(ctx.deps, a.userId), sb: await cookieOf(ctx.deps, b.userId) };
}

describe("a clip's file for its signed-in owner", () => {
  it("answers the whole file to a session of its workspace, with headers that keep it private and inert", async () => {
    const { deps, a, sa } = await setup();
    const clip = await share(deps, a.token, CLIP, { fill: 7 });
    const r = await read(deps, clip.id, sa);
    expect(r.status).toBe(200);
    expect(Buffer.from(r.bytes).equals(Buffer.from(clip.file))).toBe(true);
    const etag = r.headers.get("etag")!;
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    expect(Object.fromEntries(r.headers.entries())).toEqual({ ...FILE_HEADERS, "content-type": "video/mp4", "content-disposition": 'attachment; filename="clip.mp4"', "content-length": String(CLIP.bytes), etag });
    // A GIF clip too, with its own type.
    const g = await share(deps, a.token, { kind: "clip", content_type: "image/gif", bytes: 3000, width: 40, height: 30, duration_ms: 1000 });
    const rg = await read(deps, g.id, sa);
    expect([rg.status, rg.headers.get("content-type"), rg.headers.get("content-disposition"), Buffer.from(rg.bytes).equals(Buffer.from(g.file))]).toEqual([200, "image/gif", 'attachment; filename="clip.gif"', true]);
    // HEAD: the same headers, no body, no part read.
    const h = await read(deps, clip.id, sa, "HEAD");
    expect([h.status, h.headers.get("content-length"), h.bytes.length, h.headers.get("etag")]).toEqual([200, String(CLIP.bytes), 0, etag]);
    // HEAD with a range: the range's headers, no body, no part read.
    const hr = await read(deps, clip.id, { ...sa, range: "bytes=10-19" }, "HEAD");
    expect([hr.status, hr.headers.get("content-range"), hr.headers.get("content-length"), hr.bytes.length, hr.calls <= 6]).toEqual([206, `bytes 10-19/${CLIP.bytes}`, "10", 0, true]);
  });

  it("answers an image (a PNG or a JPEG) to a session of its workspace, whole or by range, with the same headers and its own type (card I1)", async () => {
    const { deps, a, sa } = await setup();
    for (const [content_type, name] of [["image/png", "image.png"], ["image/jpeg", "image.jpg"]] as const) {
      const image = await share(deps, a.token, { kind: "image", content_type, bytes: PART_BYTES + 4321, width: 640, height: 480 }, { fill: 4 });
      const r = await read(deps, image.id, sa);
      expect([r.status, Buffer.from(r.bytes).equals(Buffer.from(image.file))], content_type).toEqual([200, true]);
      const etag = r.headers.get("etag")!;
      expect(Object.fromEntries(r.headers.entries()), content_type).toEqual({ ...FILE_HEADERS, "content-type": content_type, "content-disposition": `attachment; filename="${name}"`, "content-length": String(PART_BYTES + 4321), etag });
      const part = await read(deps, image.id, { ...sa, range: `bytes=${PART_BYTES - 5}-${PART_BYTES + 5}` });
      expect([part.status, part.headers.get("content-type"), part.headers.get("content-range"), Buffer.from(part.bytes).equals(Buffer.from(image.file.slice(PART_BYTES - 5, PART_BYTES + 6)))], content_type).toEqual([206, content_type, `bytes ${PART_BYTES - 5}-${PART_BYTES + 5}/${PART_BYTES + 4321}`, true]);
    }
  });

  it("another workspace's clip or image, an id nobody has, a malformed id, an unfinished item and a replace in progress all answer exactly as no item", async () => {
    const { deps, a, b, sa, sb } = await setup();
    const mine = await share(deps, a.token, CLIP);
    const theirs = await share(deps, b.token, CLIP, { fill: 3 });
    const theirImage = await share(deps, b.token, { kind: "image", content_type: "image/png", bytes: 4000, width: 64, height: 48 });
    const unfinished = await share(deps, a.token, CLIP, { commit: false });
    const unfinishedImage = await share(deps, a.token, { kind: "image", content_type: "image/png", bytes: 4000, width: 64, height: 48 }, { commit: false });
    const replacing = await share(deps, a.token, CLIP, { commit: false, replaces: mine.id, fill: 9 });
    const answers = new Set<string>();
    for (const id of [theirs.id, theirImage.id, `med_${"0".repeat(24)}`, unfinished.id, unfinishedImage.id, replacing.id]) {
      const r = await read(deps, id, sa);
      answers.add(JSON.stringify([r.status, r.text, [...r.headers.entries()].sort()]));
      expect([r.status, r.text], id).toEqual([404, NO_ITEM]);
    }
    expect(answers.size).toBe(1);
    expect((await read(deps, "med_xyz", sa)).text).toBe(NO_ITEM);
    // Their own clip answers them, and mine answers me, each its own bytes.
    expect(Buffer.from((await read(deps, theirs.id, sb)).bytes).equals(Buffer.from(theirs.file))).toBe(true);
    expect(Buffer.from((await read(deps, mine.id, sa)).bytes).equals(Buffer.from(mine.file))).toBe(true);
  });

  it("is a session's route only: a token and no credential are refused before anything is read", async () => {
    const { deps, a } = await setup();
    const clip = await share(deps, a.token, CLIP);
    const byToken = await send(deps, "GET", `/api/v1/media/${clip.id}/file`, { token: a.token });
    const bare = await send(deps, "GET", `/api/v1/media/${clip.id}/file`);
    for (const r of [byToken, bare]) expect([r.status, r.json?.error]).toEqual([401, "unauthorized"]);
  });

  it("honours one range, a suffix and an open end; a range past the end is 416; a list, a malformed header and If-Range get the whole file", async () => {
    const { deps, a, sa } = await setup();
    const clip = await share(deps, a.token, CLIP, { fill: 5 });
    const size = CLIP.bytes;
    const cases: [string, number, number][] = [
      ["bytes=0-99", 0, 99],
      [`bytes=${PART_BYTES - 10}-${PART_BYTES + 10}`, PART_BYTES - 10, PART_BYTES + 10],
      ["bytes=-500", size - 500, size - 1],
      [`bytes=${size - 7}-`, size - 7, size - 1],
      [`bytes=100-${size + 1000}`, 100, size - 1],
    ];
    for (const [range, from, to] of cases) {
      const r = await read(deps, clip.id, { ...sa, range });
      expect([r.status, r.headers.get("content-range"), r.headers.get("content-length")], range).toEqual([206, `bytes ${from}-${to}/${size}`, String(to - from + 1)]);
      expect(Buffer.from(r.bytes).equals(Buffer.from(clip.file.slice(from, to + 1))), range).toBe(true);
    }
    const past = await read(deps, clip.id, { ...sa, range: `bytes=${size}-` });
    expect([past.status, past.headers.get("content-range"), past.bytes.length, past.headers.get("cache-control")]).toEqual([416, `bytes */${size}`, 0, "private, no-store"]);
    // If-Range with the file's own ETag keeps the range; any other validator asks for the whole file.
    const tag = (await read(deps, clip.id, sa, "HEAD")).headers.get("etag")!;
    expect((await read(deps, clip.id, { ...sa, range: "bytes=0-9", "if-range": tag })).status).toBe(206);
    for (const headers of [{ range: "bytes=0-1,5-9" }, { range: "items=0-5" }, { range: "bytes=0-9", "if-range": '"x"' }] as Record<string, string>[]) {
      const r = await read(deps, clip.id, { ...sa, ...headers });
      expect([r.status, r.bytes.length], JSON.stringify(headers)).toEqual([200, size]);
    }
  });

  it(`reads at most ${FILE_ANSWER_PARTS} parts an answer, so a ${MAX_SERVED_PARTS}-part clip is read in two answers within the call budget`, SLOW, async () => {
    expect(FILE_LOOKUP_CALLS + FILE_ANSWER_PARTS).toBe(SUBREQUEST_BUDGET);
    const { deps, a, sa } = await setup({ mediaClipMaxBytes: MAX_SERVED_PARTS * PART_BYTES });
    const big: Spec = { ...CLIP, bytes: MAX_SERVED_PARTS * PART_BYTES };
    const clip = await share(deps, a.token, big, { fill: 11 });
    const cut = FILE_ANSWER_PARTS * PART_BYTES - 1;
    // Without Range: the first FILE_ANSWER_PARTS parts, as a range from the first byte.
    const first = await read(deps, clip.id, sa);
    expect([first.status, first.headers.get("content-range"), first.bytes.length]).toEqual([206, `bytes 0-${cut}/${big.bytes}`, cut + 1]);
    expect(first.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    const rest = await read(deps, clip.id, { ...sa, range: `bytes=${cut + 1}-` });
    expect([rest.status, rest.headers.get("content-range")]).toEqual([206, `bytes ${cut + 1}-${big.bytes - 1}/${big.bytes}`]);
    const joined = Buffer.concat([Buffer.from(first.bytes), Buffer.from(rest.bytes)]);
    expect(joined.equals(Buffer.from(clip.file))).toBe(true);
    // A range asking for all of it is shortened the same way.
    const all = await read(deps, clip.id, { ...sa, range: "bytes=0-" });
    expect(all.headers.get("content-range")).toBe(`bytes 0-${cut}/${big.bytes}`);
  });

  it("from a replace's commit on, answers the new file", async () => {
    const { deps, a, sa } = await setup();
    const clip = await share(deps, a.token, CLIP, { fill: 1 });
    const next: Spec = { ...CLIP, bytes: PART_BYTES + 1234, width: 640, height: 360 };
    const replace = await share(deps, a.token, next, { replaces: clip.id, fill: 2, commit: false });
    expect(Buffer.from((await read(deps, clip.id, sa)).bytes).equals(Buffer.from(clip.file))).toBe(true);
    const before = (await read(deps, clip.id, sa, "HEAD")).headers.get("etag")!;
    expect((await send(deps, "POST", `/api/v1/media/${replace.id}/commit`, { token: a.token })).status).toBe(200);
    // A reader that asks for the rest of the old file with its ETag gets the whole new one, with another ETag.
    const rest = await read(deps, clip.id, { ...sa, range: "bytes=100-", "if-range": before });
    expect([rest.status, rest.bytes.length, rest.headers.get("etag") === before]).toEqual([200, next.bytes, false]);
    const r = await read(deps, clip.id, sa);
    expect([r.status, r.bytes.length]).toEqual([200, next.bytes]);
    expect(Buffer.from(r.bytes).equals(Buffer.from(replace.file))).toBe(true);
    // The replace's own id is no item any more.
    expect((await read(deps, replace.id, sa)).text).toBe(NO_ITEM);
  });

  it("on a site with billing, a workspace without a paid plan gets editor_not_in_plan for its own clip, and no item for any other id; an exempt one reads it", async () => {
    const { deps, a, sa } = await setup();
    const clip = await share(deps, a.token, CLIP);
    withBilling(deps, BILLING_ALL);
    await deps.db.run("UPDATE workspace SET billing_trial = 1 WHERE id = ?", [a.workspaceId]);
    const r = await read(deps, clip.id, sa);
    expect([r.status, r.json?.error]).toEqual([402, "editor_not_in_plan"]);
    for (const id of [`med_${"0".repeat(24)}`, "nonsense"]) expect((await read(deps, id, sa)).text, id).toBe(NO_ITEM);
    // A workspace whose content the billing sweep removed (read-only, migration 0047) is refused the same way, as the tour editor refuses it.
    await deps.db.run("UPDATE workspace SET content_removed_at = ? WHERE id = ?", [Date.now(), a.workspaceId]);
    expect((await read(deps, clip.id, sa)).json?.error).toBe("editor_not_in_plan");
    await deps.db.run("UPDATE workspace SET billing_trial = 0, content_removed_at = NULL WHERE id = ?", [a.workspaceId]);
    expect((await read(deps, clip.id, sa)).status).toBe(200);
  });
});
