// Replacing the file of a shared item (Plan 7d, card P7): POST /api/v1/media/:id/replace starts an
// upload of a new file for an online image or clip of the caller's own workspace, its parts and
// preview go exactly as an item's (classic or straight to storage), and its commit swaps the item's
// files in one batch. The item keeps its id, link, title, who may view it and its place in the list;
// the old file and preview are served at no address from that moment and are removed from storage.
// The cross-workspace cases are in test/isolation.test.ts with every other route's.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, makeDirectDeps, seedAccount, seedWorkspace } from "#harness";
import { hashToken, newId, newLinkId } from "../src/auth.ts";
import { LATE_LANDING_MS, sweepDirect } from "../src/direct-record.ts";
import { MAX_OPEN_REPLACES, MEDIA_MAX_AGE_MS, PART_BYTES, SWAP_GRACE_MS, onlineItemFiles, removeClosing } from "../src/media.ts";
import { scheduledParts } from "../src/scheduled.ts";
import { LIMITS_MEDIA, workspaceKey } from "../src/rate.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { MEDIA_VIEWER_COOKIE } from "../src/viewers.ts";
import { gif, jpeg, mp4, png, send, sha256Hex, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, withBilling } from "./fake-stripe.ts";

const SLOW = { timeout: 300_000 };
const JSON_HEADERS = { "content-type": "application/json" };
const NO_ITEM = { error: "not_found", detail: "no such item" };
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";

type Spec = { kind: "image" | "clip"; content_type: string; bytes: number; width: number; height: number; duration_ms?: number };

const IMAGE: Spec = { kind: "image", content_type: "image/png", bytes: 5000, width: 640, height: 480 };
const NEW_IMAGE: Spec = { kind: "image", content_type: "image/jpeg", bytes: 6000, width: 800, height: 600 };
const GIF: Spec = { kind: "clip", content_type: "image/gif", bytes: 3000, width: 400, height: 250, duration_ms: 2000 };
/** Three parts: two of PART_BYTES and the rest. */
const MP4: Spec = { kind: "clip", content_type: "video/mp4", bytes: 2 * PART_BYTES + 500_000, width: 1280, height: 720, duration_ms: 12_000 };

function fileOf(spec: Spec, fill = 0): Uint8Array {
  switch (spec.content_type) {
    case "image/png":
      return png(spec.width, spec.height, spec.bytes, fill);
    case "image/jpeg":
      return jpeg(spec.width, spec.height, spec.bytes, fill);
    case "image/gif":
      return gif(spec.width, spec.height, spec.bytes, fill);
    default:
      return mp4(spec.bytes, fill);
  }
}

const partOf = (file: Uint8Array, n: number) => file.slice(n * PART_BYTES, Math.min(file.length, (n + 1) * PART_BYTES));
/** The fields of a spec a replace takes: everything but the kind, which is the item's. */
const fileFields = ({ kind: _kind, ...rest }: Spec) => rest;

const create = (deps: Deps, token: string, body: unknown) => send(deps, "POST", "/api/v1/media", { token, body: JSON.stringify(body), headers: JSON_HEADERS });
const replace = (deps: Deps, token: string, id: string, body: unknown) => send(deps, "POST", `/api/v1/media/${id}/replace`, { token, body: JSON.stringify(body), headers: JSON_HEADERS });
const putPart = (deps: Deps, token: string, id: string, n: number, body: Uint8Array) => send(deps, "PUT", `/api/v1/media/${id}/parts/${n}`, { token, body: body as NonNullable<RequestInit["body"]> });
const putPreview = (deps: Deps, token: string, id: string, body: Uint8Array) => send(deps, "PUT", `/api/v1/media/${id}/preview`, { token, body: body as NonNullable<RequestInit["body"]> });
const commit = (deps: Deps, token: string, id: string) => send(deps, "POST", `/api/v1/media/${id}/commit`, { token });
const remove = (deps: Deps, token: string, id: string) => send(deps, "DELETE", `/api/v1/media/${id}`, { token });
const get = (deps: Deps, token: string, id: string) => send(deps, "GET", `/api/v1/media/${id}`, { token });
const list = (deps: Deps, token: string, kind: string) => send(deps, "GET", `/api/v1/media?kind=${kind}`, { token });
const usage = async (deps: Deps, token: string) => (await send(deps, "GET", "/api/v1/usage", { token })).json;

const refused = (r: Call, status: number, error: string) => expect([r.status, r.json?.error], r.text).toEqual([status, error]);

/** Sends every part of `file` to the item or replacement `id`. */
async function sendParts(deps: Deps, token: string, id: string, file: Uint8Array): Promise<void> {
  const parts = Math.ceil(file.length / PART_BYTES);
  for (let n = 0; n < parts; n++) {
    const r = await putPart(deps, token, id, n, partOf(file, n));
    if (r.status !== 204) throw new Error(`part ${n}: ${r.status} ${r.text}`);
  }
}

/** Creates, sends and commits an item; its id, link id and file. */
async function share(deps: Deps, token: string, spec: Spec, opts: { fill?: number; title?: string; preview?: Uint8Array; stamped?: boolean } = {}): Promise<{ id: string; link: string; file: Uint8Array }> {
  const made = await create(deps, token, { ...spec, ...(opts.title === undefined ? {} : { title: opts.title }), ...(opts.stamped === undefined ? {} : { stamped: opts.stamped }) });
  if (made.status !== 201) throw new Error(`create: ${made.status} ${made.text}`);
  const id = made.json.id as string;
  const file = fileOf(spec, opts.fill ?? 0);
  await sendParts(deps, token, id, file);
  if (opts.preview !== undefined) expect((await putPreview(deps, token, id, opts.preview)).status).toBe(204);
  const done = await commit(deps, token, id);
  if (done.status !== 200) throw new Error(`commit: ${done.status} ${done.text}`);
  return { id, link: done.json.link_id as string, file };
}

/** Starts a replace of `id` with `spec` and sends its parts (and preview); the replacement's id and the new file. Does not commit. */
async function sendReplace(deps: Deps, token: string, id: string, spec: Spec, opts: { fill?: number; preview?: Uint8Array; stamped?: boolean } = {}): Promise<{ rid: string; file: Uint8Array }> {
  const started = await replace(deps, token, id, { ...fileFields(spec), ...(opts.stamped === undefined ? {} : { stamped: opts.stamped }) });
  if (started.status !== 201) throw new Error(`replace: ${started.status} ${started.text}`);
  const rid = started.json.id as string;
  const file = fileOf(spec, opts.fill ?? 9);
  await sendParts(deps, token, rid, file);
  if (opts.preview !== undefined) expect((await putPreview(deps, token, rid, opts.preview)).status).toBe(204);
  return { rid, file };
}

/** Every object under m/ that no claim row names: there must never be one. A claim moved by a replace keeps its object where it was written (its home). */
async function orphans(deps: Deps, keys: () => Promise<string[]>): Promise<string[]> {
  const rows = await deps.db.all<{ media_id: string; home: string | null; n: number; claim: string; ext: string | null }>("SELECT media_id, home, n, claim, ext FROM media_object");
  const named = new Set(rows.map((r) => {
    const at = r.home ?? r.media_id;
    return r.n === -1 ? `m/${at}/preview.${r.claim}.${r.ext}` : `m/${at}/part-${String(r.n).padStart(3, "0")}.${r.claim}`;
  }));
  return (await keys()).filter((k) => k.startsWith("m/") && !named.has(k));
}

const mKeys = async (keys: () => Promise<string[]>) => (await keys()).filter((k) => k.startsWith("m/")).sort();

/** A clock of the test's own on these deps, starting now: `pass` moves it on. */
function clockOn(deps: Deps): { pass: (ms: number) => void } {
  let t = deps.now();
  deps.now = () => t;
  return { pass: (ms) => (t += ms) };
}

/** The swapped-out files' grace passes, and the workspace's next requests (a list of each kind) remove them. */
async function afterGrace(deps: Deps, token: string, clock: { pass: (ms: number) => void }): Promise<void> {
  clock.pass(SWAP_GRACE_MS + 1);
  expect((await list(deps, token, "image")).status).toBe(200);
  expect((await list(deps, token, "clip")).status).toBe(200);
}

/** Every public address of an item and what it answers now: status and body. */
async function addresses(deps: Deps, letter: "i" | "r", link: string, exts: string[], headers: Record<string, string> = {}): Promise<Record<string, { status: number; bytes: Uint8Array; etag: string | null }>> {
  const out: Record<string, { status: number; bytes: Uint8Array; etag: string | null }> = {};
  const paths = [`/${letter}/${link}`, ...exts.map((e) => `/${letter}/${link}.${e}`), `/${letter}/${link}/download`, `/${letter}/${link}/preview`];
  for (const path of paths) {
    const r = await send(deps, "GET", path, { headers });
    out[path] = { status: r.status, bytes: r.bytes, etag: r.headers.get("etag") };
  }
  return out;
}

async function accountSession(deps: Deps, userId: string): Promise<{ cookie: string; csrf: string }> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), FIREFOX, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, csrf: await csrfFor(made.secret) };
}

/** A media viewer cookie that proves `email`, minted straight into its table. */
async function viewerCookie(deps: Deps, email: string): Promise<string> {
  const secret = "dpk_" + [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const now = deps.now();
  await deps.db.run("INSERT INTO media_viewer_session (id, email, hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", [newId("vsm"), email, await hashToken(secret), now, now, now + 86_400_000]);
  return `${MEDIA_VIEWER_COOKIE}=${secret}`;
}

describe("replacing an image's file", () => {
  it("keeps the id, link, title, date and place in the list; every address serves the new file, the old one is gone from every address and, after its grace, from storage", SLOW, async () => {
    const { deps, draftKeys } = await makeDeps();
    const clock = clockOn(deps);
    const { token } = await seedWorkspace(deps, "Acme");
    const first = await share(deps, token, IMAGE, { title: "Old screen", preview: png(256, 192, 3000, 4) });
    const middle = await share(deps, token, IMAGE, { fill: 2 });
    const before = (await get(deps, token, first.id)).json;
    const listed = (await list(deps, token, "image")).json.items.map((i: Json) => i.id);
    const was = await addresses(deps, "i", first.link, ["png", "jpg"]);
    expect([was[`/i/${first.link}.png`].status, was[`/i/${first.link}/preview`].status]).toEqual([200, 200]);
    expect(was[`/i/${first.link}.png`].bytes).toEqual(first.file);
    const oldKeys = (await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${first.id}/`));
    expect(oldKeys).toHaveLength(2);

    const started = await replace(deps, token, first.id, fileFields(NEW_IMAGE));
    expect(started.status, started.text).toBe(201);
    expect(started.json).toEqual({ id: expect.stringMatching(/^med_[0-9a-f]{24}$/), parts: 1, part_bytes: PART_BYTES, replaces: first.id });
    const rid = started.json.id as string;
    expect(rid).not.toBe(first.id);
    // The replacement is its own upload: it reads as uploading, names what it replaces, and is in no list.
    expect((await get(deps, token, rid)).json).toMatchObject({ id: rid, state: "uploading", replaces: first.id, kind: "image", content_type: "image/jpeg" });
    const newFile = fileOf(NEW_IMAGE, 5);
    expect((await putPart(deps, token, rid, 0, newFile)).status).toBe(204);
    // Until the commit the item serves its old file, at every address.
    expect((await send(deps, "GET", `/i/${first.link}.png`)).bytes).toEqual(first.file);
    expect((await list(deps, token, "image")).json.items.map((i: Json) => i.id)).toEqual(listed);

    const done = await commit(deps, token, rid);
    expect(done.status, done.text).toBe(200);
    // The commit answers the item, with the replace now its last, so a client can tell its file is this replace's.
    expect(before.last_replace).toBeNull();
    expect(done.json).toEqual({ id: first.id, link_id: first.link, kind: "image", path: `/i/${first.link}`, link: `/i/${first.link}`, last_replace: rid });
    // The replacement's id is gone: the item carries on under its own.
    expect((await get(deps, token, rid)).json).toEqual(NO_ITEM);
    const after = (await get(deps, token, first.id)).json;
    expect(after).toEqual({ ...before, content_type: "image/jpeg", bytes: NEW_IMAGE.bytes, width: 800, height: 600, has_preview: false, last_replace: rid });
    // Nowhere in the public answers.
    expect((await send(deps, "GET", `/i/${first.link}`)).text).not.toContain(rid);
    expect((await list(deps, token, "image")).json.items.map((i: Json) => i.id)).toEqual(listed);
    expect(listed).toContain(middle.id);

    // Every address: the page names the new file; the file under either extension of its kind, download and preview answer nothing of the old one.
    const now = await addresses(deps, "i", first.link, ["png", "jpg"]);
    expect(now[`/i/${first.link}`].status).toBe(200);
    const page = new TextDecoder().decode(now[`/i/${first.link}`].bytes);
    expect(page).toContain(`src="/i/${first.link}.jpg"`);
    expect(page).toContain('width="800" height="600"');
    expect(page).toContain("Old screen");
    // The old address (.png) keeps working, with the new file and its true type.
    expect(now[`/i/${first.link}.png`]).toMatchObject({ status: 200, bytes: newFile });
    expect((await send(deps, "GET", `/i/${first.link}.png`)).headers.get("content-type")).toBe("image/jpeg");
    expect((await send(deps, "GET", `/i/${first.link}.gif`)).status).toBe(404);
    expect(now[`/i/${first.link}.jpg`]).toMatchObject({ status: 200, bytes: newFile });
    expect(now[`/i/${first.link}/download`]).toMatchObject({ status: 200, bytes: newFile });
    expect(now[`/i/${first.link}/preview`].status).toBe(404);
    // A copy kept under the old ETag is never answered as still good.
    const revalidated = await send(deps, "GET", `/i/${first.link}.jpg`, { headers: { "if-none-match": was[`/i/${first.link}.png`].etag! } });
    expect(revalidated.status).toBe(200);
    expect(revalidated.bytes).toEqual(newFile);
    expect(now[`/i/${first.link}.jpg`].etag).not.toBe(was[`/i/${first.link}.png`].etag);

    // In storage: the old file and preview are kept for their grace (so a download already under way can finish), still counted;
    // then the workspace's next request removes them, and the new file is the item's only object.
    expect(await mKeys(draftKeys)).toEqual(expect.arrayContaining(oldKeys));
    expect((await usage(deps, token)).counted.images).toBe(NEW_IMAGE.bytes + IMAGE.bytes + IMAGE.bytes + 3000);
    clock.pass(SWAP_GRACE_MS - 1000);
    expect((await list(deps, token, "image")).status).toBe(200);
    expect(await mKeys(draftKeys)).toEqual(expect.arrayContaining(oldKeys));
    await afterGrace(deps, token, clock);
    const keys = await mKeys(draftKeys);
    for (const k of oldKeys) expect(keys).not.toContain(k);
    expect(keys.filter((k) => k.startsWith(`m/${rid}/`))).toHaveLength(1);
    expect(await orphans(deps, draftKeys)).toEqual([]);
    expect(await deps.db.first("SELECT count(*) AS n FROM media WHERE id = ?", [rid])).toEqual({ n: 0 });
    // The usage counts the new file alone.
    expect((await usage(deps, token)).counted.images).toBe(NEW_IMAGE.bytes + IMAGE.bytes);
  });

  it("the item's own preview route follows the replace at once, and is never kept by a browser past it", async () => {
    const { deps } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const oldPreview = png(256, 192, 3000, 4);
    const item = await share(deps, token, IMAGE, { preview: oldPreview });
    const was = await send(deps, "GET", `/api/v1/media/${item.id}/preview`, { token });
    expect(was.status).toBe(200);
    expect(was.headers.get("cache-control")).toBe("private, no-cache");
    const etag = was.headers.get("etag");
    expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
    // The same preview: a 304 by its ETag.
    expect((await send(deps, "GET", `/api/v1/media/${item.id}/preview`, { token, headers: { "if-none-match": etag! } })).status).toBe(304);

    const newPreview = jpeg(200, 100, 2000, 6);
    const { rid } = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: newPreview });
    expect((await commit(deps, token, rid)).status).toBe(200);
    const now = await send(deps, "GET", `/api/v1/media/${item.id}/preview`, { token, headers: { "if-none-match": etag! } });
    expect(now.status).toBe(200);
    expect(now.bytes).toEqual(newPreview);
    expect(now.headers.get("content-type")).toBe("image/jpeg");
    expect(now.headers.get("etag")).not.toBe(etag);

    // Replaced again without a preview: the route answers none.
    const second = await sendReplace(deps, token, item.id, IMAGE, { fill: 3 });
    expect((await commit(deps, token, second.rid)).status).toBe(200);
    expect((await send(deps, "GET", `/api/v1/media/${item.id}/preview`, { token })).json).toEqual({ error: "not_found", detail: "this item has no preview" });
  });
});

describe("replacing a clip's file", () => {
  it("a GIF with a poster becomes an MP4 of three parts with a new one: the page, file, download and poster follow, a range under the old ETag gets the whole new file", SLOW, async () => {
    const { deps, draftKeys } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    const clock = clockOn(deps);
    const T = "https://tours.example.com";
    const { token } = await seedWorkspace(deps, "Acme");
    const oldPoster = png(256, 160, 2000, 1);
    const item = await share(deps, token, GIF, { title: "Loop", preview: oldPoster });
    const oldFile = await send(deps, "GET", `/r/${item.link}.gif`, { origin: T });
    expect(oldFile.bytes).toEqual(item.file);
    const oldPage = await send(deps, "GET", `/r/${item.link}`, { origin: T });
    expect(oldPage.text).toContain(`og:image" content="${T}/r/${item.link}/preview"`);
    const oldKeys = (await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${item.id}/`));

    const newPoster = jpeg(256, 144, 2500, 8);
    const { rid, file } = await sendReplace(deps, token, item.id, MP4, { preview: newPoster });
    const done = await commit(deps, token, rid);
    expect(done.status, done.text).toBe(200);
    expect(done.json.id).toBe(item.id);
    expect((await get(deps, token, item.id)).json).toMatchObject({ id: item.id, link_id: item.link, kind: "clip", title: "Loop", content_type: "video/mp4", bytes: MP4.bytes, width: 1280, height: 720, duration_ms: 12_000, has_preview: true });

    const page = await send(deps, "GET", `/r/${item.link}`, { origin: T });
    expect(page.status).toBe(200);
    expect(page.text).toContain(`<video id="clip" src="/r/${item.link}.mp4"`);
    expect(page.text).toContain(`poster="/r/${item.link}/preview"`);
    expect(page.text).not.toContain(`/r/${item.link}.gif`);
    // The old address (.gif) answers the new file, with its true type.
    const asGif = await send(deps, "GET", `/r/${item.link}.gif`, { origin: T });
    expect([asGif.status, asGif.headers.get("content-type")]).toEqual([200, "video/mp4"]);
    expect(asGif.bytes).toEqual(file);
    const whole = await send(deps, "GET", `/r/${item.link}.mp4`, { origin: T });
    expect(whole.bytes).toEqual(file);
    expect((await send(deps, "GET", `/r/${item.link}/download`, { origin: T })).bytes).toEqual(file);
    const poster = await send(deps, "GET", `/r/${item.link}/preview`, { origin: T });
    expect(poster.status).toBe(200);
    expect(poster.bytes).toEqual(newPoster);
    // A range asked under the old file's ETag: the whole new file, never a piece of the old one.
    const ranged = await send(deps, "GET", `/r/${item.link}.mp4`, { origin: T, headers: { range: "bytes=0-99", "if-range": oldFile.headers.get("etag")! } });
    expect(ranged.status).toBe(200);
    expect(ranged.bytes).toEqual(file);
    // The same range without it: the new bytes.
    const piece = await send(deps, "GET", `/r/${item.link}.mp4`, { origin: T, headers: { range: "bytes=0-99" } });
    expect(piece.status).toBe(206);
    expect(piece.bytes).toEqual(file.subarray(0, 100));

    await afterGrace(deps, token, clock);
    const keys = await mKeys(draftKeys);
    for (const k of oldKeys) expect(keys).not.toContain(k);
    expect(keys.filter((k) => k.startsWith(`m/${rid}/`))).toHaveLength(4);
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });

  it("a clip stays a clip and an image an image: the other kind's types are refused, and nothing is made", async () => {
    const { deps } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const image = await share(deps, token, IMAGE);
    const clip = await share(deps, token, GIF);
    refused(await replace(deps, token, image.id, fileFields(MP4)), 400, "bad_request");
    refused(await replace(deps, token, clip.id, fileFields(NEW_IMAGE)), 400, "bad_request");
    refused(await replace(deps, token, clip.id, { ...fileFields(MP4), kind: "image" }), 400, "bad_request");
    // A kind that is the item's own may be said.
    expect((await replace(deps, token, clip.id, { ...fileFields(MP4), kind: "clip" })).status).toBe(201);
    // An image's replace takes no duration, a clip's needs one.
    refused(await replace(deps, token, image.id, { ...fileFields(NEW_IMAGE), duration_ms: 10 }), 400, "bad_request");
    const { duration_ms: _d, ...noDuration } = fileFields(MP4);
    refused(await replace(deps, token, clip.id, noDuration), 400, "bad_request");
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n).toBe(3);
  });
});

describe("what a replace keeps and takes", () => {
  it("a restricted item keeps who may view it and its link; a viewer gets the new file, page and preview, and the old ones nowhere", SLOW, async () => {
    const { deps, draftKeys } = await makeDeps();
    const clock = clockOn(deps);
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE, { preview: png(128, 96, 1500, 2) });
    // Restricted to one address, as a change of who may view it leaves an item (src/media-access.ts).
    const shownLink = newLinkId();
    await deps.db.batch([
      { sql: "UPDATE media SET access = 'people', private_link_id = link_id, link_id = ? WHERE id = ?", params: [shownLink, item.id] },
      { sql: "INSERT INTO media_viewer (media_id, email, created_at) VALUES (?, 'bram@example.com', ?)", params: [item.id, deps.now()] },
    ]);
    const cookie = await viewerCookie(deps, "bram@example.com");
    const seen = await addresses(deps, "i", item.link, ["png", "jpg"], { cookie });
    expect(seen[`/i/${item.link}.png`]).toMatchObject({ status: 200, bytes: item.file });
    const oldPreview = seen[`/i/${item.link}/preview`].bytes;

    const newPreview = png(100, 75, 1200, 7);
    const { rid, file } = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: newPreview });
    expect((await commit(deps, token, rid)).json).toMatchObject({ id: item.id, link_id: item.link });
    expect((await get(deps, token, item.id)).json).toMatchObject({ access: "people", viewers: 1, link_id: item.link });
    const row = await deps.db.first<{ link_id: string; private_link_id: string }>("SELECT link_id, private_link_id FROM media WHERE id = ?", [item.id]);
    expect(row).toEqual({ link_id: shownLink, private_link_id: item.link });

    const now = await addresses(deps, "i", item.link, ["png", "jpg"], { cookie });
    expect(now[`/i/${item.link}.png`]).toMatchObject({ status: 200, bytes: file });
    expect(now[`/i/${item.link}.jpg`]).toMatchObject({ status: 200, bytes: file });
    expect(now[`/i/${item.link}/download`]).toMatchObject({ status: 200, bytes: file });
    expect(now[`/i/${item.link}/preview`]).toMatchObject({ status: 200, bytes: newPreview });
    expect(now[`/i/${item.link}/preview`].bytes).not.toEqual(oldPreview);
    expect(new TextDecoder().decode(now[`/i/${item.link}`].bytes)).toContain(`/i/${item.link}.jpg`);
    // Without the cookie: the gate, as before, with nothing of either file.
    const gate = await send(deps, "GET", `/i/${item.link}.jpg`);
    expect(gate.status).toBe(403);
    // The serving lookup names only the new objects.
    const files = await onlineItemFiles(deps, item.link);
    expect(files?.parts).toEqual([expect.stringMatching(new RegExp(`^m/${rid}/part-000\\.[0-9a-f]{24}$`))]);
    expect(files?.preview?.key).toMatch(new RegExp(`^m/${rid}/preview\\.[0-9a-f]{24}\\.png$`));
    await afterGrace(deps, token, clock);
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });

  it("the stamp mark becomes what the replace says, absent being false, and true only while the workspace's pages show the trial stamp", async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    const a = await seedAccount(deps);
    await deps.db.run("UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL, stripe_subscription_id = NULL, subscription_status = NULL WHERE id = ?", [a.workspaceId]);
    const item = await share(deps, a.token, IMAGE, { stamped: true });
    expect((await get(deps, a.token, item.id)).json.stamped).toBe(true);

    // On the trial, a replace that says stamped keeps it; the answer says what was stored.
    const again = await replace(deps, a.token, item.id, { ...fileFields(IMAGE), stamped: true });
    expect(again.json).toMatchObject({ replaces: item.id, stamped: true });
    await sendParts(deps, a.token, again.json.id, fileOf(IMAGE, 4));
    expect((await commit(deps, a.token, again.json.id)).status).toBe(200);
    expect((await get(deps, a.token, item.id)).json.stamped).toBe(true);

    // Subscribed: the clean original, sent without the field, clears it.
    await deps.db.run("UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly', subscription_plan_personal = NULL WHERE id = ?", [deps.now() + 30 * 86_400_000, a.workspaceId]);
    const clean = await sendReplace(deps, a.token, item.id, IMAGE, { fill: 6 });
    expect((await commit(deps, a.token, clean.rid)).status).toBe(200);
    const after = (await get(deps, a.token, item.id)).json;
    expect(after.stamped).toBe(false);
    // And once subscribed, saying stamped stores false, as a create would.
    const said = await replace(deps, a.token, item.id, { ...fileFields(IMAGE), stamped: true });
    expect(said.json).toMatchObject({ stamped: false });
    refused(await replace(deps, a.token, item.id, { ...fileFields(IMAGE), stamped: "yes" }), 400, "bad_request");
  });

  it("refuses a title, who may view, an item that is not online, a replacement as the item, a malformed id, and too large a file, before anything is made", async () => {
    const { deps } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const unfinished = (await create(deps, token, IMAGE)).json.id as string;
    refused(await replace(deps, token, item.id, { ...fileFields(NEW_IMAGE), title: "New" }), 400, "bad_request");
    refused(await replace(deps, token, item.id, { ...fileFields(NEW_IMAGE), access: "public" }), 400, "bad_request");
    refused(await replace(deps, token, item.id, { ...fileFields(NEW_IMAGE), viewers: [] }), 400, "bad_request");
    refused(await replace(deps, token, item.id, { ...fileFields(NEW_IMAGE), bytes: 10 * 1024 * 1024 + 1 }), 413, "media_too_large");
    expect((await replace(deps, token, unfinished, fileFields(IMAGE))).json).toEqual(NO_ITEM);
    expect((await replace(deps, token, "med_nope", fileFields(IMAGE))).json).toEqual(NO_ITEM);
    expect((await replace(deps, token, `med_${"0".repeat(24)}`, fileFields(IMAGE))).json).toEqual(NO_ITEM);
    const rid = (await replace(deps, token, item.id, fileFields(NEW_IMAGE))).json.id as string;
    expect((await replace(deps, token, rid, fileFields(NEW_IMAGE))).json).toEqual(NO_ITEM);
    const gone = await share(deps, token, IMAGE, { fill: 3 });
    expect((await remove(deps, token, gone.id)).status).toBe(204);
    expect((await replace(deps, token, gone.id, fileFields(IMAGE))).json).toEqual(NO_ITEM);
    // Two items, the unfinished one and the one replacement.
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n).toBe(3);
    // Without a credential: unauthorized.
    expect((await send(deps, "POST", `/api/v1/media/${item.id}/replace`, { body: JSON.stringify(fileFields(IMAGE)), headers: JSON_HEADERS })).status).toBe(401);
  });

  it("a restricted item's new file is held to what one restricted answer may serve", async () => {
    const { deps } = await makeDeps({ mediaClipMaxBytes: 38 * PART_BYTES });
    const { token } = await seedWorkspace(deps, "Acme");
    const clip = await share(deps, token, GIF);
    await deps.db.run("UPDATE media SET access = 'me', private_link_id = link_id, link_id = ? WHERE id = ?", [newLinkId(), clip.id]);
    const big = { ...fileFields(MP4), bytes: 35 * PART_BYTES + 1 };
    refused(await replace(deps, token, clip.id, big), 409, "too_large_to_restrict");
    expect((await replace(deps, token, clip.id, { ...big, bytes: 35 * PART_BYTES })).status).toBe(201);
  });

  it("a replacement still uploading cannot be committed half done, and a repeated commit after the swap answers the item again", async () => {
    const { deps } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const started = await replace(deps, token, item.id, fileFields(NEW_IMAGE));
    refused(await commit(deps, token, started.json.id), 409, "incomplete");
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(item.file);
    await sendParts(deps, token, started.json.id, fileOf(NEW_IMAGE, 1));
    const done = await commit(deps, token, started.json.id);
    expect(done.status).toBe(200);
    // After a lost answer: the same answer again, while it is the replace last swapped into the item.
    expect(done.json.last_replace).toBe(started.json.id);
    expect((await commit(deps, token, started.json.id)).json).toEqual(done.json);
    expect((await get(deps, token, item.id)).json.last_replace).toBe(started.json.id);
    const next = await sendReplace(deps, token, item.id, IMAGE, { fill: 3 });
    expect((await commit(deps, token, next.rid)).status).toBe(200);
    expect((await commit(deps, token, started.json.id)).json).toEqual(NO_ITEM);
    // Another workspace never gets it.
    const other = await seedWorkspace(deps, "Other");
    expect((await commit(deps, other.token, next.rid)).json).toEqual(NO_ITEM);
  });
});

describe("the storage allowance through a replace", () => {
  it("needs room for both files until the commit, refuses with storage_full without it, and counts the new file alone once the old one is removed", async () => {
    const { deps, draftKeys } = await makeDeps({ storageAllowanceBytes: 10_000 });
    const clock = clockOn(deps);
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    expect((await usage(deps, token)).used_bytes).toBe(5000);
    const full = await replace(deps, token, item.id, { ...fileFields(NEW_IMAGE), bytes: 5001 });
    refused(full, 413, "storage_full");
    expect(full.json).toMatchObject({ used_bytes: 5000, allowance_bytes: 10_000, needed_bytes: 5001 });
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n).toBe(1);

    const started = await replace(deps, token, item.id, { ...fileFields(NEW_IMAGE), bytes: 5000 });
    expect(started.status).toBe(201);
    // Both are counted while the replace is open.
    expect((await usage(deps, token)).used_bytes).toBe(10_000);
    await sendParts(deps, token, started.json.id, jpeg(800, 600, 5000, 2));
    expect((await usage(deps, token)).used_bytes).toBe(10_000);
    expect((await commit(deps, token, started.json.id)).status).toBe(200);
    // The old file is kept for its grace, and counted until it is removed.
    expect((await usage(deps, token)).used_bytes).toBe(10_000);
    await afterGrace(deps, token, clock);
    expect((await usage(deps, token)).used_bytes).toBe(5000);
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });

  it("a replace given up (deleted) or abandoned (past its age) leaves the allowance as it was, its files removed by the delete or the next create's sweep", async () => {
    const { deps, draftKeys } = await makeDeps({ storageAllowanceBytes: 20_000 });
    let now = 1_800_000_000_000;
    deps.now = () => now;
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const given = await sendReplace(deps, token, item.id, NEW_IMAGE);
    expect((await usage(deps, token)).used_bytes).toBe(5000 + 6000);
    expect((await remove(deps, token, given.rid)).status).toBe(204);
    expect((await usage(deps, token)).used_bytes).toBe(5000);
    expect((await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${given.rid}/`))).toEqual([]);
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(item.file);

    const abandoned = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: png(64, 48, 900, 1) });
    now += MEDIA_MAX_AGE_MS + 1;
    // Past its age it answers as gone, and cannot be committed.
    expect((await commit(deps, token, abandoned.rid)).json).toEqual(NO_ITEM);
    // The next create sweeps it: rows and files.
    expect((await create(deps, token, IMAGE)).status).toBe(201);
    expect(await deps.db.first("SELECT count(*) AS n FROM media WHERE id = ?", [abandoned.rid])).toEqual({ n: 0 });
    expect((await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${abandoned.rid}/`))).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(5000 + 5000);
    expect((await get(deps, token, item.id)).json).toMatchObject({ content_type: "image/png", bytes: 5000 });
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });
});

describe("a replace against everything else that can happen to the item", () => {
  it("two replaces of one item: the one committed last is served, and the first one's files go when the second takes their place", SLOW, async () => {
    const { deps, draftKeys } = await makeDeps();
    const clock = clockOn(deps);
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const one = await sendReplace(deps, token, item.id, NEW_IMAGE, { fill: 1 });
    const two = await sendReplace(deps, token, item.id, IMAGE, { fill: 2, preview: png(64, 48, 800, 2) });
    expect((await commit(deps, token, two.rid)).status).toBe(200);
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(two.file);
    expect((await commit(deps, token, one.rid)).status).toBe(200);
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(one.file);
    expect((await send(deps, "GET", `/i/${item.link}.jpg`)).bytes).toEqual(one.file);
    expect((await send(deps, "GET", `/i/${item.link}/preview`)).status).toBe(404);
    await afterGrace(deps, token, clock);
    const keys = await mKeys(draftKeys);
    expect(keys.filter((k) => k.startsWith(`m/${two.rid}/`))).toEqual([]);
    expect(keys.filter((k) => k.startsWith(`m/${item.id}/`))).toEqual([]);
    expect(keys.filter((k) => k.startsWith(`m/${one.rid}/`))).toHaveLength(1);
    expect(await orphans(deps, draftKeys)).toEqual([]);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n).toBe(1);
  });

  it("an item deleted while a replace is open stays deleted: the replacement goes with it, its commit answers as no item, and nothing is left", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const pending = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: png(64, 48, 800, 2) });
    expect((await remove(deps, token, item.id)).status).toBe(204);
    expect((await get(deps, token, pending.rid)).json).toEqual(NO_ITEM);
    expect((await commit(deps, token, pending.rid)).json).toEqual(NO_ITEM);
    expect((await get(deps, token, item.id)).json).toEqual(NO_ITEM);
    expect((await send(deps, "GET", `/i/${item.link}`)).status).toBe(404);
    expect(await mKeys(draftKeys)).toEqual([]);
    expect(await deps.db.all("SELECT id FROM media")).toEqual([]);
    expect(await deps.db.all("SELECT media_id FROM media_object")).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(0);
  });

  it("a replacement whose item was closed by another path meanwhile commits nothing, and is removed by its commit", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token, workspaceId } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const pending = await sendReplace(deps, token, item.id, NEW_IMAGE);
    // The item alone closed, as a delete cut off before its clean-up leaves it.
    await deps.db.run("UPDATE media SET state = 'closing' WHERE id = ?", [item.id]);
    expect((await commit(deps, token, pending.rid)).json).toEqual(NO_ITEM);
    expect(await deps.db.first("SELECT count(*) AS n FROM media WHERE id = ?", [pending.rid])).toEqual({ n: 0 });
    expect((await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${pending.rid}/`))).toEqual([]);
    expect(await removeClosing(deps, workspaceId, item.id)).toBe(true);
    expect(await mKeys(draftKeys)).toEqual([]);
  });

  it("an item holds at most three open replaces, and its delete removes all of them in the same request, within the call budget", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const open: string[] = [];
    for (let i = 0; i < MAX_OPEN_REPLACES; i++) open.push((await sendReplace(deps, token, item.id, NEW_IMAGE, { fill: i, preview: png(64, 48, 800, i) })).rid);
    const fourth = await replace(deps, token, item.id, fileFields(NEW_IMAGE));
    refused(fourth, 409, "too_many_replaces");
    // Given up, one makes room again.
    expect((await remove(deps, token, open.pop()!)).status).toBe(204);
    open.push((await sendReplace(deps, token, item.id, NEW_IMAGE, { fill: 7 })).rid);
    const gone = await remove(deps, token, item.id);
    expect(gone.status).toBe(204);
    // One request, also on object storage (the R2 project): a replace with no upload address costs
    // no address clean-up. The item's own delete, one read and three calls for each replace.
    expect(gone.calls).toBeLessThanOrEqual(8 + 1 + 3 * MAX_OPEN_REPLACES + 2);
    expect(await deps.db.all("SELECT id FROM media")).toEqual([]);
    expect(await mKeys(draftKeys)).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(0);
  });

  it("replaces are counted apart from creates: either at its hourly limit leaves the other open, with retry-after", async () => {
    const { deps } = await makeDeps();
    const now = 1_800_000_000_000;
    deps.now = () => now;
    const { token, workspaceId } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const key = await workspaceKey(workspaceId);
    const fill = (limit: { bucket: string; windowMs: number; most: number }) =>
      deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [limit.bucket, key, now - (now % limit.windowMs), limit.most]);
    expect(LIMITS_MEDIA.replace.most).toBe(600);
    await fill(LIMITS_MEDIA.create);
    refused(await create(deps, token, IMAGE), 429, "too_many_items");
    const started = await replace(deps, token, item.id, fileFields(NEW_IMAGE));
    expect(started.status).toBe(201);
    expect((await remove(deps, token, started.json.id)).status).toBe(204);
    await deps.db.run("DELETE FROM rate_counter");
    await fill(LIMITS_MEDIA.replace);
    const limited = await replace(deps, token, item.id, fileFields(NEW_IMAGE));
    refused(limited, 429, "too_many_items");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await create(deps, token, IMAGE)).status).toBe(201);
  });

  it("a replaced item deleted later takes every file with it, the moved ones included", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, GIF, { preview: png(64, 40, 700, 1) });
    const done = await sendReplace(deps, token, item.id, MP4, { preview: png(64, 36, 700, 2) });
    expect((await commit(deps, token, done.rid)).status).toBe(200);
    // The new file's three parts and poster, and the old file and poster kept for their grace.
    expect((await mKeys(draftKeys)).length).toBe(6);
    expect((await remove(deps, token, item.id)).status).toBe(204);
    expect(await mKeys(draftKeys)).toEqual([]);
    expect(await deps.db.all("SELECT media_id FROM media_object")).toEqual([]);
  });

  it("a change of who may view the item during a replace is kept by the swap, and the swap keeps it restricted", async () => {
    // A site that can mail viewer links, as restricting an item needs.
    const { deps, draftKeys } = await makeDeps({ siteHost: "tours.example.com" });
    // Nobody signs in on a site without an admin.
    const a = await seedAccount(deps, { admin: true });
    const s = await accountSession(deps, a.userId);
    const item = await share(deps, a.token, IMAGE);
    const pending = await sendReplace(deps, a.token, item.id, NEW_IMAGE);
    const changed = await send(deps, "PUT", `/api/v1/media/${item.id}/access`, {
      headers: { ...JSON_HEADERS, cookie: s.cookie, "x-csrf-token": s.csrf, origin: "https://tours.example.com", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ access: "me" }),
    });
    expect(changed.status, changed.text).toBe(200);
    expect((await commit(deps, a.token, pending.rid)).status).toBe(200);
    const after = (await get(deps, a.token, item.id)).json;
    expect(after).toMatchObject({ access: "me", link_id: item.link, content_type: "image/jpeg" });
    // Restricted: the file is behind the gate, the old one at no address at all.
    expect((await send(deps, "GET", `/i/${item.link}.jpg`)).status).toBe(403);
    expect((await send(deps, "GET", `/i/${item.link}.png`)).status).toBe(403);
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });

  it("the account's removal closes the item and its open replacement together: the commit swaps nothing, and the removal's own clean-up leaves no file", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token, workspaceId } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const done = await sendReplace(deps, token, item.id, NEW_IMAGE);
    expect((await commit(deps, token, done.rid)).status).toBe(200);
    const pending = await sendReplace(deps, token, item.id, IMAGE, { fill: 4 });
    // What src/account-removal.ts does to a workspace's items: all closed in one statement, then each removed.
    await deps.db.run("UPDATE media SET state = 'closing' WHERE workspace_id = ? AND state <> 'closing'", [workspaceId]);
    expect((await commit(deps, token, pending.rid)).json).toEqual(NO_ITEM);
    for (const row of await deps.db.all<{ id: string }>("SELECT id FROM media WHERE workspace_id = ?", [workspaceId])) await removeClosing(deps, workspaceId, row.id);
    expect(await deps.db.all("SELECT id FROM media")).toEqual([]);
    expect(await mKeys(draftKeys)).toEqual([]);
  });

  it("a disabled account's replace is refused at the credential, and its item is served to nobody", async () => {
    const { deps } = await makeDeps();
    const a = await seedAccount(deps);
    const item = await share(deps, a.token, IMAGE);
    const pending = await sendReplace(deps, a.token, item.id, NEW_IMAGE);
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    expect((await commit(deps, a.token, pending.rid)).status).toBe(401);
    expect((await replace(deps, a.token, item.id, fileFields(NEW_IMAGE))).status).toBe(401);
    expect((await send(deps, "GET", `/i/${item.link}.png`)).status).toBe(404);
    await deps.db.run("UPDATE user SET status = 'active' WHERE id = ?", [a.userId]);
    // Nothing was swapped meanwhile.
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(item.file);
  });
});

describe("a replace sent straight to storage", () => {
  it("an item whose replaces hold upload addresses is deleted to the end, the addresses' files and rows with it, repeating on cleanup_pending", SLOW, async () => {
    const site = await makeDirectDeps();
    const { deps } = site;
    let now = Date.now();
    site.setNow(now);
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, GIF);
    const rids: string[] = [];
    for (let i = 0; i < MAX_OPEN_REPLACES; i++) {
      const started = await replace(deps, token, item.id, fileFields(MP4));
      rids.push(started.json.id);
      const bytes = partOf(fileOf(MP4, i), 0);
      const address = await send(deps, "POST", `/api/v1/media/${started.json.id}/parts/0/address`, { token, body: JSON.stringify({ bytes: bytes.byteLength, sha256: await sha256Hex(bytes) }), headers: JSON_HEADERS });
      expect(address.status, address.text).toBe(200);
      expect((await site.sendPut(address.json.url, address.json.headers, bytes)).status).toBe(200);
    }
    let gone = await remove(deps, token, item.id);
    for (let i = 0; i < 6 && gone.status !== 204; i++) {
      refused(gone, 500, "cleanup_pending");
      gone = await remove(deps, token, item.id);
    }
    expect(gone.status).toBe(204);
    expect(await deps.db.all("SELECT id FROM media")).toEqual([]);
    // Every address is claimed and its file removed; its row counts only until no late write can land
    // (as any removed address does), and the addresses' own clean-up then takes it.
    expect(await deps.db.all("SELECT id FROM direct_put WHERE removed_at IS NULL AND landed_at IS NULL")).toEqual([]);
    now += LATE_LANDING_MS + 300_000;
    site.setNow(now);
    await sweepDirect(deps, { limit: 50 });
    expect((await usage(deps, token)).used_bytes).toBe(0);
  });

  it("a clip's replacement parts written straight to storage are swapped in, and the clean-up of the addresses never removes them", SLOW, async () => {
    const site = await makeDirectDeps();
    const { deps } = site;
    let now = Date.now();
    site.setNow(now);
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, GIF);
    const started = await replace(deps, token, item.id, fileFields(MP4));
    expect(started.status).toBe(201);
    const rid = started.json.id as string;
    const file = fileOf(MP4, 3);
    for (let n = 0; n < started.json.parts; n++) {
      const bytes = partOf(file, n);
      const address = await send(deps, "POST", `/api/v1/media/${rid}/parts/${n}/address`, { token, body: JSON.stringify({ bytes: bytes.byteLength, sha256: await sha256Hex(bytes) }), headers: JSON_HEADERS });
      expect(address.status, address.text).toBe(200);
      expect((await site.sendPut(address.json.url, address.json.headers, bytes)).status).toBe(200);
      const landed = await send(deps, "POST", `/api/v1/media/${rid}/parts/${n}/landed`, { token, body: JSON.stringify({ address_id: address.json.address_id }), headers: JSON_HEADERS });
      expect(landed.status, landed.text).toBe(204);
    }
    expect((await commit(deps, token, rid)).status).toBe(200);
    expect((await send(deps, "GET", `/r/${item.link}.mp4`)).bytes).toEqual(file);
    // Long after: the addresses' clean-up runs, and the item still serves every byte.
    now += LATE_LANDING_MS + 60_000;
    site.setNow(now);
    await sweepDirect(deps, { limit: 50 });
    expect((await send(deps, "GET", `/r/${item.link}.mp4`)).bytes).toEqual(file);
    expect((await send(deps, "GET", `/r/${item.link}.gif`)).bytes).toEqual(file);
  });
});

describe("on a database migration 0041 has not reached", () => {
  it("items go on as before, and a replace is refused with nothing made", async () => {
    const { deps } = await makeDepsBefore((name) => name < "0041");
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE, { preview: png(64, 48, 800, 1) });
    expect((await get(deps, token, item.id)).json).toMatchObject({ id: item.id, state: "online", has_preview: true, last_replace: null });
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(item.file);
    expect((await send(deps, "GET", `/api/v1/media/${item.id}/preview`, { token })).status).toBe(200);
    expect((await list(deps, token, "image")).json.items).toHaveLength(1);
    refused(await replace(deps, token, item.id, fileFields(NEW_IMAGE)), 409, "replace_unavailable");
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n).toBe(1);
    expect((await remove(deps, token, item.id)).status).toBe(204);
  });
});

describe("after review: what a replace must never do", () => {
  /** Runs `between` once, right after the first batch of `deps` whose statements match `match`. */
  function onceAfterBatch(deps: Deps, match: (sql: string) => boolean, between: () => Promise<unknown>): void {
    const db = deps.db;
    const batch = db.batch.bind(db);
    let armed = true;
    db.batch = (async (stmts: Parameters<typeof batch>[0]) => {
      const out = await batch(stmts);
      if (armed && stmts.some((st) => match(st.sql))) {
        armed = false;
        await between();
      }
      return out;
    }) as typeof db.batch;
  }
  const storesClaim = (sql: string) => sql.includes("SET stored_at = ?, current = 1");

  for (const what of ["part", "preview"] as const) {
    it(`a ${what} sent again while the commit swaps is the item's file afterwards, never removed by its own clean-up`, async () => {
      const { deps, draftKeys } = await makeDeps();
      const { token } = await seedWorkspace(deps, "Acme");
      const item = await share(deps, token, IMAGE);
      const { rid } = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: png(64, 48, 800, 1) });
      // The commit lands between the send's batch (its claim stored and current) and its read back.
      onceAfterBatch(deps, storesClaim, async () => expect((await commit(deps, token, rid)).status).toBe(200));
      const again = what === "part" ? fileOf(NEW_IMAGE, 8) : png(64, 48, 900, 8);
      const sent = what === "part" ? await putPart(deps, token, rid, 0, again) : await putPreview(deps, token, rid, again);
      expect(sent.status, sent.text).toBe(204);
      const served = await send(deps, "GET", what === "part" ? `/i/${item.link}.jpg` : `/i/${item.link}/preview`);
      expect(served.status).toBe(200);
      expect(served.bytes).toEqual(again);
      expect(await orphans(deps, draftKeys)).toEqual([]);
      const files = await onlineItemFiles(deps, item.link);
      for (const key of [...files!.parts, files!.preview!.key]) expect(await mKeys(draftKeys)).toContain(key);
    });
  }

  it("two replaces committing together: the one overtaken still answers the item it swapped into, and the last one is served", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const one = await sendReplace(deps, token, item.id, NEW_IMAGE, { fill: 1 });
    const two = await sendReplace(deps, token, item.id, IMAGE, { fill: 2 });
    // The second commit lands right after the first one's swap, before the first one looks at what it did.
    onceAfterBatch(deps, (sql) => sql.includes("SET (content_type"), async () => expect((await commit(deps, token, two.rid)).status).toBe(200));
    const first = await commit(deps, token, one.rid);
    expect([first.status, first.json.id]).toEqual([200, item.id]);
    expect((await send(deps, "GET", `/i/${item.link}.png`)).bytes).toEqual(two.file);
    expect((await commit(deps, token, two.rid)).json.id).toBe(item.id);
    expect((await commit(deps, token, one.rid)).json).toEqual(NO_ITEM);
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });

  it("one request never mixes the old file's fields with the new file's parts: the serving lookup answers nothing rather than a mix", async () => {
    const { deps } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const { rid, file } = await sendReplace(deps, token, item.id, NEW_IMAGE);
    const db = deps.db;
    const first = db.first.bind(db);
    let armed = true;
    db.first = (async (sql: string, params?: unknown[]) => {
      const out = await first(sql, params as never);
      if (armed && sql.includes("m.online_at, m.workspace_id")) {
        armed = false;
        expect((await commit(deps, token, rid)).status).toBe(200);
      }
      return out;
    }) as typeof db.first;
    const mixed = await onlineItemFiles(deps, item.link);
    expect(mixed === null || (mixed.contentType === "image/png" && mixed.bytes === IMAGE.bytes)).toBe(true);
    expect(mixed).toBeNull();
    const now = await onlineItemFiles(deps, item.link);
    expect(now).toMatchObject({ contentType: "image/jpeg", bytes: NEW_IMAGE.bytes });
    expect((await send(deps, "GET", `/i/${item.link}.jpg`)).bytes).toEqual(file);
  });

  it("the old files' removal that fails once is finished by the next request of the workspace, and by the scheduled pass with no request at all", async () => {
    const { deps, draftKeys } = await makeDeps();
    const clock = clockOn(deps);
    const { token } = await seedWorkspace(deps, "Acme");
    const one = await share(deps, token, IMAGE);
    const two = await share(deps, token, IMAGE, { fill: 2 });
    const oldOf = async (id: string) => (await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${id}/`));
    const oldOne = await oldOf(one.id);
    const oldTwo = await oldOf(two.id);
    for (const it of [one, two]) {
      const { rid } = await sendReplace(deps, token, it.id, NEW_IMAGE);
      expect((await commit(deps, token, rid)).status).toBe(200);
    }
    clock.pass(SWAP_GRACE_MS + 1);
    const del = deps.drafts.delete.bind(deps.drafts);
    let fail = 1;
    deps.drafts.delete = async (keys) => {
      if (fail > 0) {
        fail -= 1;
        throw new Error("the store failed");
      }
      return del(keys);
    };
    // The first request's removal fails: nothing is lost, the files stay named and counted.
    expect((await list(deps, token, "image")).status).toBe(200);
    expect((await mKeys(draftKeys)).filter((k) => oldOne.includes(k) || oldTwo.includes(k)).length).toBeGreaterThan(0);
    expect(await orphans(deps, draftKeys)).toEqual([]);
    // The next one finishes at least one item; a read of an item is such a request too.
    expect((await get(deps, token, one.id)).status).toBe(200);
    // And the scheduled pass finishes the rest, with no request of the workspace.
    await scheduledParts(deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, () => {}, () => {}).storage();
    const keys = await mKeys(draftKeys);
    for (const k of [...oldOne, ...oldTwo]) expect(keys).not.toContain(k);
    expect(await orphans(deps, draftKeys)).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(2 * NEW_IMAGE.bytes);
  });

  it("the scheduled pass removes an abandoned replace of a workspace that never comes back", async () => {
    const { deps, draftKeys } = await makeDeps();
    const clock = clockOn(deps);
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const { rid } = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: png(64, 48, 800, 1) });
    clock.pass(MEDIA_MAX_AGE_MS + 1);
    await scheduledParts(deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, () => {}, () => {}).storage();
    expect(await deps.db.first("SELECT count(*) AS n FROM media WHERE id = ?", [rid])).toEqual({ n: 0 });
    expect((await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${rid}/`))).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(IMAGE.bytes);
  });

  it("a delete answers 204 only when every replace of the item is gone, else cleanup_pending until a repeat finishes; the usage holds nothing after the 204", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token, workspaceId } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    for (let i = 0; i < MAX_OPEN_REPLACES; i++) await sendReplace(deps, token, item.id, NEW_IMAGE, { fill: i });
    // More replaces than one request removes: closing ones left by an earlier cut-off delete.
    for (let i = 0; i < 12; i++) {
      await deps.db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, state, created_at, replaces) VALUES (?, ?, ?, 'image', 'image/png', 1000, 1, 5, 5, 'closing', ?, ?)", [newId("med"), workspaceId, newLinkId(), deps.now(), item.id]);
    }
    const first = await remove(deps, token, item.id);
    refused(first, 500, "cleanup_pending");
    expect((await get(deps, token, item.id)).json).toEqual(NO_ITEM);
    expect((await send(deps, "GET", `/i/${item.link}`)).status).toBe(404);
    let last = first;
    for (let i = 0; i < 5 && last.status !== 204; i++) last = await remove(deps, token, item.id);
    expect(last.status).toBe(204);
    expect(await deps.db.all("SELECT id FROM media")).toEqual([]);
    expect(await mKeys(draftKeys)).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(0);
  });

  it("a delete racing a replace started at the same moment never answers 204 with a replace left counted", async () => {
    const { deps, draftKeys } = await makeDeps();
    const { token } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    // The replace starts right after the delete read the item (and found no replace), before it closes it.
    const db = deps.db;
    const first = db.first.bind(db);
    let armed = true;
    let started: Call | null = null;
    db.first = (async (sql: string, params?: unknown[]) => {
      const out = await first(sql, params as never);
      if (armed && sql.includes("AS replaces FROM media WHERE id = ?")) {
        armed = false;
        started = await replace(deps, token, item.id, fileFields(NEW_IMAGE));
      }
      return out;
    }) as typeof db.first;
    const gone = await remove(deps, token, item.id);
    expect(started!.status).toBe(201);
    expect(gone.status).toBe(204);
    expect(await deps.db.all("SELECT id FROM media")).toEqual([]);
    expect(await mKeys(draftKeys)).toEqual([]);
    expect((await usage(deps, token)).used_bytes).toBe(0);
  });

  it("a replace's parts and previews are counted apart from new items', so a bulk replace is not held up by them", async () => {
    const { deps } = await makeDeps();
    const now = 1_800_000_000_000;
    deps.now = () => now;
    const { token, workspaceId } = await seedWorkspace(deps, "Acme");
    const item = await share(deps, token, IMAGE);
    const key = await workspaceKey(workspaceId);
    for (const limit of [LIMITS_MEDIA.part, LIMITS_MEDIA.preview]) {
      await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [limit.bucket, key, now - (now % limit.windowMs), limit.most]);
    }
    const fresh = (await create(deps, token, IMAGE)).json.id as string;
    refused(await putPart(deps, token, fresh, 0, fileOf(IMAGE, 1)), 429, "too_many_items");
    const { rid } = await sendReplace(deps, token, item.id, NEW_IMAGE, { preview: png(64, 48, 800, 1) });
    expect((await commit(deps, token, rid)).status).toBe(200);
    expect(LIMITS_MEDIA.replacePart.most).toBeGreaterThanOrEqual(LIMITS_MEDIA.replace.most * Math.ceil(50 * 1024 * 1024 / PART_BYTES));
    expect(LIMITS_MEDIA.replacePreview.most).toBeGreaterThanOrEqual(LIMITS_MEDIA.replace.most);
    // At their own limit, a replace's parts are refused alike.
    await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [LIMITS_MEDIA.replacePart.bucket, key, now - (now % LIMITS_MEDIA.replacePart.windowMs), LIMITS_MEDIA.replacePart.most]);
    const next = (await replace(deps, token, item.id, fileFields(IMAGE))).json.id as string;
    refused(await putPart(deps, token, next, 0, fileOf(IMAGE, 2)), 429, "too_many_items");
  });

  it("the scheduled pass is fair: an item whose clean-up keeps failing never holds up the others, and closing items left behind are removed", async () => {
    const { deps, draftKeys } = await makeDeps();
    const clock = clockOn(deps);
    const { token, workspaceId } = await seedWorkspace(deps, "Acme");
    const items = [];
    for (let i = 0; i < 6; i++) items.push(await share(deps, token, IMAGE, { fill: i }));
    const old = new Map<string, string[]>();
    for (const it of items) {
      old.set(it.id, (await mKeys(draftKeys)).filter((k) => k.startsWith(`m/${it.id}/`)));
      const { rid } = await sendReplace(deps, token, it.id, NEW_IMAGE, { fill: 9 });
      expect((await commit(deps, token, rid)).status).toBe(200);
    }
    // A closing item whose delete was never sent again, with no file left.
    const orphanRow = newId("med");
    await deps.db.run("INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, state, created_at) VALUES (?, ?, ?, 'image', 'image/png', 700, 1, 5, 5, 'closing', ?)", [orphanRow, workspaceId, newLinkId(), deps.now()]);
    clock.pass(SWAP_GRACE_MS + 1);
    // The first four items' old files (as many as one pass takes on) can never be removed: the store refuses them.
    const stuck = items.slice(0, 4).flatMap((it) => old.get(it.id)!);
    const del = deps.drafts.delete.bind(deps.drafts);
    deps.drafts.delete = async (keys) => {
      if (keys.some((k) => stuck.includes(k))) throw new Error("the store failed");
      return del(keys);
    };
    const pass = () => scheduledParts(deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, () => {}, () => {}).storage();
    await pass();
    const keys = await mKeys(draftKeys);
    for (const it of items.slice(4)) for (const k of old.get(it.id)!) expect(keys).not.toContain(k);
    for (const k of stuck) expect(keys).toContain(k);
    expect(await deps.db.first("SELECT count(*) AS n FROM media WHERE id = ?", [orphanRow])).toEqual({ n: 0 });
    expect(await orphans(deps, draftKeys)).toEqual([]);
  });

  it("restricting an item at the moment a large replace commits never leaves it restricted with more parts than it can serve", async () => {
    const { deps } = await makeDeps({ mediaClipMaxBytes: 38 * PART_BYTES, siteHost: "tours.example.com" });
    const a = await seedAccount(deps, { admin: true });
    const s = await accountSession(deps, a.userId);
    const clip = await share(deps, a.token, GIF);
    const big = await replace(deps, a.token, clip.id, { ...fileFields(MP4), bytes: 36 * PART_BYTES });
    const rid = big.json.id as string;
    for (let n = 0; n < 36; n++) {
      await deps.db.run("INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, ?, NULL, ?, ?, ?, 1)", [rid, n, newId("med").slice(4), PART_BYTES, deps.now(), deps.now()]);
    }
    // The commit lands between the access change's read and its statement.
    const db = deps.db;
    const all = db.first.bind(db);
    let armed = true;
    db.first = (async (sql: string, params?: unknown[]) => {
      const out = await all(sql, params as never);
      if (armed && sql.includes("SELECT m.id, m.access, m.parts")) {
        armed = false;
        expect((await commit(deps, a.token, rid)).status).toBe(200);
      }
      return out;
    }) as typeof db.first;
    const changed = await send(deps, "PUT", `/api/v1/media/${clip.id}/access`, {
      headers: { ...JSON_HEADERS, cookie: s.cookie, "x-csrf-token": s.csrf, origin: "https://tours.example.com", "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ access: "me" }),
    });
    expect(changed.status).toBe(409);
    expect(changed.json.error).toBe("too_large_to_restrict");
    expect((await get(deps, a.token, clip.id)).json).toMatchObject({ access: "public", content_type: "video/mp4" });
  });

  it("a replace is no item on the other routes: no access, no link or path, not in the largest list (still counted in the totals)", async () => {
    const { deps } = await makeDeps();
    const a = await seedAccount(deps, { admin: true });
    const s = await accountSession(deps, a.userId);
    const item = await share(deps, a.token, IMAGE);
    const { rid } = await sendReplace(deps, a.token, item.id, NEW_IMAGE);
    const headers = { ...JSON_HEADERS, cookie: s.cookie, "x-csrf-token": s.csrf, origin: "https://tours.example.com", "sec-fetch-site": "same-origin" };
    expect((await send(deps, "GET", `/api/v1/media/${rid}/access`, { token: a.token })).json).toEqual(NO_ITEM);
    expect((await send(deps, "PUT", `/api/v1/media/${rid}/access`, { headers, body: JSON.stringify({ access: "me" }) })).json).toEqual(NO_ITEM);
    const read = (await get(deps, a.token, rid)).json;
    expect(read).toMatchObject({ id: rid, state: "uploading", replaces: item.id });
    expect(Object.hasOwn(read, "link")).toBe(false);
    expect(Object.hasOwn(read, "path")).toBe(false);
    const largest = (await send(deps, "GET", "/api/v1/usage/largest", { token: a.token })).json.largest as Json[];
    expect(largest.map((e) => e.id)).toEqual([item.id]);
    expect((await usage(deps, a.token)).used_bytes).toBe(IMAGE.bytes + NEW_IMAGE.bytes);
  });
});
