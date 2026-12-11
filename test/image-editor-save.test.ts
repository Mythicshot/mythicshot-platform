// What the image editor's Save does on the server (card I1), on both targets: the page reads the image
// through the signed-in file route and replaces its file with the session's own requests (the media
// replace routes, src/media.ts), as src/clip/upload.ts sends them. Held here for an image, as a page
// sends it:
// - the read: a session of the image's own workspace only, refused for a disabled account, an account
//   being removed and a workspace without a paid plan (editor_not_in_plan) as the tour and clip editors
//   are, and never kept by a cache;
// - the replace: the anti-forgery header and the page's own origin needed; the new file checked from
//   its own bytes (an image of the declared type and size, within the site's limit and the storage
//   allowance), the trial stamp's rule kept;
// - the takedown rule: from the commit no address answers the old bytes (the file route, the public
//   file under either extension, the download, the preview), the link stays the same, and after the
//   swap's grace the old objects are deleted from storage by the existing path; for a picture whose
//   hidden part changed (an obfuscated save) exactly the same;
// - nothing left behind by a save that stops: a replace given up is deleted, its objects with it.
// The cross-workspace rows are in test/isolation.test.ts with every other route's.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { PART_BYTES, SWAP_GRACE_MS, readCommitBytes } from "../src/media.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { ORIGIN, jpeg, png, send, type Call } from "./bundle.ts";
import { BILLING_ALL, withBilling } from "./fake-stripe.ts";

const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const JSON_HEADERS = { "content-type": "application/json" };
const NO_ITEM = '{"error":"not_found","detail":"no such item"}';

type Session = { cookie: string; csrf: string };

async function sessionOf(deps: Deps, userId: string): Promise<Session> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), FIREFOX, null);
  return { cookie: `${SESSION_COOKIE}=${made!.secret}`, csrf: await csrfFor(made!.secret) };
}

/** The headers the dashboard's request helper sends with a change. */
const page = (s: Session) => ({ cookie: s.cookie, "x-csrf-token": s.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin" });

/** A request as the page sends it: the session, the anti-forgery header, the page's origin. */
const asPage = (deps: Deps, s: Session, method: string, path: string, body?: unknown) =>
  send(deps, method, path, { headers: { ...page(s), ...(body === undefined || body instanceof Uint8Array ? {} : JSON_HEADERS) }, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? (body as NonNullable<RequestInit["body"]>) : JSON.stringify(body) }) });

/** Shares an image with the workspace's token, as the Windows app does; its id, link id and file. */
async function share(deps: Deps, token: string, opts: { fill?: number; title?: string; preview?: boolean } = {}): Promise<{ id: string; link: string; file: Uint8Array }> {
  const file = png(800, 500, 9000, opts.fill ?? 1);
  const made = await send(deps, "POST", "/api/v1/media", { token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: 800, height: 500, title: opts.title ?? "Customers table" }), headers: JSON_HEADERS });
  expect(made.status, made.text).toBe(201);
  const id = made.json.id as string;
  expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
  if (opts.preview === true) expect((await send(deps, "PUT", `/api/v1/media/${id}/preview`, { token, body: png(256, 160, 2000, 3) as NonNullable<RequestInit["body"]> })).status).toBe(204);
  const done = await send(deps, "POST", `/api/v1/media/${id}/commit`, { token });
  expect(done.status, done.text).toBe(200);
  return { id, link: done.json.link_id as string, file };
}

/** The page's Save, "Replace this image": the replace, its part, an optional preview, the commit, the item read back. */
async function savePicture(deps: Deps, s: Session, id: string, file: Uint8Array, type: "image/png" | "image/jpeg", preview?: Uint8Array, opts: { ifLastReplace?: string | null } = {}): Promise<{ rid: string; commit: Call }> {
  const started = await asPage(deps, s, "POST", `/api/v1/media/${id}/replace`, { content_type: type, bytes: file.length, width: 800, height: 500, stamped: false });
  expect(started.status, started.text).toBe(201);
  const rid = started.json.id as string;
  for (let n = 0; n * PART_BYTES < file.length; n++) expect((await asPage(deps, s, "PUT", `/api/v1/media/${rid}/parts/${n}`, file.slice(n * PART_BYTES, (n + 1) * PART_BYTES))).status).toBe(204);
  if (preview !== undefined) expect((await asPage(deps, s, "PUT", `/api/v1/media/${rid}/preview`, preview)).status).toBe(204);
  const commit = await asPage(deps, s, "POST", `/api/v1/media/${rid}/commit`, opts.ifLastReplace === undefined ? undefined : { if_last_replace: opts.ifLastReplace });
  return { rid, commit };
}

/** What every address of the image answers now: the file route (as the page reads it) and each public one. */
async function everyAddress(deps: Deps, s: Session, id: string, link: string): Promise<Record<string, Call>> {
  const out: Record<string, Call> = { file: await send(deps, "GET", `/api/v1/media/${id}/file`, { headers: { cookie: s.cookie } }) };
  for (const path of [`/i/${link}.png`, `/i/${link}.jpg`, `/i/${link}/download`, `/i/${link}/preview`, `/i/${link}`]) out[path] = await send(deps, "GET", path);
  return out;
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const mKeys = async (keys: () => Promise<string[]>, id: string) => (await keys()).filter((k) => k.startsWith(`m/${id}/`) || k.includes(`/${id}/`)).sort();

function clockOn(deps: Deps): { pass: (ms: number) => void } {
  let t = deps.now();
  deps.now = () => t;
  return { pass: (ms) => (t += ms) };
}

async function setup(config: Parameters<typeof makeDeps>[0] = {}) {
  const ctx = await makeDeps(config);
  await seedAccount(ctx.deps, { admin: true });
  const a = await seedAccount(ctx.deps);
  const b = await seedAccount(ctx.deps);
  return { ...ctx, a, b, sa: await sessionOf(ctx.deps, a.userId), sb: await sessionOf(ctx.deps, b.userId) };
}

describe("the image editor's read of the image", () => {
  it("answers a session of the image's workspace only, never cached, and the same no-item to anyone else", async () => {
    const { deps, a, b, sa, sb } = await setup();
    const mine = await share(deps, a.token);
    const r = await send(deps, "GET", `/api/v1/media/${mine.id}/file`, { headers: { cookie: sa.cookie } });
    expect([r.status, r.headers.get("cache-control"), r.headers.get("content-type"), same(r.bytes, mine.file)]).toEqual([200, "private, no-store", "image/png", true]);
    // Another workspace's session, the workspace's own token and no credential: no bytes.
    const theirs = await send(deps, "GET", `/api/v1/media/${mine.id}/file`, { headers: { cookie: sb.cookie } });
    expect([theirs.status, theirs.text]).toEqual([404, NO_ITEM]);
    expect((await send(deps, "GET", `/api/v1/media/${mine.id}/file`, { token: a.token })).status).toBe(401);
    expect((await send(deps, "GET", `/api/v1/media/${mine.id}/file`)).status).toBe(401);
    void b;
  });

  it("refuses a disabled account and an account being removed at the credential, and a workspace without a paid plan with editor_not_in_plan", async () => {
    const { deps, a, sa } = await setup();
    const mine = await share(deps, a.token);
    const read = () => send(deps, "GET", `/api/v1/media/${mine.id}/file`, { headers: { cookie: sa.cookie } });
    // No paid plan (a trial), and a workspace whose content was removed: the editors' one rule.
    withBilling(deps, BILLING_ALL);
    await deps.db.run("UPDATE workspace SET billing_trial = 1 WHERE id = ?", [a.workspaceId]);
    expect([(await read()).status, (await read()).json?.error]).toEqual([402, "editor_not_in_plan"]);
    // A workspace whose content the billing sweep removed (read-only, migration 0047) is refused the same way, as the tour and clip editors refuse it.
    await deps.db.run("UPDATE workspace SET content_removed_at = ? WHERE id = ?", [deps.now(), a.workspaceId]);
    expect((await read()).json?.error).toBe("editor_not_in_plan");
    await deps.db.run("UPDATE workspace SET billing_trial = 0, content_removed_at = NULL WHERE id = ?", [a.workspaceId]);
    expect((await read()).status).toBe(200);
    // Disabled (as an account is before its removal): the session is refused, and the replace too.
    await deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    expect((await read()).status).toBe(401);
    expect((await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 100, width: 800, height: 500 })).status).toBe(401);
  });
});

describe("the image editor's Save: replacing the image's file", () => {
  it("needs the anti-forgery header and the page's own origin, and changes nothing without them", async () => {
    const { deps, a, sa } = await setup();
    const mine = await share(deps, a.token);
    const body = JSON.stringify({ content_type: "image/png", bytes: 9000, width: 800, height: 500 });
    const { "x-csrf-token": _c, ...noCsrf } = page(sa);
    for (const headers of [noCsrf, { ...page(sa), "x-csrf-token": "0".repeat(64) }, { ...page(sa), origin: "https://evil.example.net" }, { ...page(sa), "sec-fetch-site": "cross-site" }]) {
      const r = await send(deps, "POST", `/api/v1/media/${mine.id}/replace`, { headers: { ...headers, ...JSON_HEADERS }, body });
      expect(r.status, JSON.stringify(headers)).toBe(403);
    }
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE replaces IS NOT NULL"))?.n).toBe(0);
  });

  it("checks the new file from its own bytes: an image of the declared type and size, within the site's limit and the allowance", async () => {
    const { deps, a, sa } = await setup();
    const mine = await share(deps, a.token);
    // Not an image type of this kind, and a size over the site's limit: refused before anything is made.
    expect((await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "video/mp4", bytes: 9000, width: 800, height: 500, duration_ms: 1000 })).status).toBe(400);
    const tooLarge = await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 11 * 1024 * 1024, width: 800, height: 500 });
    expect([tooLarge.status, tooLarge.json?.error]).toEqual([413, "media_too_large"]);
    // Bytes that are not the declared picture: the part is refused, and the image keeps its file.
    const started = await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 9000, width: 800, height: 500 });
    const rid = started.json.id as string;
    for (const bad of [jpeg(800, 500, 9000), png(640, 480, 9000), new TextEncoder().encode("<svg>".padEnd(9000, " "))]) {
      const r = await asPage(deps, sa, "PUT", `/api/v1/media/${rid}/parts/0`, bad);
      expect(r.status, r.text).toBe(400);
    }
    expect((await asPage(deps, sa, "POST", `/api/v1/media/${rid}/commit`)).status).toBe(409);
    expect(same((await send(deps, "GET", `/api/v1/media/${mine.id}/file`, { headers: { cookie: sa.cookie } })).bytes, mine.file)).toBe(true);
  });

  it("is held to the storage allowance: no room for the new file beside the old one is storage_full, and nothing is made", async () => {
    const { deps } = await makeDeps({ storageAllowanceBytes: 15_000 });
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const sa = await sessionOf(deps, a.userId);
    const mine = await share(deps, a.token);
    const full = await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 6001, width: 800, height: 500 });
    expect([full.status, full.json?.error]).toEqual([413, "storage_full"]);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n).toBe(1);
  });

  for (const obfuscated of [false, true]) {
    it(`${obfuscated ? "an obfuscated save" : "a save"}: the link stays, from the commit no address answers the old bytes, and after the grace the old objects are deleted`, async () => {
      const { deps, a, sa, draftKeys } = await setup();
      const clock = clockOn(deps);
      const mine = await share(deps, a.token, { preview: true });
      const before = await everyAddress(deps, sa, mine.id, mine.link);
      expect(same(before.file.bytes, mine.file) && same(before[`/i/${mine.link}.png`].bytes, mine.file)).toBe(true);
      const oldKeys = await mKeys(draftKeys, mine.id);
      expect(oldKeys.length).toBe(2);
      // The new picture, as the page makes it: the same size; an obfuscated one is a JPEG here, as when the PNG would not fit.
      const next = obfuscated ? jpeg(800, 500, 7000, 8) : png(800, 500, 8000, 6);
      const { rid, commit } = await savePicture(deps, sa, mine.id, next, obfuscated ? "image/jpeg" : "image/png", jpeg(512, 320, 3000, 2));
      expect(commit.status, commit.text).toBe(200);
      expect(commit.json).toMatchObject({ id: mine.id, link_id: mine.link, last_replace: rid });
      // The page's own check that the save landed: the item names this replace as its last.
      const item = (await asPage(deps, sa, "GET", `/api/v1/media/${mine.id}`)).json;
      expect([item.last_replace, item.link_id, item.title, item.content_type]).toEqual([rid, mine.link, "Customers table", obfuscated ? "image/jpeg" : "image/png"]);
      // At once, before any clean-up: every address answers the new file or nothing, never a byte of the old one.
      const after = await everyAddress(deps, sa, mine.id, mine.link);
      expect(same(after.file.bytes, next)).toBe(true);
      expect(same(after[`/i/${mine.link}.png`].bytes, next)).toBe(true);
      expect(same(after[`/i/${mine.link}.jpg`].bytes, next)).toBe(true);
      expect(same(after[`/i/${mine.link}/download`].bytes, next)).toBe(true);
      for (const [where, r] of Object.entries(after)) {
        expect(same(r.bytes, mine.file), where).toBe(false);
        expect(Buffer.from(r.bytes).includes(Buffer.from(mine.file.subarray(100, 4000))), where).toBe(false);
        expect(same(r.bytes, before[`/i/${mine.link}/preview`].bytes), `${where}: the old preview`).toBe(false);
      }
      // The public file is answered no-cache with a new ETag, so a browser's copy of the old one is never used again.
      expect(after[`/i/${mine.link}.png`].headers.get("cache-control")).toBe("no-cache");
      expect(after[`/i/${mine.link}.png`].headers.get("etag")).not.toBe(before[`/i/${mine.link}.png`].headers.get("etag"));
      const revalidated = await send(deps, "GET", `/i/${mine.link}.png`, { headers: { "if-none-match": before[`/i/${mine.link}.png`].headers.get("etag")! } });
      expect([revalidated.status, same(revalidated.bytes, next)]).toEqual([200, true]);
      // The old objects: kept only for the swap's grace, served by no address meanwhile, then deleted by the workspace's next request.
      expect(await draftKeys()).toEqual(expect.arrayContaining(oldKeys));
      clock.pass(SWAP_GRACE_MS + 1);
      expect((await asPage(deps, sa, "GET", "/api/v1/media?kind=image")).status).toBe(200);
      const left = await draftKeys();
      for (const k of oldKeys) expect(left, k).not.toContain(k);
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media_object WHERE media_id = ? AND current = 0", [mine.id]))?.n).toBe(0);
    });
  }

  it("a save that stops before its commit leaves nothing: the replace it made is deleted with its objects", async () => {
    const { deps, a, sa, draftKeys } = await setup();
    const mine = await share(deps, a.token);
    const started = await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 8000, width: 800, height: 500 });
    const rid = started.json.id as string;
    expect((await asPage(deps, sa, "PUT", `/api/v1/media/${rid}/parts/0`, png(800, 500, 8000, 4))).status).toBe(204);
    expect((await draftKeys()).some((k) => k.includes(rid))).toBe(true);
    // What src/clip/upload.ts sends when a save stops (a refusal, a lost connection), and the page when its tab closes.
    expect((await asPage(deps, sa, "DELETE", `/api/v1/media/${rid}`)).status).toBe(204);
    expect((await draftKeys()).some((k) => k.includes(rid))).toBe(false);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE id = ?", [rid]))?.n).toBe(0);
    expect(same((await send(deps, "GET", `/i/${mine.link}.png`)).bytes, mine.file)).toBe(true);
  });

  it("another workspace's session can neither replace the image nor read it, before or after a save", async () => {
    const { deps, a, sa, sb } = await setup();
    const mine = await share(deps, a.token);
    const r = await asPage(deps, sb, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 8000, width: 800, height: 500 });
    expect([r.status, r.text]).toEqual([404, NO_ITEM]);
    const { rid, commit } = await savePicture(deps, sa, mine.id, png(800, 500, 8000, 6), "image/png");
    expect(commit.status).toBe(200);
    for (const id of [mine.id, rid]) expect((await send(deps, "GET", `/api/v1/media/${id}/file`, { headers: { cookie: sb.cookie } })).text, id).toBe(NO_ITEM);
    expect((await asPage(deps, sb, "POST", `/api/v1/media/${rid}/commit`)).text).toBe(NO_ITEM);
    // With a precondition too, another workspace's open replace answers exactly as one that never existed.
    const open = await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 8000, width: 800, height: 500 });
    const seen = new Set<string>();
    for (const target of [open.json.id as string, `med_${"0".repeat(24)}`]) {
      const r = await asPage(deps, sb, "POST", `/api/v1/media/${target}/commit`, { if_last_replace: rid });
      expect([r.status, r.text], target).toEqual([404, NO_ITEM]);
      seen.add(JSON.stringify([r.status, r.text, [...r.headers.entries()].sort()]));
    }
    expect(seen.size).toBe(1);
  });

  it("a stale editor cannot undo a hide: a save from the version it opened gets 409 changed once another save landed, and changes nothing", async () => {
    const { deps, a, sa, draftKeys } = await setup();
    const mine = await share(deps, a.token);
    // Two editors open the image at the same version: never replaced yet.
    const opened = (await asPage(deps, sa, "GET", `/api/v1/media/${mine.id}`)).json.last_replace;
    expect(opened).toBeNull();
    const second = await sessionOf(deps, a.userId);
    // The first saves an obfuscated picture, from that version.
    const hidden = jpeg(800, 500, 7000, 8);
    const first = await savePicture(deps, sa, mine.id, hidden, "image/jpeg", undefined, { ifLastReplace: opened });
    expect(first.commit.status, first.commit.text).toBe(200);
    // The second, still showing the original, saves from the version it opened: refused, and the public file stays the obfuscated one.
    const stale = await savePicture(deps, second, mine.id, png(800, 500, 9000, 1), "image/png", undefined, { ifLastReplace: opened });
    expect([stale.commit.status, stale.commit.json?.error]).toEqual([409, "changed"]);
    const pub = await send(deps, "GET", `/i/${mine.link}.png`);
    expect([pub.status, pub.bytes.length, same(pub.bytes, hidden)], pub.text.slice(0, 200)).toEqual([200, hidden.length, true]);
    expect((await asPage(deps, sa, "GET", `/api/v1/media/${mine.id}`)).json.last_replace).toBe(first.rid);
    // It stays open until its sender gives it up (as src/clip/upload.ts does), and then nothing of it is left.
    expect((await asPage(deps, second, "DELETE", `/api/v1/media/${stale.rid}`)).status).toBe(204);
    expect((await draftKeys()).some((k) => k.includes(stale.rid))).toBe(false);
    // From the current version, a save is taken; a version that is no replace of this item never matches.
    const fresh = await savePicture(deps, second, mine.id, png(800, 500, 9000, 2), "image/png", undefined, { ifLastReplace: first.rid });
    expect(fresh.commit.status).toBe(200);
    const wrong = await savePicture(deps, sa, mine.id, png(800, 500, 9000, 3), "image/png", undefined, { ifLastReplace: `med_${"0".repeat(24)}` });
    expect([wrong.commit.status, wrong.commit.json?.error]).toEqual([409, "changed"]);
    // Without the field a commit is as before (existing API clients: other fields, or a body that is no JSON object, are ignored),
    // and a malformed if_last_replace is refused before anything changes.
    // Each body goes to a replace with no part sent yet, so every one gets the same fixed answer and none swaps the file.
    const empty = await asPage(deps, sa, "POST", `/api/v1/media/${mine.id}/replace`, { content_type: "image/png", bytes: 1000, width: 800, height: 500, stamped: false });
    expect(empty.status, empty.text).toBe(201);
    for (const body of ["not json", "[1]", JSON.stringify({ access: "public" }), "x".repeat(70_000)]) {
      const r = await send(deps, "POST", `/api/v1/media/${empty.json.id}/commit`, { headers: { ...page(sa), "content-type": "application/json" }, body });
      expect([r.status, r.json?.error], body.slice(0, 20)).toEqual([409, "incomplete"]);
    }
    // A body that names if_last_replace within its first 64 KiB but cannot be honoured is refused: the precondition is never dropped silently.
    for (const body of ['{"if_last_replace":', '["if_last_replace"]', '"if_last_replace"', JSON.stringify({ if_last_replace: first.rid, pad: "x".repeat(70_000) })]) {
      const r = await send(deps, "POST", `/api/v1/media/${empty.json.id}/commit`, { headers: { ...page(sa), "content-type": "application/json" }, body });
      expect([r.status, r.json?.error], body.slice(0, 20)).toEqual([400, "bad_request"]);
    }
    // Named only past the first 64 KiB: that part is never read, so the body is ignored as any other.
    const late = await send(deps, "POST", `/api/v1/media/${empty.json.id}/commit`, { headers: { ...page(sa), "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(70_000), if_last_replace: first.rid }) });
    expect([late.status, late.json?.error]).toEqual([409, "incomplete"]);
    expect((await asPage(deps, sa, "DELETE", `/api/v1/media/${empty.json.id}`)).status).toBe(204);
    const bad = await asPage(deps, sa, "POST", `/api/v1/media/${wrong.rid}/commit`, { if_last_replace: "nonsense" });
    expect([bad.status, bad.json?.error]).toEqual([400, "bad_request"]);
    const plain = await asPage(deps, sa, "POST", `/api/v1/media/${wrong.rid}/commit`);
    expect(plain.status).toBe(200);
  });

  it("a commit body is never read past its first 64 KiB and the few bytes that finish a name begun there: an endless body is cancelled", async () => {
    for (const named of [false, true]) {
      let pulled = 0;
      let cancelled = false;
      const piece = new TextEncoder().encode("x".repeat(4096));
      const head = new TextEncoder().encode(named ? '{"if_last_replace":"' : '{"pad":"');
      let first = true;
      const endless = new ReadableStream<Uint8Array>({
        pull(ctl) {
          const chunk = first ? head : piece;
          first = false;
          pulled += chunk.byteLength;
          ctl.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const req = new Request("http://x/commit", { method: "POST", body: endless, duplex: "half" } as RequestInit);
      const read = await readCommitBytes(req);
      expect(read, String(named)).toEqual({ over: true, names: named });
      expect(cancelled).toBe(true);
      // At most the cap, the name's few bytes and the one piece that crossed them (the stream may be asked once ahead).
      expect(pulled).toBeLessThanOrEqual(65_536 + 14 + 2 * piece.byteLength);
    }
  });

  it("a new image made from an image whose access was narrowed meanwhile is made for its owner alone, as the page asks from the item's current access", async () => {
    // A site with an address, so it can mail viewer links and restrict items.
    const { deps, a, sa } = await setup({ siteHost: "tours.example.com" });
    const mine = await share(deps, a.token);
    // The page opened it public; it was made restricted since. Before "Save as a new image" the page reads the item again.
    expect((await asPage(deps, sa, "PUT", `/api/v1/media/${mine.id}/access`, { access: "me", viewers: [] })).status).toBe(200);
    const now = (await asPage(deps, sa, "GET", `/api/v1/media/${mine.id}`)).json;
    expect(now.access).toBe("me");
    const file = png(800, 500, 8000, 6);
    const made = await asPage(deps, sa, "POST", "/api/v1/media", { kind: "image", content_type: "image/png", bytes: file.length, width: 800, height: 500, title: now.title, ...(now.access === "public" ? {} : { access: "me", viewers: [] }) });
    expect(made.status, made.text).toBe(201);
    expect((await asPage(deps, sa, "PUT", `/api/v1/media/${made.json.id}/parts/0`, file)).status).toBe(204);
    expect((await asPage(deps, sa, "POST", `/api/v1/media/${made.json.id}/commit`)).status).toBe(200);
    expect((await asPage(deps, sa, "GET", `/api/v1/media/${made.json.id}`)).json.access).toBe("me");
  });
});
