// A publish that keeps unchanged pictures (src/publish.ts, migration 0040), the review's cases on
// both targets: a publish that keeps every picture records its job and commits in one batch, so no
// other request's housekeeping can drop it in between; a job whose copies are all marked survives
// housekeeping; a live picture whose file is gone is copied again by the next publish once a
// picture route has found it missing (public and restricted); a replace keeps a hash a late resend
// made unknown unknown; every call of a publish on a database before 0040 stays in the call
// budget; and an unpublish between the last copy and the commit leaves nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import type { Deps } from "../src/ports.ts";
import { copyOne, housekeeping, type Snapshot } from "../src/publish.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { VIEWER_CODE_MS } from "../src/viewers.ts";
import { hashToken, newId } from "../src/auth.ts";
import { clone, commit, createUpload, fixtures, putStep, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";

const SLOW = { timeout: 300_000 };
const JSON_HEADERS = { "content-type": "application/json" };
const T0 = 1_800_000_000_000;
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";

afterEach(() => vi.restoreAllMocks());

type Made = Awaited<ReturnType<typeof makeDeps>>;
type Account = Awaited<ReturnType<typeof seedAccount>>;
type Site = Made & { a: Account };

async function site(made?: Made): Promise<Site> {
  const ctx = made ?? (await makeDeps({ retiredGraceMs: 0 }));
  let now = T0;
  ctx.deps.now = () => now++;
  const a = await seedAccount(ctx.deps, { admin: true });
  return { ...ctx, a };
}

function manifestOf(pics: number[], title: string): Json {
  const m = clone(fixtures.v2 as Json);
  m.title = title;
  m.cover = null;
  const base = m.steps[1];
  m.steps = pics.map((_, i) => ({ ...clone(base), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120, caption: `Step ${i + 1}` }));
  return m;
}
const picture = (m: Json, i: number, pic: number) => stepImage(m.steps[i], pic);
type Target = { tour_id: string; chapter_id: string };

async function uploadPics(deps: Deps, token: string, pics: number[], title = "Tour"): Promise<Target> {
  const m = manifestOf(pics, title);
  const created = await createUpload(deps, token, m);
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${created.text}`);
  for (let i = 0; i < pics.length; i++) expect((await putStep(deps, token, created.json.upload_id, i + 1, picture(m, i, pics[i]))).status).toBe(204);
  const done = await commit(deps, token, created.json.upload_id);
  if (done.status !== 201) throw new Error(`commit failed: ${done.status} ${done.text}`);
  return done.json;
}

/** Creates a replace of the chapter with these pictures and sends those the site lacks; does not commit. */
async function sendReplace(deps: Deps, token: string, t: Target, pics: number[]): Promise<{ id: string; have: number[] }> {
  const manifest = manifestOf(pics, "Tour");
  const hashes = await Promise.all(pics.map((p, i) => sha256Hex(picture(manifest, i, p))));
  const created = await send(deps, "POST", "/api/v1/uploads", { token, headers: JSON_HEADERS, body: JSON.stringify({ manifest, target: { kind: "replace", ...t }, sha256: hashes }) });
  if (created.status !== 201) throw new Error(`replace failed: ${created.status} ${created.text}`);
  const have = created.json.have as number[];
  for (let i = 0; i < pics.length; i++) if (!have.includes(i + 1)) expect((await putStep(deps, token, created.json.upload_id, i + 1, picture(manifest, i, pics[i]))).status).toBe(204);
  return { id: created.json.upload_id, have };
}
async function replaceChapter(deps: Deps, token: string, t: Target, pics: number[]): Promise<void> {
  const { id } = await sendReplace(deps, token, t, pics);
  expect((await commit(deps, token, id)).status).toBe(201);
}

async function editCaption(deps: Deps, tourId: string, n: number, text: string): Promise<void> {
  await deps.db.batch([
    { sql: "UPDATE step SET caption = ? WHERE id = (SELECT id FROM step WHERE tour_id = ? ORDER BY position LIMIT 1 OFFSET ?)", params: [text, tourId, n] },
    { sql: "UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", params: [tourId] },
  ]);
}

const publish = (deps: Deps, token: string, tourId: string) => send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token });
const resume = (deps: Deps, token: string, tourId: string, publishId: string) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token, headers: JSON_HEADERS, body: JSON.stringify({ publish_id: publishId }) });
async function publishAll(deps: Deps, token: string, tourId: string): Promise<Call[]> {
  const calls = [await publish(deps, token, tourId)];
  while (calls[calls.length - 1].status === 202) {
    if (calls.length > 60) throw new Error("publish does not finish");
    calls.push(await resume(deps, token, tourId, calls[calls.length - 1].json.publish_id));
  }
  expect(calls[calls.length - 1].status, calls[calls.length - 1].text).toBe(200);
  return calls;
}

async function snapshotOf(deps: Deps, tourId: string): Promise<(Snapshot & { publish_id: string }) | null> {
  const row = await deps.db.first<{ data: string; publish_id: string }>("SELECT coalesce(private_data, data) AS data, publish_id FROM snapshot WHERE tour_id = ?", [tourId]);
  return row === null ? null : { ...(JSON.parse(row.data) as Snapshot), publish_id: row.publish_id };
}
const imagesOf = async (deps: Deps, tourId: string) => (await snapshotOf(deps, tourId))!.chapters.flatMap((c) => c.steps.map((s) => s.image));
const served = async (deps: Deps, key: string) => (await send(deps, "GET", `/${key}`)).status;
/**
 * The published files of both stores (`p/` public, `v/` private), sorted, less those a kept previous
 * version holds of its own (card W5, src/kept.ts: kept for 30 days, served by no address after the
 * grace; these tests remove some files on purpose, so a kept one may be missing). So a file is either live, retired, or a kept version's:
 * none is left that no row names.
 */
async function publishedFiles(s: Made): Promise<string[]> {
  const stored = [...(await s.publicKeys()), ...(await s.draftKeys()).filter((k) => k.startsWith("v/"))].sort();
  const own = await keptOwn(s.deps);
  return stored.filter((k) => !own.includes(k));
}
/** The files kept previous versions hold of their own: named by kept_object and by no live version. */
async function keptOwn(deps: Deps): Promise<string[]> {
  const rows = await deps.db
    .all<{ image_key: string }>("SELECT DISTINCT image_key FROM kept_object k WHERE NOT EXISTS (SELECT 1 FROM snapshot_object s WHERE s.image_key = k.image_key) ORDER BY image_key")
    .catch((err: unknown) => (/no such table: kept_object/.test(String(err)) ? [] : Promise.reject(err)));
  return rows.map((r) => r.image_key);
}
function countWrites(deps: Deps): { keys: string[] } {
  const keys: string[] = [];
  for (const store of [deps.pub, deps.drafts]) {
    const real = store.put.bind(store);
    store.put = (key, ...rest) => {
      if (key.startsWith("p/") || key.startsWith("v/")) keys.push(key);
      return real(key, ...rest);
    };
  }
  return { keys };
}
const sourceHashOf = async (deps: Deps, key: string) => (await deps.db.first<{ h: string | null }>("SELECT source_sha256 AS h FROM snapshot_object WHERE image_key = ?", [key]))!.h;

const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
const thirteenChanged = twenty.map((p, i) => (i < 13 ? p + 100 : p));

describe("housekeeping between a publish's start and its commit", () => {
  it("a publish that keeps every picture records its job and commits in one batch: housekeeping in between finds nothing to drop", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const before = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 2, "Edited");
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    let swept = 0;
    let inside = false;
    s.deps.db.batch = async (stmts) => {
      const out = await realBatch(stmts);
      // Another request of the workspace, right after anything that records a publish job.
      if (!inside && stmts.some((x) => x.sql.includes("INSERT INTO publish_job"))) {
        inside = true;
        await housekeeping(s.deps, s.a.workspaceId, null, 1);
        inside = false;
        swept++;
      }
      return out;
    };
    const calls = await publishAll(s.deps, s.a.token, t.tour_id);
    s.deps.db.batch = realBatch;
    expect(swept).toBe(1);
    expect(calls.length).toBe(1);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[2].caption).toBe("Edited");
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(before);
    expect(await s.deps.db.first("SELECT 1 AS x FROM publish_job WHERE tour_id = ?", [t.tour_id])).toBeNull();
    expect(await publishedFiles(s)).toEqual([...before].sort());
  });

  it("a publish that keeps every picture whose one batch went through but answered with an error is treated as published", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const before = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      await realBatch(stmts);
      if (stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) throw new Error("connection lost after commit");
    };
    const r = await publish(s.deps, s.a.token, t.tour_id);
    s.deps.db.batch = realBatch;
    expect(r.status, r.text).toBe(200);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[0].caption).toBe("Edited");
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(before);
    expect(await publishedFiles(s)).toEqual([...before].sort());
  });

  it("a job that keeps files and whose copies are all marked survives housekeeping, and commits", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    // The rest of its copies made and marked, as a call that was cut off before its commit leaves them.
    const rest = await s.deps.db.all<{ image_key: string; source_key: string }>("SELECT image_key, source_key FROM public_object WHERE publish_id = ? AND copied = 0", [first.json.publish_id]);
    expect(rest.length).toBeGreaterThan(0);
    for (const r of rest) await copyOne(s.deps, { from: r.source_key, to: r.image_key });
    await s.deps.db.run("UPDATE public_object SET copied = 1 WHERE publish_id = ?", [first.json.publish_id]);
    expect(await housekeeping(s.deps, s.a.workspaceId, t.tour_id, 1)).not.toBe("failed");
    expect(await s.deps.db.first("SELECT 1 AS x FROM publish_job WHERE publish_id = ?", [first.json.publish_id])).not.toBeNull();
    const done = await resume(s.deps, s.a.token, t.tour_id, first.json.publish_id);
    expect(done.status, done.text).toBe(200);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now.slice(13)).toEqual(old.slice(13));
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("an unpublish between the last copy and the commit of a job that keeps files leaves nothing", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    const left = (await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM public_object WHERE publish_id = ? AND copied = 0", [first.json.publish_id]))!.n;
    const realPut = s.deps.pub.put.bind(s.deps.pub);
    let puts = 0;
    let unpublished: Call | null = null;
    s.deps.pub.put = async (k, ...rest) => {
      const out = await realPut(k, ...rest);
      if (++puts === left) unpublished = await send(s.deps, "POST", `/api/v1/tours/${t.tour_id}/unpublish`, { token: s.a.token });
      return out;
    };
    const r = await resume(s.deps, s.a.token, t.tour_id, first.json.publish_id);
    s.deps.pub.put = realPut;
    expect(unpublished!.status).toBe(204);
    expect([r.status, r.json.error]).toEqual([409, "publish_cancelled"]);
    expect(await snapshotOf(s.deps, t.tour_id)).toBeNull();
    expect(await publishedFiles(s)).toEqual([]);
    expect(await s.deps.db.all("SELECT image_key FROM snapshot_object WHERE tour_id = ? UNION ALL SELECT image_key FROM public_object WHERE tour_id = ?", [t.tour_id, t.tour_id])).toEqual([]);
    expect(await s.deps.db.first("SELECT 1 AS x FROM publish_job WHERE tour_id = ?", [t.tour_id])).toBeNull();
  });
});

describe("a live picture whose file is gone", () => {
  it("the public picture route finding no file makes the next publish copy that picture again", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const kept = await imagesOf(s.deps, t.tour_id);
    await s.deps.pub.delete([kept[0]]);
    expect(await served(s.deps, kept[0])).toBe(404);
    expect(await sourceHashOf(s.deps, kept[0])).toBeNull();
    expect(await sourceHashOf(s.deps, kept[1])).not.toBeNull();
    // A file that is there changes nothing.
    expect(await served(s.deps, kept[1])).toBe(200);
    expect(await sourceHashOf(s.deps, kept[1])).not.toBeNull();
    const writes = countWrites(s.deps);
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys).toEqual([now[0]]);
    expect(now.slice(1)).toEqual(kept.slice(1));
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("the restricted picture route finding no file makes the next publish copy that picture again", SLOW, async () => {
    const made = await makeDeps({ retiredGraceMs: 0, hosts: { tours: "tours.example.com", app: "app.example.com" } });
    const s = await site(made);
    const signedIn = await redeemSignInCode(s.deps, await createSignInCode(s.deps, s.a.userId), FIREFOX, null);
    const session = { cookie: `${SESSION_COOKIE}=${signedIn!.secret}`, csrf: await csrfFor(signedIn!.secret) };
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    const set = await send(s.deps, "PUT", `/api/v1/tours/${t.tour_id}/access`, {
      origin: APP,
      headers: { ...JSON_HEADERS, cookie: session.cookie, "x-csrf-token": session.csrf, origin: APP, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ access: "me" }),
    });
    expect(set.status, set.text).toBe(200);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const kept = await imagesOf(s.deps, t.tour_id);
    expect(kept.every((k) => k.startsWith("v/"))).toBe(true);
    const slug = (await s.deps.db.first<{ slug: string }>("SELECT slug FROM tour WHERE id = ?", [t.tour_id]))!.slug;
    // The owner, proved on the tours address, may view a tour set to 'me'.
    const code = "dpv_" + Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => b.toString(16).padStart(2, "0")).join("");
    await s.deps.db.run("INSERT INTO viewer_code (id, email, slug, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", [newId("vco"), s.a.email, slug, await hashToken(code), s.deps.now(), s.deps.now() + VIEWER_CODE_MS]);
    const proved = await send(s.deps, "POST", "/api/v1/view/complete", { origin: TOURS, headers: { ...JSON_HEADERS, origin: TOURS, "sec-fetch-site": "same-origin", "user-agent": FIREFOX }, body: JSON.stringify({ code }) });
    expect(proved.status, proved.text).toBe(200);
    const viewer = proved.headers.getSetCookie()[0].split(";")[0];
    const view = (key: string) => send(s.deps, "GET", `/t/${slug}/v/${key.slice(2)}`, { origin: TOURS, headers: { cookie: viewer, "user-agent": FIREFOX } });
    expect((await view(kept[1])).status).toBe(200);
    await s.deps.drafts.delete([kept[0]]);
    expect((await view(kept[0])).status).toBe(404);
    expect(await sourceHashOf(s.deps, kept[0])).toBeNull();
    expect(await sourceHashOf(s.deps, kept[1])).not.toBeNull();
    const writes = countWrites(s.deps);
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys).toEqual([now[0]]);
    expect(now[0].startsWith("v/")).toBe(true);
    expect(now.slice(1)).toEqual(kept.slice(1));
    for (const k of now) expect((await view(k)).status).toBe(200);
    expect(await s.publicKeys()).toEqual([]);
  });
});

describe("a replace and a hash made unknown", () => {
  it("a picture the replace reuses whose hash a late resend made unknown before the commit stays unknown, and the next publish copies it", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await imagesOf(s.deps, t.tour_id);
    const keys = (await s.deps.db.all<{ image_key: string }>("SELECT image_key FROM step WHERE tour_id = ? ORDER BY position", [t.tour_id])).map((r) => r.image_key);
    const { id, have } = await sendReplace(s.deps, s.a.token, t, [1, 2, 3]);
    expect(have).toEqual([1, 2, 3]);
    // A late resend rewrites step 2's draft file now: the site makes its hash unknown (src/uploads.ts).
    await s.deps.db.run("UPDATE step SET sha256 = NULL WHERE tour_id = ? AND image_key = ?", [t.tour_id, keys[1]]);
    expect((await commit(s.deps, s.a.token, id)).status).toBe(201);
    const after = await s.deps.db.all<{ image_key: string; sha256: string | null }>("SELECT image_key, sha256 FROM step WHERE tour_id = ? ORDER BY position", [t.tour_id]);
    expect(after.map((r) => r.image_key)).toEqual(keys);
    expect(after[1].sha256).toBeNull();
    expect(after[0].sha256).not.toBeNull();
    expect(after[2].sha256).not.toBeNull();
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys).toEqual([now[1]]);
    expect([now[0], now[2]]).toEqual([old[0], old[2]]);
    expect(old).not.toContain(now[1]);
  });
});

describe("the call budget on a database migration 0040 has not reached", () => {
  it("every call of a publish and of a re-publish stays within the budget", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0040", { retiredGraceMs: 0 });
    const s = await site(before);
    const t = await uploadPics(s.deps, s.a.token, Array.from({ length: 40 }, (_, i) => i + 1));
    for (let round = 0; round < 2; round++) {
      const calls = await publishAll(s.deps, s.a.token, t.tour_id);
      expect(calls.length).toBeGreaterThan(1);
      for (const c of calls) expect(c.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
      await editCaption(s.deps, t.tour_id, 0, `Round ${round}`);
    }
    expect((await s.deps.db.all("SELECT image_key FROM snapshot_object WHERE tour_id = ?", [t.tour_id])).length).toBe(40);
  });
});

describe("follow-ups: a file found missing while a publish runs, the routes' write, a lost answer", () => {
  it("a kept file found missing between an all-kept publish's read and its batch is not kept: the publish starts once more and copies it", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const kept = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    let lost = false;
    s.deps.db.batch = async (stmts) => {
      if (!lost && stmts.some((x) => x.sql.includes("INSERT INTO publish_job"))) {
        lost = true;
        // A picture route finds step 1's file gone right now (src/publish.ts, forgetLostFile).
        await s.deps.pub.delete([kept[0]]);
        await s.deps.db.run("UPDATE snapshot_object SET source_sha256 = NULL WHERE image_key = ?", [kept[0]]);
      }
      return realBatch(stmts);
    };
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    s.deps.db.batch = realBatch;
    const now = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys).toEqual([now[0]]);
    expect(now.slice(1)).toEqual(kept.slice(1));
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("a kept file found missing while a publish with copies runs fails that publish; the next one copies it", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    await s.deps.pub.delete([old[19]]);
    expect(await served(s.deps, old[19])).toBe(404);
    let r = first;
    while (r.status === 202) r = await resume(s.deps, s.a.token, t.tour_id, r.json.publish_id);
    expect([r.status, r.json.error]).toEqual([500, "publish_failed"]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now[19]).not.toBe(old[19]);
    expect(now.slice(13, 19)).toEqual(old.slice(13, 19));
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("the picture route writes once for a missing file, and not again while the hash is already unknown", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const keys = await imagesOf(s.deps, t.tour_id);
    await s.deps.pub.delete([keys[0]]);
    const realRun = s.deps.db.run.bind(s.deps.db);
    const writes: string[] = [];
    s.deps.db.run = (sql, params) => (sql.includes("UPDATE snapshot_object") && writes.push(sql), realRun(sql, params));
    expect(await served(s.deps, keys[0])).toBe(404);
    expect(writes.length).toBe(1);
    expect(writes[0]).toContain("tour_id = ?");
    expect(await served(s.deps, keys[0])).toBe(404);
    expect(writes.length).toBe(1);
    s.deps.db.run = realRun;
    expect(await sourceHashOf(s.deps, keys[0])).toBeNull();
    expect(await sourceHashOf(s.deps, keys[1])).not.toBeNull();
  });

  it("an all-kept publish whose one batch fails and is not found live answers publish_failed", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const before = await snapshotOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      if (stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) throw new Error("connection lost before commit");
      return realBatch(stmts);
    };
    const r = await publish(s.deps, s.a.token, t.tour_id);
    s.deps.db.batch = realBatch;
    expect([r.status, r.json.error]).toEqual([500, "publish_failed"]);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(before!.publish_id);
    expect(await s.deps.db.first("SELECT 1 AS x FROM publish_job WHERE tour_id = ?", [t.tour_id])).toBeNull();
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[0].caption).toBe("Edited");
  });
});
