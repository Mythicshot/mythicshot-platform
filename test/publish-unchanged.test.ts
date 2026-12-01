// A publish copies only the pictures that changed since the tour's live version (src/publish.ts,
// migration 0040), on both targets: a picture that is unchanged keeps its published file and its
// address, a changed one always gets a new address, and nothing about the answers changes. The
// clean-up of old published files never deletes a file the new version still uses, through a
// publish that fails midway and is retried, a newer draft that stops a publish in progress, two
// starts at once, unpublish, delete and an access switch. "Unchanged" is decided from what the
// server holds (the step's draft key and its confirmed SHA-256), never by reading the pictures,
// only within one tour of one workspace, and a database before migration 0040 copies everything.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import type { Deps } from "../src/ports.ts";
import { COPY_BATCH, type Snapshot } from "../src/publish.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { usageOf } from "../src/usage.ts";
import { ORIGIN, clone, commit, createUpload, fixtures, putStep, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";
import { oldCommitStatements } from "./old-build-0.1.35.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 300_000 };
const JSON_HEADERS = { "content-type": "application/json" };
const MIN = 60_000;
const T0 = 1_800_000_000_000;

afterEach(() => vi.restoreAllMocks());

type Account = Awaited<ReturnType<typeof seedAccount>>;
type Made = Awaited<ReturnType<typeof makeDeps>>;
type Site = Made & { a: Account; b: Account; clock: { now: number } };

/** Only a signed-in session may change who views a tour (src/access.ts). */
const sessions = new Map<string, Record<string, string>>();

/** A site with a fixed clock, two accounts each with its own workspace, both signed in. Replaced pictures go at once unless `graceMs` says otherwise. */
async function site(graceMs = 0, made?: Made): Promise<Site> {
  const ctx = made ?? (await makeDeps({ retiredGraceMs: graceMs, siteHost: "tours.example.com" }));
  const clock = { now: T0 };
  ctx.deps.now = () => clock.now;
  const a = await seedAccount(ctx.deps, { admin: true });
  const b = await seedAccount(ctx.deps);
  for (const acc of [a, b]) {
    const s = await redeemSignInCode(ctx.deps, await createSignInCode(ctx.deps, acc.userId), null, null);
    if (s === null) throw new Error("the sign-in was refused");
    sessions.set(acc.token, { cookie: `${SESSION_COOKIE}=${s.secret}`, "x-csrf-token": await csrfFor(s.secret), origin: ORIGIN, "sec-fetch-site": "same-origin" });
  }
  return { ...ctx, a, b, clock };
}

/** A manifest of small PNG steps, one per entry of `pics`: the same number gives the same bytes, another number other bytes of the same size. */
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
  const id = created.json.upload_id as string;
  for (let i = 0; i < pics.length; i++) {
    const r = await putStep(deps, token, id, i + 1, picture(m, i, pics[i]));
    if (r.status !== 204) throw new Error(`step ${i + 1} failed: ${r.status} ${r.text}`);
  }
  const done = await commit(deps, token, id);
  if (done.status !== 201) throw new Error(`commit failed: ${done.status} ${done.text}`);
  return done.json;
}

/** Replaces the chapter with these pictures, sending only those the site says it lacks (as the app does). */
async function replaceChapter(deps: Deps, token: string, t: Target, pics: number[], title = "Tour"): Promise<void> {
  const manifest = manifestOf(pics, title);
  const hashes = await Promise.all(pics.map((p, i) => sha256Hex(picture(manifest, i, p))));
  const created = await send(deps, "POST", "/api/v1/uploads", { token, headers: JSON_HEADERS, body: JSON.stringify({ manifest, target: { kind: "replace", ...t }, sha256: hashes }) });
  if (created.status !== 201) throw new Error(`replace failed: ${created.status} ${created.text}`);
  const id = created.json.upload_id as string;
  for (let i = 0; i < pics.length; i++) {
    if ((created.json.have as number[]).includes(i + 1)) continue;
    const r = await putStep(deps, token, id, i + 1, picture(manifest, i, pics[i]));
    if (r.status !== 204) throw new Error(`step ${i + 1} failed: ${r.status} ${r.text}`);
  }
  const done = await commit(deps, token, id);
  if (done.status !== 201) throw new Error(`replace commit failed: ${done.status} ${done.text}`);
}

/** A text edit of one step, as an editor makes it: the caption, and a new draft version. */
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

const setAccess = (deps: Deps, token: string, tourId: string, access: string) =>
  send(deps, "PUT", `/api/v1/tours/${tourId}/access`, { headers: { ...JSON_HEADERS, ...sessions.get(token)! }, body: JSON.stringify({ access }) });
async function switchTo(deps: Deps, token: string, tourId: string, access: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const r = await setAccess(deps, token, tourId, access);
    if (r.status === 200) return;
    expect(r.status, r.text).toBe(202);
  }
  throw new Error("the switch does not finish");
}

async function snapshotOf(deps: Deps, tourId: string): Promise<(Snapshot & { publish_id: string }) | null> {
  const row = await deps.db.first<{ data: string; publish_id: string }>("SELECT coalesce(private_data, data) AS data, publish_id FROM snapshot WHERE tour_id = ?", [tourId]);
  return row === null ? null : { ...(JSON.parse(row.data) as Snapshot), publish_id: row.publish_id };
}
/** The live picture of every step, in order. */
async function imagesOf(deps: Deps, tourId: string): Promise<string[]> {
  return (await snapshotOf(deps, tourId))!.chapters.flatMap((c) => c.steps.map((s) => s.image));
}
const liveKeys = async (deps: Deps, tourId: string) =>
  (await deps.db.all<{ image_key: string }>("SELECT image_key FROM snapshot_object WHERE tour_id = ? ORDER BY image_key", [tourId])).map((r) => r.image_key);
const rowsOf = (deps: Deps, tourId: string) => deps.db.all<Json>("SELECT image_key, state, publish_id FROM public_object WHERE tour_id = ? ORDER BY image_key", [tourId]);
/** What the picture route answers for a public key. */
const served = async (deps: Deps, key: string) => (await send(deps, "GET", `/${key}`)).status;
/** The published files of both stores (`p/` public, `v/` private), sorted. */
/**
 * The published files of both stores (`p/` public, `v/` private), sorted, less those a kept previous
 * version holds of its own (card W5, src/kept.ts: kept for 30 days, served by no address after the
 * grace), each of which must be in storage. So a file is either live, retired, or a kept version's:
 * none is left that no row names.
 */
async function publishedFiles(s: Made): Promise<string[]> {
  const stored = [...(await s.publicKeys()), ...(await s.draftKeys()).filter((k) => k.startsWith("v/"))].sort();
  const own = await keptOwn(s.deps);
  for (const k of own) expect(stored, `kept file ${k} missing from storage`).toContain(k);
  return stored.filter((k) => !own.includes(k));
}
/** The files kept previous versions hold of their own: named by kept_object and by no live version. */
async function keptOwn(deps: Deps): Promise<string[]> {
  const rows = await deps.db
    .all<{ image_key: string }>("SELECT DISTINCT image_key FROM kept_object k WHERE NOT EXISTS (SELECT 1 FROM snapshot_object s WHERE s.image_key = k.image_key) ORDER BY image_key")
    .catch((err: unknown) => (/no such table: kept_object/.test(String(err)) ? [] : Promise.reject(err)));
  return rows.map((r) => r.image_key);
}

/** Every write of a published file, to either store, from now on. */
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

const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
/** Thirteen of the twenty pictures changed: more than one call's copies (COPY_BATCH), seven unchanged. */
const thirteenChanged = twenty.map((p, i) => (i < 13 ? p + 100 : p));

describe("publish, one text edit, publish", () => {
  it("writes the 20 pictures of a 20-step tour once, then none, and keeps every address", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    const writes = countWrites(s.deps);
    const first = await publishAll(s.deps, s.a.token, t.tour_id);
    const firstWrites = writes.keys.length;
    const before = await imagesOf(s.deps, t.tour_id);
    expect(firstWrites).toBe(20);

    await editCaption(s.deps, t.tour_id, 4, "One word changed");
    writes.keys.length = 0;
    const second = await publishAll(s.deps, s.a.token, t.tour_id);
    console.log(`publish -> one text edit -> publish of a 20-step tour: ${firstWrites} storage writes, then ${writes.keys.length}`);
    expect(writes.keys).toEqual([]);
    // Nothing to copy: the first call commits, and answers as every finished publish does.
    expect(second.length).toBe(1);
    expect(second[0].json).toEqual({ ...first[first.length - 1].json });
    expect(Object.keys(second[0].json).sort()).toEqual(["access", "slug", "steps", "url", "viewers"]);

    const after = await snapshotOf(s.deps, t.tour_id);
    expect(after!.chapters[0].steps[4].caption).toBe("One word changed");
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(before);
    expect(await liveKeys(s.deps, t.tour_id)).toEqual([...before].sort());
    for (const k of before) expect(await served(s.deps, k), k).toBe(200);
    // Every published file is a live one, and no row of the tour waits for anything.
    expect(await publishedFiles(s)).toEqual([...before].sort());
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
  });

  it("a replace that changes only the text (the app sends no picture) publishes no picture either", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const before = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 3, 4, 5], "Renamed chapter");
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(before);
  });
});

describe("a changed or removed picture", () => {
  it("a changed picture always gets a new address; a changed and a removed one stop being served at once", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const [k1, k2, k3, k4, k5] = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 9, 4]);
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys).toEqual([now[2]]);
    expect([now[0], now[1], now[3]]).toEqual([k1, k2, k4]);
    expect([k1, k2, k3, k4, k5]).not.toContain(now[2]);
    for (const k of [k3, k5]) expect(await served(s.deps, k), k).toBe(404);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("the same picture moved to another step keeps nothing but its bytes: it is the step's file that is reused, each at most once", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await imagesOf(s.deps, t.tour_id);
    // A replace whose pictures are those of before, two of them twice: the draft keeps one file per picture.
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 3, 1]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(new Set(now).size).toBe(4);
    expect(await publishedFiles(s)).toEqual([...now].sort());
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(now.filter((k) => old.includes(k)).length).toBeLessThanOrEqual(3);
  });
});

describe("the clean-up of old published files is reference-safe", () => {
  it("publish, text edit, publish, picture change, publish: after the grace only the replaced file is gone", SLOW, async () => {
    const s = await site(10 * MIN);
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const first = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    s.clock.now += MIN;
    await publishAll(s.deps, s.a.token, t.tour_id);
    // The old snapshot's files are the new one's: none of them is retired.
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    s.clock.now += 20 * MIN;
    await editCaption(s.deps, t.tour_id, 1, "Edited again");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(first);
    for (const k of first) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...first].sort());

    await replaceChapter(s.deps, s.a.token, t, [1, 7, 3, 4, 5]);
    s.clock.now += MIN;
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now.filter((k, i) => k !== first[i])).toEqual([now[1]]);
    // Within the grace the replaced file is still served, for a page cached before; it is the kept previous version's (card W5), not retired.
    expect(await served(s.deps, first[1])).toBe(200);
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    expect(await keptOwn(s.deps)).toEqual([first[1]]);
    // After the grace it is served no more; the next publish (of a newer draft) replaces the kept version, and that file is deleted.
    s.clock.now += 11 * MIN;
    await editCaption(s.deps, t.tour_id, 2, "Third edit");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await served(s.deps, first[1])).toBe(404);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(now);
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
  });

  it("a publish that fails midway keeps the live files, and its retry reuses them", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await snapshotOf(s.deps, t.tour_id);
    const oldImages = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);

    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status, first.text).toBe(202);
    // The count is of the tour's pictures: the seven unchanged ones are done from the start.
    expect(first.json.total).toBe(20);
    expect(first.json.done).toBeGreaterThan(7);
    expect(first.json.done).toBeLessThanOrEqual(7 + COPY_BATCH);
    const pubPut = s.deps.pub.put.bind(s.deps.pub);
    let failed = false;
    s.deps.pub.put = async (key, ...rest) => {
      if (!failed) {
        failed = true;
        throw new Error("storage down");
      }
      return pubPut(key, ...rest);
    };
    const broken = await resume(s.deps, s.a.token, t.tour_id, first.json.publish_id);
    expect(broken.status).toBe(500);
    expect(broken.json.error).toBe("publish_failed");
    s.deps.pub.put = pubPut;

    // The live version is untouched, every file of it still there and served, and nothing of the failed publish is left.
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(old!.publish_id);
    for (const k of oldImages) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...oldImages].sort());
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);

    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now.slice(13)).toEqual(oldImages.slice(13));
    for (let i = 0; i < 13; i++) expect(oldImages).not.toContain(now[i]);
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("a fresh start from a newer draft stops a publish in progress, and the files both would reuse stay", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const oldImages = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const j1 = await publish(s.deps, s.a.token, t.tour_id);
    expect(j1.status).toBe(202);
    await editCaption(s.deps, t.tour_id, 15, "Edited while publishing");
    const j2 = await publish(s.deps, s.a.token, t.tour_id);
    expect([200, 202]).toContain(j2.status);
    expect(j2.json.publish_id).not.toBe(j1.json.publish_id);
    const late = await resume(s.deps, s.a.token, t.tour_id, j1.json.publish_id);
    expect(late.status).toBe(409);
    expect(late.json.error).toBe("publish_cancelled");
    let r = j2;
    while (r.status === 202) r = await resume(s.deps, s.a.token, t.tour_id, r.json.publish_id);
    expect(r.status, r.text).toBe(200);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now.slice(13)).toEqual(oldImages.slice(13));
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[15].caption).toBe("Edited while publishing");
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...now].sort());
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
  });

  it("two starts at once publish once, and keep every file", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const oldImages = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 3, "Edited");
    const both = await Promise.all([publish(s.deps, s.a.token, t.tour_id), publish(s.deps, s.a.token, t.tour_id)]);
    for (const r of both) expect([200, 409], r.text).toContain(r.status);
    expect(both.some((r) => r.status === 200)).toBe(true);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(oldImages);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[3].caption).toBe("Edited");
    for (const k of oldImages) expect(await served(s.deps, k)).toBe(200);
    expect(await publishedFiles(s)).toEqual([...oldImages].sort());
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    expect(await s.deps.db.first("SELECT 1 AS x FROM publish_job WHERE tour_id = ?", [t.tour_id])).toBeNull();
  });

  it("the commit refuses while a picture it reuses is no longer live, and the next publish copies that one", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await snapshotOf(s.deps, t.tour_id);
    const oldImages = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    // One reused file is taken out of the live version (as anything that ends it would): retired, due now.
    const gone = oldImages[19];
    await s.deps.db.batch([
      { sql: "INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, delete_after) VALUES (?, ?, 'test', 'retired', ?, ?)", params: [gone, t.tour_id, s.clock.now, s.clock.now] },
      { sql: "DELETE FROM snapshot_object WHERE image_key = ?", params: [gone] },
    ]);
    let r = first;
    while (r.status === 202) r = await resume(s.deps, s.a.token, t.tour_id, r.json.publish_id);
    expect([409, 500]).toContain(r.status);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(old!.publish_id);
    // What the stopped publish wrote is gone; the other live files are untouched.
    const live = await liveKeys(s.deps, t.tour_id);
    expect(live).toEqual(oldImages.filter((k) => k !== gone).sort());
    for (const k of live) expect(await served(s.deps, k)).toBe(200);
    expect((await publishedFiles(s)).filter((k) => !live.includes(k) && k !== gone)).toEqual([]);

    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now[19]).not.toBe(gone);
    expect(now.slice(13, 19)).toEqual(oldImages.slice(13, 19));
    expect(await served(s.deps, gone)).toBe(404);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("an older build's commit can never put a publish that reuses files live", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await snapshotOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    const pending = (await s.deps.db.all<{ image_key: string }>("SELECT image_key FROM public_object WHERE publish_id = ?", [first.json.publish_id])).map((r) => r.image_key);
    expect(pending.length).toBe(13);
    await expect(s.deps.db.batch(oldCommitStatements(s.a.workspaceId, t.tour_id, first.json.publish_id, pending, s.clock.now, 0))).rejects.toThrow();
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(old!.publish_id);
    expect((await liveKeys(s.deps, t.tour_id)).length).toBe(20);
  });
});

describe("the takedown rule", () => {
  it("unpublish and delete after a publish that reused files make every file unreachable at once", SLOW, async () => {
    const s = await site(10 * MIN);
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const keys = await imagesOf(s.deps, t.tour_id);
    const un = await send(s.deps, "POST", `/api/v1/tours/${t.tour_id}/unpublish`, { token: s.a.token });
    expect(un.status).toBe(204);
    for (const k of keys) expect(await served(s.deps, k)).toBe(404);
    expect(await publishedFiles(s)).toEqual([]);

    // Published again, from nothing live: every picture is copied to a new address.
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const again = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys.length).toBe(5);
    for (const k of again) expect(keys).not.toContain(k);
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(again);

    let del: Call;
    do del = await send(s.deps, "DELETE", `/api/v1/tours/${t.tour_id}`, { token: s.a.token });
    while (del.status === 202);
    expect([del.status, del.json], del.text).toEqual([200, { deleted: true }]);
    for (const k of again) expect(await served(s.deps, k)).toBe(404);
    expect(await publishedFiles(s)).toEqual([]);
  });

  it("unpublish during a publish that reuses files removes them all, and the publish never commits", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    expect((await send(s.deps, "POST", `/api/v1/tours/${t.tour_id}/unpublish`, { token: s.a.token })).status).toBe(204);
    const late = await resume(s.deps, s.a.token, t.tour_id, first.json.publish_id);
    expect(late.status).toBe(409);
    expect(await snapshotOf(s.deps, t.tour_id)).toBeNull();
    expect(await publishedFiles(s)).toEqual([]);
  });
});

describe("access changes", () => {
  it("a switch after a publish that reused files moves every file, and leaves none under the old access", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const pub = await imagesOf(s.deps, t.tour_id);

    await switchTo(s.deps, s.a.token, t.tour_id, "me");
    for (const k of pub) expect(await served(s.deps, k)).toBe(404);
    expect(await s.publicKeys()).toEqual([]);
    const restricted = await imagesOf(s.deps, t.tour_id);
    expect(restricted.every((k) => k.startsWith("v/"))).toBe(true);
    expect(await publishedFiles(s)).toEqual([...restricted].sort());

    // A restricted tour's pictures are reused within the private store, never put in the public one.
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const r1 = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 2, "Edited");
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(r1);
    expect(r1.every((k) => k.startsWith("v/"))).toBe(true);
    expect(await s.publicKeys()).toEqual([]);
    expect(await publishedFiles(s)).toEqual([...r1].sort());

    await switchTo(s.deps, s.a.token, t.tour_id, "public");
    const back = await imagesOf(s.deps, t.tour_id);
    expect(back.every((k) => k.startsWith("p/"))).toBe(true);
    expect(await publishedFiles(s)).toEqual([...back].sort());
    for (const k of back) expect(await served(s.deps, k)).toBe(200);
  });

  it("a switch while a publish that reuses files is in progress cancels it, and no public file is left", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, twenty);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const pub = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, thirteenChanged);
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    await switchTo(s.deps, s.a.token, t.tour_id, "people");
    expect((await resume(s.deps, s.a.token, t.tour_id, first.json.publish_id)).status).toBe(409);
    for (const k of pub) expect(await served(s.deps, k)).toBe(404);
    expect(await s.publicKeys()).toEqual([]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now.every((k) => k.startsWith("v/"))).toBe(true);
    expect(await s.publicKeys()).toEqual([]);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });
});

describe("what counts as unchanged", () => {
  it("a picture whose confirmed hash is no longer known, or differs, is copied again", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await imagesOf(s.deps, t.tour_id);
    const ids = (await s.deps.db.all<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position", [t.tour_id])).map((r) => r.id);
    await s.deps.db.run("UPDATE step SET sha256 = NULL WHERE id = ?", [ids[1]]);
    await s.deps.db.run("UPDATE step SET sha256 = ? WHERE id = ?", ["f".repeat(64), ids[3]]);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(writes.keys.sort()).toEqual([now[1], now[3]].sort());
    expect([now[0], now[2], now[4]]).toEqual([old[0], old[2], old[4]]);
    expect(old).not.toContain(now[1]);
    expect(old).not.toContain(now[3]);
    expect(await publishedFiles(s)).toEqual([...now].sort());
  });

  it("a live version with no record of where its files came from (published before this version) is copied whole, once", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await s.deps.db.run("UPDATE snapshot_object SET source_key = NULL, source_sha256 = NULL WHERE tour_id = ?", [t.tour_id]);
    const old = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys.length).toBe(5);
    const now = await imagesOf(s.deps, t.tour_id);
    for (const k of now) expect(old).not.toContain(k);
    writes.keys.length = 0;
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(now);
  });

  it("on a database migration 0040 has not reached, every publish copies every picture, as before", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0040", { retiredGraceMs: 0, siteHost: "tours.example.com" });
    const s = await site(0, before);
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const old = await imagesOf(s.deps, t.tour_id);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    const writes = countWrites(s.deps);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys.length).toBe(5);
    const now = await imagesOf(s.deps, t.tour_id);
    for (const k of now) expect(old).not.toContain(k);
    expect(await publishedFiles(s)).toEqual([...now].sort());

    expect(await before.migrate()).toEqual(["0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    writes.keys.length = 0;
    await editCaption(s.deps, t.tour_id, 1, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys.length).toBe(5);
    const migrated = await imagesOf(s.deps, t.tour_id);
    writes.keys.length = 0;
    await editCaption(s.deps, t.tour_id, 2, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(migrated);
    expect(await publishedFiles(s)).toEqual([...migrated].sort());
  });
});

describe("edits through the draft API (src/draft.ts)", () => {
  const change = (deps: Deps, token: string, method: string, path: string, body: Json) => send(deps, method, path, { token, headers: JSON_HEADERS, body: JSON.stringify(body) });
  const revisionOf = async (deps: Deps, tourId: string) => (await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ?", [tourId]))!.v;

  it("a card text edit, then removing one step and reordering the rest, publish no picture; the removed step's file retires as a replaced one does", SLOW, async () => {
    const s = await site(10 * MIN);
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const first = await imagesOf(s.deps, t.tour_id);
    const ids = (await s.deps.db.all<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position", [t.tour_id])).map((r) => r.id);
    const writes = countWrites(s.deps);

    const edited = await change(s.deps, s.a.token, "PATCH", `/api/v1/tours/${t.tour_id}/steps/${ids[2]}`, { revision: await revisionOf(s.deps, t.tour_id), card: { title: "Paid invoices" } });
    expect(edited.status, edited.text).toBe(200);
    s.clock.now += MIN;
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(first);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[2].card?.title).toBe("Paid invoices");
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);

    // Step 2 removed, the rest reordered: 5, 1, 4, 3.
    const order = [ids[4], ids[0], ids[3], ids[2]];
    const put = await change(s.deps, s.a.token, "PUT", `/api/v1/tours/${t.tour_id}/chapters/${t.chapter_id}/steps`, { revision: await revisionOf(s.deps, t.tour_id), steps: order });
    expect(put.status, put.text).toBe(200);
    s.clock.now += MIN;
    const done = await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    const now = await imagesOf(s.deps, t.tour_id);
    expect(now).toEqual([first[4], first[0], first[3], first[2]]);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps.map((x) => x.id)).toEqual(order);
    // The removed step's file: the kept previous version's (card W5), still served within the grace for a page cached before, then gone.
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    expect(await keptOwn(s.deps)).toEqual([first[1]]);
    expect(await served(s.deps, first[1])).toBe(200);
    // The page shows the new order.
    const page = await send(s.deps, "GET", done[done.length - 1].json.url);
    expect(page.status).toBe(200);
    const at = now.map((k) => page.text.indexOf(k.slice(2)));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    expect(page.text).not.toContain(first[1].slice(2));
    s.clock.now += 11 * MIN;
    await editCaption(s.deps, t.tour_id, 0, "Later");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(writes.keys).toEqual([]);
    expect(await served(s.deps, first[1])).toBe(404);
    expect(await publishedFiles(s)).toEqual([...now].sort());
    for (const k of now) expect(await served(s.deps, k)).toBe(200);
  });
});

describe("data isolation", () => {
  it("a tour never reuses another tour's file, of its own workspace or another, even with the same draft picture", SLOW, async () => {
    const s = await site();
    const ta = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, ta.tour_id);
    const aKeys = await imagesOf(s.deps, ta.tour_id);
    const aSteps = await s.deps.db.all<{ image_key: string; sha256: string }>("SELECT image_key, sha256 FROM step WHERE tour_id = ? ORDER BY position", [ta.tour_id]);
    for (const [acc, title] of [[s.a, "Second tour"], [s.b, "Other workspace"]] as const) {
      const tb = await uploadPics(s.deps, acc.token, [1, 2, 3], title);
      await publishAll(s.deps, acc.token, tb.tour_id);
      // Its steps made to name exactly the first tour's draft pictures and hashes.
      const ids = (await s.deps.db.all<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position", [tb.tour_id])).map((r) => r.id);
      for (let i = 0; i < 3; i++) await s.deps.db.run("UPDATE step SET image_key = ?, sha256 = ? WHERE id = ?", [aSteps[i].image_key, aSteps[i].sha256, ids[i]]);
      await editCaption(s.deps, tb.tour_id, 0, "Edited");
      const writes = countWrites(s.deps);
      await publishAll(s.deps, acc.token, tb.tour_id);
      const bKeys = await imagesOf(s.deps, tb.tour_id);
      expect(writes.keys.length).toBe(3);
      for (const k of bKeys) expect(aKeys).not.toContain(k);
      expect(await imagesOf(s.deps, ta.tour_id)).toEqual(aKeys);
      expect(await liveKeys(s.deps, ta.tour_id)).toEqual([...aKeys].sort());
      vi.restoreAllMocks();
    }
    for (const k of aKeys) expect(await served(s.deps, k)).toBe(200);
  });

  it("a publish whose record names another tour's live file never commits, and that tour is untouched", SLOW, async () => {
    const s = await site();
    const ta = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, ta.tour_id);
    const aKeys = await imagesOf(s.deps, ta.tour_id);
    const tb = await uploadPics(s.deps, s.b.token, twenty, "Other workspace");
    await publishAll(s.deps, s.b.token, tb.tour_id);
    const bOld = await snapshotOf(s.deps, tb.tour_id);
    await replaceChapter(s.deps, s.b.token, tb, thirteenChanged, "Other workspace");
    const first = await publish(s.deps, s.b.token, tb.tour_id);
    expect(first.status).toBe(202);
    const job = await s.deps.db.first<{ reused: string }>("SELECT reused FROM publish_job WHERE publish_id = ?", [first.json.publish_id]);
    const reused = JSON.parse(job!.reused) as string[];
    expect(reused.length).toBe(7);
    reused[0] = aKeys[0];
    await s.deps.db.run("UPDATE publish_job SET reused = ? WHERE publish_id = ?", [JSON.stringify(reused), first.json.publish_id]);
    let r = first;
    while (r.status === 202) r = await resume(s.deps, s.b.token, tb.tour_id, r.json.publish_id);
    expect(r.status).not.toBe(200);
    expect((await snapshotOf(s.deps, tb.tour_id))!.publish_id).toBe(bOld!.publish_id);
    expect(await liveKeys(s.deps, ta.tour_id)).toEqual([...aKeys].sort());
    for (const k of aKeys) expect(await served(s.deps, k)).toBe(200);
  });
});

describe("storage accounting", () => {
  it("a publish that reuses files changes no usage number", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const once = await usageOf(s.deps, s.a.workspaceId);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await usageOf(s.deps, s.a.workspaceId)).toEqual(once);
  });
});
