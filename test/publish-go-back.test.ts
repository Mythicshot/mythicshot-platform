// The last published version is kept for 30 days, so a publish can be undone (Plan 18, decision 3,
// piece W5; src/kept.ts, migration 0042), on both targets. A publish keeps the version it replaces
// (its snapshot and every file of it the new version does not keep) and serves it nowhere; a
// signed-in owner can put it live again (POST .../go-back) or remove it at once (DELETE
// .../previous). Only one version is kept per tour. It goes after 30 days, and at once with
// unpublish, delete, any change of who may view the tour, an account's disable or removal, a
// publish that says not to keep it, and a publish of a step marked so. Its files are counted by
// their rows like every other published file, and no clean-up ever deletes a file the live version
// uses, whichever way a file is shared between the two.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import type { Deps } from "../src/ports.ts";
import { publishedHousekeeping } from "../src/go-back.ts";
import { GO_BACK_CHECKS, KEEP_MS, KEPT_SWEEP_LIMIT, forgetStatement } from "../src/kept.ts";
import { LIMITS_KEPT, workspaceKey } from "../src/rate.ts";
import type { Snapshot } from "../src/publish.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { usageOf } from "../src/usage.ts";
import { ORIGIN, clone, commit, createUpload, fixtures, putStep, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, withBilling } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 300_000 };
const JSON_HEADERS = { "content-type": "application/json" };
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const T0 = 1_800_000_000_000;

afterEach(() => vi.restoreAllMocks());

type Account = Awaited<ReturnType<typeof seedAccount>>;
type Made = Awaited<ReturnType<typeof makeDeps>>;
type Site = Made & { a: Account; b: Account; admin: Account; clock: { now: number } };

/** A signed-in session's headers, by the account's token. */
const sessions = new Map<string, Record<string, string>>();

async function signIn(deps: Deps, acc: Account): Promise<void> {
  const s = await redeemSignInCode(deps, await createSignInCode(deps, acc.userId), null, null);
  if (s === null) throw new Error("the sign-in was refused");
  sessions.set(acc.token, { cookie: `${SESSION_COOKIE}=${s.secret}`, "x-csrf-token": await csrfFor(s.secret), origin: ORIGIN, "sec-fetch-site": "same-origin" });
}

/** A site with a fixed clock, two accounts each with its own workspace and an admin, all signed in. */
async function site(graceMs = 0, made?: Made): Promise<Site> {
  const ctx = made ?? (await makeDeps({ retiredGraceMs: graceMs, siteHost: "tours.example.com" }));
  const clock = { now: T0 };
  ctx.deps.now = () => clock.now;
  const admin = await seedAccount(ctx.deps, { admin: true, username: "mara" });
  const a = await seedAccount(ctx.deps, { username: "tess" });
  const b = await seedAccount(ctx.deps, { username: "rook" });
  for (const acc of [admin, a, b]) await signIn(ctx.deps, acc);
  return { ...ctx, a, b, admin, clock };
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

const publish = (deps: Deps, token: string, tourId: string, body?: Json) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/publish`, body === undefined ? { token } : { token, headers: JSON_HEADERS, body: JSON.stringify(body) });

async function publishAll(deps: Deps, token: string, tourId: string, first?: Json): Promise<Call[]> {
  const calls = [await publish(deps, token, tourId, first)];
  while (calls[calls.length - 1].status === 202) {
    if (calls.length > 60) throw new Error("publish does not finish");
    calls.push(await publish(deps, token, tourId, { publish_id: calls[calls.length - 1].json.publish_id }));
  }
  expect(calls[calls.length - 1].status, calls[calls.length - 1].text).toBe(200);
  return calls;
}

const asOwner = (deps: Deps, acc: Account, method: string, path: string, body?: Json) =>
  send(deps, method, path, { headers: { ...JSON_HEADERS, ...sessions.get(acc.token)! }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const changes = (deps: Deps, acc: Account, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/changes`, { token: acc.token });
const goBackOnce = (deps: Deps, acc: Account, tourId: string, version: string) => asOwner(deps, acc, "POST", `/api/v1/tours/${tourId}/go-back`, { version });
const removePrevious = (deps: Deps, acc: Account, tourId: string) => asOwner(deps, acc, "DELETE", `/api/v1/tours/${tourId}/previous`);

/** Goes back, sending the same request again while it answers 202 (its pictures are being checked). */
async function goBack(deps: Deps, acc: Account, tourId: string, version: string): Promise<Call> {
  for (let i = 0; i < 60; i++) {
    const r = await goBackOnce(deps, acc, tourId, version);
    if (r.status !== 202) return r;
  }
  throw new Error("go back does not finish");
}

const setAccess = (deps: Deps, acc: Account, tourId: string, body: Json) => asOwner(deps, acc, "PUT", `/api/v1/tours/${tourId}/access`, body);
async function switchTo(deps: Deps, acc: Account, tourId: string, body: Json): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const r = await setAccess(deps, acc, tourId, body);
    if (r.status === 200) return;
    expect(r.status, r.text).toBe(202);
  }
  throw new Error("the switch does not finish");
}

async function snapshotOf(deps: Deps, tourId: string): Promise<(Snapshot & { publish_id: string }) | null> {
  const row = await deps.db.first<{ data: string; publish_id: string }>("SELECT coalesce(private_data, data) AS data, publish_id FROM snapshot WHERE tour_id = ?", [tourId]);
  return row === null ? null : { ...(JSON.parse(row.data) as Snapshot), publish_id: row.publish_id };
}
async function imagesOf(deps: Deps, tourId: string): Promise<string[]> {
  return (await snapshotOf(deps, tourId))!.chapters.flatMap((c) => c.steps.map((s) => s.image));
}
const liveKeys = async (deps: Deps, tourId: string) =>
  (await deps.db.all<{ image_key: string }>("SELECT image_key FROM snapshot_object WHERE tour_id = ? ORDER BY image_key", [tourId])).map((r) => r.image_key);
const keptRows = (deps: Deps, tourId: string) => deps.db.all<{ publish_id: string; keep_until: number }>("SELECT publish_id, keep_until FROM kept_version WHERE tour_id = ?", [tourId]);
const keptKeys = async (deps: Deps, tourId: string) =>
  (await deps.db.all<{ image_key: string }>("SELECT image_key FROM kept_object WHERE tour_id = ? ORDER BY image_key", [tourId])).map((r) => r.image_key);
const rowsOf = (deps: Deps, tourId: string) => deps.db.all<Json>("SELECT image_key, state FROM public_object WHERE tour_id = ? ORDER BY image_key", [tourId]);
/** What the picture route answers for a public key. */
const served = async (deps: Deps, key: string) => (await send(deps, "GET", `/${key}`)).status;
/** The published files of both stores (`p/` public, `v/` private), sorted. */
async function publishedFiles(s: Made): Promise<string[]> {
  return [...(await s.publicKeys()), ...(await s.draftKeys()).filter((k) => k.startsWith("v/"))].sort();
}
const sorted = (keys: string[]) => [...new Set(keys)].sort();
/** The step rows of the draft: what going back must never touch. */
const draftOf = (deps: Deps, tourId: string) => deps.db.all<Json>("SELECT id, image_key, caption, position FROM step WHERE tour_id = ? ORDER BY position", [tourId]);
const draftVersion = async (deps: Deps, tourId: string) => (await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ?", [tourId]))!.v;
/** The tour's row in the tour list. */
async function listed(deps: Deps, token: string, tourId: string): Promise<Json> {
  const r = await send(deps, "GET", "/api/v1/tours", { token });
  expect(r.status).toBe(200);
  return (r.json.tours as Json[]).find((t) => t.id === tourId)!;
}

/** Publishes A (pictures 1 to 5), then B with picture 3 changed and a caption edited. Answers both versions' ids and pictures. */
async function aThenB(s: Site, acc: Account = s.a) {
  const t = await uploadPics(s.deps, acc.token, [1, 2, 3, 4, 5]);
  await publishAll(s.deps, acc.token, t.tour_id);
  const a = { id: (await snapshotOf(s.deps, t.tour_id))!.publish_id, images: await imagesOf(s.deps, t.tour_id) };
  s.clock.now += MIN;
  await replaceChapter(s.deps, acc.token, t, [1, 2, 9, 4, 5]);
  await editCaption(s.deps, t.tour_id, 0, "Edited in B");
  // And a note's words, which the list of changes names.
  await s.deps.db.batch([
    { sql: "UPDATE step SET notes = json_set(notes, '$[0].text', 'Edited in B') WHERE id = (SELECT id FROM step WHERE tour_id = ? ORDER BY position LIMIT 1)", params: [t.tour_id] },
    { sql: "UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", params: [t.tour_id] },
  ]);
  await publishAll(s.deps, acc.token, t.tour_id);
  const b = { id: (await snapshotOf(s.deps, t.tour_id))!.publish_id, images: await imagesOf(s.deps, t.tour_id) };
  s.clock.now += MIN;
  return { t, a, b };
}

describe("a publish keeps the version it replaces, and serves it nowhere", () => {
  it("publish A, publish B: A is kept for 30 days, its own file stays in storage and no address reaches it", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t, a, b } = await aThenB(s);
    // B kept four of A's five files (unchanged pictures) and copied one.
    expect(b.images.filter((k) => a.images.includes(k)).length).toBe(4);
    const aOnly = a.images.filter((k) => !b.images.includes(k));
    expect(aOnly.length).toBe(1);
    const kept = await keptRows(s.deps, t.tour_id);
    // B went live at T0 + MIN: A is kept from then for 30 days.
    expect(kept).toEqual([{ publish_id: a.id, keep_until: T0 + MIN + KEEP_MS }]);
    // Every file of A is named by a kept row; the one only A has is no live file and no retired one.
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(a.images));
    expect(await liveKeys(s.deps, t.tour_id)).toEqual(sorted(b.images));
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...b.images]));
    // Served within the grace a replaced file has, for a page of A cached before B went live; after it, never.
    for (const k of aOnly) expect(await served(s.deps, k), k).toBe(200);
    s.clock.now += 10 * MIN;
    for (const k of aOnly) expect(await served(s.deps, k), k).toBe(404);
    s.clock.now -= 10 * MIN;
    for (const k of b.images) expect(await served(s.deps, k), k).toBe(200);
    const page = await send(s.deps, "GET", `/t/${(await listed(s.deps, s.a.token, t.tour_id)).slug}`);
    for (const k of aOnly) expect(page.text).not.toContain(k.slice(2));
    // The editor is told there is a version to go back to, and until when.
    const c = await changes(s.deps, s.a, t.tour_id);
    expect(c.status).toBe(200);
    expect(c.json.previous).toEqual({ version: a.id, published_at: T0, until: T0 + MIN + KEEP_MS });
  });

  it("a tour published once has nothing to go back to, and a tour never published says so too", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2]);
    expect((await changes(s.deps, s.a, t.tour_id)).json.previous).toBeNull();
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await changes(s.deps, s.a, t.tour_id)).json.previous).toBeNull();
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    const version = (await snapshotOf(s.deps, t.tour_id))!.publish_id;
    // Going back to the live version is no change: it is live already.
    const same = await goBack(s.deps, s.a, t.tour_id, version);
    expect(same.status, same.text).toBe(200);
    const nothing = await goBack(s.deps, s.a, t.tour_id, "pub_" + "0".repeat(24));
    expect([nothing.status, nothing.json.error]).toEqual([409, "no_previous_version"]);
  });

  it("only one version is kept: publish C replaces what is kept, and the version that was kept is removed at once", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t, a, b } = await aThenB(s);
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 9, 7, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const c = await imagesOf(s.deps, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).map((r) => r.publish_id)).toEqual([b.id]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(b.images));
    // A's own file was never served again and is gone from storage now.
    const aOnly = a.images.filter((k) => !b.images.includes(k) && !c.includes(k));
    expect(aOnly.length).toBe(1);
    expect(await publishedFiles(s)).toEqual(sorted([...b.images, ...c]));
    for (const k of aOnly) expect(await served(s.deps, k), k).toBe(404);
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
  });
});

describe("going back", () => {
  it("puts the kept version live in one swap, keeps the draft as it is, and keeps the version that was live so going back can be undone", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t, a, b } = await aThenB(s);
    const draft = await draftOf(s.deps, t.tour_id);
    const version = await draftVersion(s.deps, t.tour_id);
    const r = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({ steps: 5, access: "public", viewers: 0, previous: { version: b.id, until: s.clock.now + KEEP_MS } });
    expect(r.json.url).toBe(`/t/${r.json.slug}`);
    // A is live: its snapshot, its files; B's own file is kept, served within the grace for a page of B cached before, then nowhere.
    const live = await snapshotOf(s.deps, t.tour_id);
    expect(live!.publish_id).toBe(a.id);
    expect(live!.chapters[0].steps[0].caption).not.toBe("Edited in B");
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(a.images);
    expect(await liveKeys(s.deps, t.tour_id)).toEqual(sorted(a.images));
    for (const k of a.images) expect(await served(s.deps, k), k).toBe(200);
    const bOnly = b.images.filter((k) => !a.images.includes(k));
    for (const k of bOnly) expect(await served(s.deps, k), k).toBe(200);
    s.clock.now += 10 * MIN + 1;
    for (const k of bOnly) expect(await served(s.deps, k), k).toBe(404);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([b.id]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(b.images));
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...b.images]));
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    // The draft is untouched: it keeps B's edits, which now show as not published.
    expect(await draftOf(s.deps, t.tour_id)).toEqual(draft);
    expect(await draftVersion(s.deps, t.tour_id)).toBe(version);
    expect((await listed(s.deps, s.a.token, t.tour_id)).unpublished_changes).toBe(true);
    const c = await changes(s.deps, s.a, t.tour_id);
    // B's chapter was replaced from the app (new step ids): its five steps show as added, A's as removed.
    expect([c.json.steps.added, c.json.steps.removed]).toEqual([5, 5]);
    expect(c.json.previous).toMatchObject({ version: b.id });

    // Sent again (a lost answer): the same answer, nothing swapped back.
    const again = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect(again.status).toBe(200);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(a.id);

    // Going back again puts B live, and keeps A.
    const back = await goBack(s.deps, s.a, t.tour_id, b.id);
    expect(back.status, back.text).toBe(200);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(b.id);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(b.images);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...b.images]));
    for (const k of b.images) expect(await served(s.deps, k), k).toBe(200);
  });

  it("takes the tour's title as it is now, as a publish does", SLOW, async () => {
    const s = await site();
    const { t, a } = await aThenB(s);
    const renamed = await send(s.deps, "PATCH", `/api/v1/tours/${t.tour_id}`, { token: s.a.token, headers: JSON_HEADERS, body: JSON.stringify({ title: "Renamed later" }) });
    expect(renamed.status, renamed.text).toBe(200);
    expect((await goBack(s.deps, s.a, t.tour_id, a.id)).status).toBe(200);
    expect((await snapshotOf(s.deps, t.tour_id))!.title).toBe("Renamed later");
  });

  it("publish C after going back keeps the version that was live, and removes the one that was kept", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    expect((await goBack(s.deps, s.a, t.tour_id, a.id)).status).toBe(200);
    // The draft still holds B's pictures and edits; one more change, then publish.
    await editCaption(s.deps, t.tour_id, 1, "Edited in C");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const c = await imagesOf(s.deps, t.tour_id);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps[1].caption).toBe("Edited in C");
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(a.images));
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...c]));
    for (const k of b.images.filter((k) => !a.images.includes(k) && !c.includes(k))) expect(await served(s.deps, k)).toBe(404);
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
  });

  it("a kept picture missing from storage: going back is refused and nothing changes", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    const aOnly = a.images.filter((k) => !b.images.includes(k));
    await s.deps.pub.delete(aOnly);
    const r = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect([r.status, r.json.error]).toEqual([409, "previous_incomplete"]);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(b.id);
    expect(await liveKeys(s.deps, t.tour_id)).toEqual(sorted(b.images));
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    for (const k of b.images) expect(await served(s.deps, k)).toBe(200);
  });

  it("checks a large kept version's pictures over several requests, and only then swaps", SLOW, async () => {
    const s = await site();
    const pics = Array.from({ length: 40 }, (_, i) => i + 1);
    const t = await uploadPics(s.deps, s.a.token, pics);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const a = { id: (await snapshotOf(s.deps, t.tour_id))!.publish_id, images: await imagesOf(s.deps, t.tour_id) };
    await replaceChapter(s.deps, s.a.token, t, pics.map((p) => p + 100));
    await publishAll(s.deps, s.a.token, t.tour_id);
    const b = await imagesOf(s.deps, t.tour_id);
    const first = await goBackOnce(s.deps, s.a, t.tour_id, a.id);
    expect(first.status, first.text).toBe(202);
    expect(first.json).toMatchObject({ status: "in_progress", total: 40 });
    expect(first.json.done).toBe(GO_BACK_CHECKS);
    expect((await snapshotOf(s.deps, t.tour_id))!.chapters[0].steps.map((x) => x.image)).toEqual(b);
    const done = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect(done.status, done.text).toBe(200);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(a.images);
  });

  it("two go-backs at once swap once", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    const [r1, r2] = await Promise.all([goBack(s.deps, s.a, t.tour_id, a.id), goBack(s.deps, s.a, t.tour_id, a.id)]);
    expect([r1.status, r2.status]).toEqual([200, 200]);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(a.id);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([b.id]);
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...b.images]));
  });

  it("is refused while a publish is in progress, and a publish starting during its swap leaves it refused with nothing changed", SLOW, async () => {
    const s = await site();
    const pics = Array.from({ length: 30 }, (_, i) => i + 1);
    const t = await uploadPics(s.deps, s.a.token, pics);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const a = { id: (await snapshotOf(s.deps, t.tour_id))!.publish_id, images: await imagesOf(s.deps, t.tour_id) };
    await replaceChapter(s.deps, s.a.token, t, pics.map((p) => p + 100));
    await publishAll(s.deps, s.a.token, t.tour_id);
    const b = await imagesOf(s.deps, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, pics.map((p) => p + 200));
    const started = await publish(s.deps, s.a.token, t.tour_id);
    expect(started.status).toBe(202);
    const busy = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect([busy.status, busy.json.error]).toEqual([409, "publish_busy"]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(b);
    // The publish finishes: it keeps B (what was live), and A is removed.
    let r = started;
    while (r.status === 202) r = await publish(s.deps, s.a.token, t.tour_id, { publish_id: r.json.publish_id });
    expect(r.status).toBe(200);
    const c = await imagesOf(s.deps, t.tour_id);
    expect(await publishedFiles(s)).toEqual(sorted([...b, ...c]));

    // A publish that starts between a go-back's look and its swap: the swap is refused, the publish goes on.
    const kept = (await keptRows(s.deps, t.tour_id))[0].publish_id;
    await replaceChapter(s.deps, s.a.token, t, pics.map((p) => p + 300));
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    let hooked = false;
    let job: Call | null = null;
    s.deps.db.batch = async (stmts) => {
      if (!hooked && stmts.some((x) => x.sql.includes("INSERT INTO kept_object") && x.sql.includes("FROM snapshot_object")) && stmts.some((x) => x.sql.includes("UPDATE snapshot SET"))) {
        hooked = true;
        // The publish's own batches pass straight through: the hook has fired.
        job = await publish(s.deps, s.a.token, t.tour_id);
      }
      return realBatch(stmts);
    };
    const raced = await goBack(s.deps, s.a, t.tour_id, kept);
    s.deps.db.batch = realBatch;
    expect(hooked).toBe(true);
    expect([raced.status, raced.json.error]).toEqual([409, "publish_busy"]);
    expect(await imagesOf(s.deps, t.tour_id)).toEqual(c);
    let p = job!;
    while (p.status === 202) p = await publish(s.deps, s.a.token, t.tour_id, { publish_id: p.json.publish_id });
    expect(p.status, p.text).toBe(200);
    const d = await imagesOf(s.deps, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    expect(await publishedFiles(s)).toEqual(sorted([...c, ...d]));
  });

  it("only a signed-in owner may go back or remove the previous version; a token and another workspace get nothing", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    const token = await send(s.deps, "POST", `/api/v1/tours/${t.tour_id}/go-back`, { token: s.a.token, headers: JSON_HEADERS, body: JSON.stringify({ version: a.id }) });
    expect(token.status).toBe(401);
    expect((await send(s.deps, "DELETE", `/api/v1/tours/${t.tour_id}/previous`, { token: s.a.token })).status).toBe(401);
    const other = await goBack(s.deps, s.b, t.tour_id, a.id);
    expect([other.status, other.json.error]).toEqual([404, "not_found"]);
    expect((await removePrevious(s.deps, s.b, t.tour_id)).status).toBe(404);
    expect((await changes(s.deps, s.b, t.tour_id)).status).toBe(404);
    // B's own tour cannot name A's kept version.
    const { t: tb } = await aThenB(s, s.b);
    const cross = await goBack(s.deps, s.b, tb.tour_id, a.id);
    expect([cross.status, cross.json.error]).toEqual([409, "no_previous_version"]);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(b.id);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    // A malformed body, or a version of the wrong shape, is refused.
    expect((await asOwner(s.deps, s.a, "POST", `/api/v1/tours/${t.tour_id}/go-back`, { version: "nope" })).status).toBe(400);
    expect((await asOwner(s.deps, s.a, "POST", `/api/v1/tours/${t.tour_id}/go-back`)).status).toBe(400);
  });

  it("is for paid plans only, as the editor is: a trial gets editor_not_in_plan and nothing changes; removing it now is never refused for the plan", SLOW, async () => {
    const s = await site(0);
    const { t, a, b } = await aThenB(s);
    withBilling(s.deps, BILLING_ALL);
    await s.deps.db.run("UPDATE workspace SET billing_trial = 1, created_at = ? WHERE id = ?", [s.clock.now, s.a.workspaceId]);
    const r = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect([r.status, r.json.error]).toEqual([402, "editor_not_in_plan"]);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(b.id);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    expect((await removePrevious(s.deps, s.a, t.tour_id)).status).toBe(204);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
  });
});

describe("removing the previous version", () => {
  it("removes the kept version and its own files at once, never a live file", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t, a, b } = await aThenB(s);
    const r = await removePrevious(s.deps, s.a, t.tour_id);
    expect(r.status, r.text).toBe(204);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(b.images));
    for (const k of b.images) expect(await served(s.deps, k)).toBe(200);
    expect((await changes(s.deps, s.a, t.tour_id)).json.previous).toBeNull();
    const gone = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect([gone.status, gone.json.error]).toEqual([409, "no_previous_version"]);
    // Nothing kept: the same answer, nothing changes.
    expect((await removePrevious(s.deps, s.a, t.tour_id)).status).toBe(204);
  });
});

describe("the kept version goes after 30 days, reference-safe both ways", () => {
  it("expires by the workspace's next request after 30 days: only the files the live version does not use go", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    s.clock.now += KEEP_MS - 2 * MIN;
    await listed(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    s.clock.now += 3 * MIN;
    // The tour list runs the workspace's housekeeping.
    await listed(s.deps, s.a.token, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(b.images));
    for (const k of b.images) expect(await served(s.deps, k)).toBe(200);
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
    // A session does not last 30 days: sign in again.
    await signIn(s.deps, s.a);
    const late = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect([late.status, late.json.error]).toEqual([409, "no_previous_version"]);
  });

  it("expires by the scheduled pass for a workspace that makes no request, fairly across workspaces, and does it once", SLOW, async () => {
    const s = await site();
    const one = await aThenB(s, s.a);
    const two = await aThenB(s, s.b);
    s.clock.now += KEEP_MS + MIN;
    await publishedHousekeeping(s.deps, () => true);
    for (const x of [one, two]) {
      expect(await keptRows(s.deps, x.t.tour_id)).toEqual([]);
      for (const k of x.b.images) expect(await served(s.deps, k)).toBe(200);
    }
    expect(await publishedFiles(s)).toEqual(sorted([...one.b.images, ...two.b.images]));
    // Again: nothing to do, nothing changes.
    await publishedHousekeeping(s.deps, () => true);
    expect(await publishedFiles(s)).toEqual(sorted([...one.b.images, ...two.b.images]));
    // With room for one workspace only, one is done and the other waits for the next pass.
    const three = await aThenB(s, s.a);
    const four = await aThenB(s, s.b);
    s.clock.now += KEEP_MS + MIN;
    let calls = 0;
    await publishedHousekeeping(s.deps, (cost) => (calls += cost) <= 6, 1);
    const left = [(await keptRows(s.deps, three.t.tour_id)).length, (await keptRows(s.deps, four.t.tour_id)).length];
    expect(left.sort()).toEqual([0, 1]);
    await publishedHousekeeping(s.deps, () => true);
    expect([(await keptRows(s.deps, three.t.tour_id)).length, (await keptRows(s.deps, four.t.tour_id)).length]).toEqual([0, 0]);
  });

  it("a file shared by the live and the kept version through the unchanged-picture reuse survives the kept version's expiry and a go-back's", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    const shared = a.images.filter((k) => b.images.includes(k));
    expect(shared.length).toBe(4);
    // Go back (A live, B kept): the shared files stay live and are named by both.
    expect((await goBack(s.deps, s.a, t.tour_id, a.id)).status).toBe(200);
    expect(await liveKeys(s.deps, t.tour_id)).toEqual(sorted(a.images));
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(b.images));
    // B expires: only B's own file goes.
    s.clock.now += KEEP_MS + MIN;
    await listed(s.deps, s.a.token, t.tour_id);
    expect(await publishedFiles(s)).toEqual(sorted(a.images));
    for (const k of a.images) expect(await served(s.deps, k)).toBe(200);
    // Removal of a kept version that shares files with the live one: the same.
    await editCaption(s.deps, t.tour_id, 2, "Again");
    await publishAll(s.deps, s.a.token, t.tour_id);
    const c = await imagesOf(s.deps, t.tour_id);
    await signIn(s.deps, s.a);
    expect((await removePrevious(s.deps, s.a, t.tour_id)).status).toBe(204);
    expect(await publishedFiles(s)).toEqual(sorted(c));
    for (const k of c) expect(await served(s.deps, k)).toBe(200);
  });
});

describe("the takedown paths remove the kept version at once and leave nothing in storage", () => {
  it("unpublish", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t } = await aThenB(s);
    const r = await send(s.deps, "POST", `/api/v1/tours/${t.tour_id}/unpublish`, { token: s.a.token });
    expect(r.status, r.text).toBe(204);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual([]);
    expect(await rowsOf(s.deps, t.tour_id)).toEqual([]);
  });

  it("delete", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t } = await aThenB(s);
    let r: Call;
    do r = await send(s.deps, "DELETE", `/api/v1/tours/${t.tour_id}`, { token: s.a.token });
    while (r.status === 202);
    expect(r.status, r.text).toBe(200);
    expect(await publishedFiles(s)).toEqual([]);
    for (const table of ["kept_version", "kept_object", "publish_forget", "deleted_object", "public_object"]) {
      expect((await s.deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n, table).toBe(0);
    }
  });

  for (const [from, to] of [
    ["public", { access: "people", viewers: ["viewer@example.com"] }],
    ["people", { access: "public" }],
    ["people", { access: "me" }],
    ["people", { access: "people", viewers: ["viewer@example.com", "second@example.com"] }],
  ] as const) {
    it(`a change of who may view the tour, ${from} to ${to.access}${to.access === from ? " with another list" : ""}`, SLOW, async () => {
      const s = await site(10 * MIN);
      const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
      if (from === "people") await switchTo(s.deps, s.a, t.tour_id, { access: "people", viewers: ["viewer@example.com"] });
      await publishAll(s.deps, s.a.token, t.tour_id);
      await replaceChapter(s.deps, s.a.token, t, [1, 2, 9, 4, 5]);
      await publishAll(s.deps, s.a.token, t.tour_id);
      expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
      const kept = (await keptRows(s.deps, t.tour_id))[0].publish_id;
      await switchTo(s.deps, s.a, t.tour_id, to);
      expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
      expect(await keptKeys(s.deps, t.tour_id)).toEqual([]);
      const live = await imagesOf(s.deps, t.tour_id);
      expect(await publishedFiles(s)).toEqual(sorted(live));
      const r = await goBack(s.deps, s.a, t.tour_id, kept);
      expect([r.status, r.json.error]).toEqual([409, "no_previous_version"]);
    });
  }

  it("an account disabled by the admin: nothing is deleted (a disable can be undone), nothing is served, and nobody of the workspace can go back until it is enabled", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t, a, b } = await aThenB(s);
    const off = await asOwner(s.deps, s.admin, "POST", `/api/v1/admin/accounts/${s.a.userId}/disable`);
    expect(off.status, off.text).toBe(204);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    await publishedHousekeeping(s.deps, () => true);
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...b.images]));
    for (const k of [...a.images, ...b.images]) expect(await served(s.deps, k), k).toBe(404);
    // Nobody of the workspace can go back meanwhile: its account's sessions are ended (and the route answers a hidden workspace as no such tour).
    const refused = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect(refused.status).toBe(401);
    expect((await asOwner(s.deps, s.admin, "POST", `/api/v1/admin/accounts/${s.a.userId}/enable`)).status).toBe(204);
    await signIn(s.deps, s.a);
    expect((await goBack(s.deps, s.a, t.tour_id, a.id)).status).toBe(200);
  });

  it("an account deleted by the admin: nothing of its kept versions is left", SLOW, async () => {
    const s = await site(10 * MIN);
    await aThenB(s);
    expect((await asOwner(s.deps, s.admin, "POST", `/api/v1/admin/accounts/${s.a.userId}/disable`)).status).toBe(204);
    let r: Call;
    let n = 0;
    do r = await asOwner(s.deps, s.admin, "DELETE", `/api/v1/admin/accounts/${s.a.userId}`, { username: "tess" });
    while (r.status === 202 && ++n < 50);
    expect([200, 204]).toContain(r.status);
    expect(await publishedFiles(s)).toEqual([]);
    for (const table of ["kept_version", "kept_object", "publish_forget"]) {
      expect((await s.deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))!.n, table).toBe(0);
    }
  });
});

describe("hidden means gone: a publish that keeps nothing", () => {
  it("keep_previous false removes what was kept and keeps nothing; the next ordinary publish keeps again", SLOW, async () => {
    const s = await site(0);
    const { t, a, b } = await aThenB(s);
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 9, 8, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id, { keep_previous: false });
    const c = await imagesOf(s.deps, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual([]);
    // Neither A's nor B's own pictures are left: a replaced picture retires as before this version (grace 0 here).
    expect(await publishedFiles(s)).toEqual(sorted(c));
    for (const k of [...a.images, ...b.images].filter((k) => !c.includes(k))) expect(await served(s.deps, k)).toBe(404);
    expect((await goBack(s.deps, s.a, t.tour_id, b.id)).json.error).toBe("no_previous_version");
    await editCaption(s.deps, t.tour_id, 0, "Ordinary");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
  });

  it("keep_previous false on a later call of a publish in progress holds for that publish", SLOW, async () => {
    const s = await site(0);
    const pics = Array.from({ length: 30 }, (_, i) => i + 1);
    const t = await uploadPics(s.deps, s.a.token, pics);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, pics.map((p) => p + 100));
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    let r = await publish(s.deps, s.a.token, t.tour_id, { publish_id: first.json.publish_id, keep_previous: false });
    while (r.status === 202) r = await publish(s.deps, s.a.token, t.tour_id, { publish_id: r.json.publish_id });
    expect(r.status, r.text).toBe(200);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(await imagesOf(s.deps, t.tour_id)));
  });

  it("a step marked so makes the next publish keep nothing; the mark is cleared by that publish only, and survives the step's removal", SLOW, async () => {
    const s = await site(0);
    const { t, b } = await aThenB(s);
    const steps = (await s.deps.db.all<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position", [t.tour_id])).map((r) => r.id);
    await s.deps.db.batch([forgetStatement(s.a.workspaceId, t.tour_id, steps[2])]);
    await editCaption(s.deps, t.tour_id, 2, "Hidden part");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM publish_forget WHERE tour_id = ?", [t.tour_id]))!.n).toBe(0);
    expect(await publishedFiles(s)).toEqual(sorted(await imagesOf(s.deps, t.tour_id)));
    const hidden = await imagesOf(s.deps, t.tour_id);
    for (const k of b.images.filter((k) => !hidden.includes(k))) expect(await served(s.deps, k)).toBe(404);

    // A mark on a step that is removed from the draft before the publish still holds.
    await editCaption(s.deps, t.tour_id, 0, "Kept again");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    await s.deps.db.batch([forgetStatement(s.a.workspaceId, t.tour_id, steps[4])]);
    const put = await send(s.deps, "PUT", `/api/v1/tours/${t.tour_id}/chapters/${t.chapter_id}/steps`, {
      token: s.a.token,
      headers: JSON_HEADERS,
      body: JSON.stringify({ revision: await draftVersion(s.deps, t.tour_id), steps: steps.slice(0, 4) }),
    });
    expect(put.status, put.text).toBe(200);
    // The mark goes before the removal is published: it is the tour's, not the step row's.
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM publish_forget WHERE tour_id = ?", [t.tour_id]))!.n).toBe(1);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(await imagesOf(s.deps, t.tour_id)));
  });

  it("a mark made while a publish is in progress is not cleared by it, so the next publish keeps nothing either", SLOW, async () => {
    const s = await site(0);
    const pics = Array.from({ length: 30 }, (_, i) => i + 1);
    const t = await uploadPics(s.deps, s.a.token, pics);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, pics.map((p) => p + 100));
    const first = await publish(s.deps, s.a.token, t.tour_id);
    expect(first.status).toBe(202);
    const step = (await s.deps.db.first<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position LIMIT 1", [t.tour_id]))!.id;
    await s.deps.db.batch([forgetStatement(s.a.workspaceId, t.tour_id, step)]);
    let r = first;
    while (r.status === 202) r = await publish(s.deps, s.a.token, t.tour_id, { publish_id: r.json.publish_id });
    expect(r.status).toBe(200);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM publish_forget WHERE tour_id = ?", [t.tour_id]))!.n).toBe(1);
    await editCaption(s.deps, t.tour_id, 0, "After the mark");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM publish_forget WHERE tour_id = ?", [t.tour_id]))!.n).toBe(0);
  });
});

describe("a site whose public pictures are fetched from a bucket's own address (PUBLIC_IMAGE_BASE)", () => {
  it("keeps nothing of a public tour, whose files the app could not stop serving there; a restricted tour's are kept", SLOW, async () => {
    const s = await site(0, await makeDeps({ retiredGraceMs: 0, siteHost: "tours.example.com", publicImageBase: "https://images.example.com" }));
    const pub = await aThenB(s);
    expect(await keptRows(s.deps, pub.t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(pub.b.images));
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await switchTo(s.deps, s.a, t.tour_id, { access: "me" });
    await publishAll(s.deps, s.a.token, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, [1, 9, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
  });
});

describe("counting and older databases", () => {
  it("a kept version changes no usage number", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3, 4, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const before = await usageOf(s.deps, s.a.workspaceId);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(before.used);
  });

  it("on a database migration 0042 has not reached, publish, unpublish, the list and delete work as before and keep nothing", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0042", { retiredGraceMs: 0, siteHost: "tours.example.com" });
    const s = await site(0, before);
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await replaceChapter(s.deps, s.a.token, t, [1, 9, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await publishedFiles(s)).toEqual(sorted(await imagesOf(s.deps, t.tour_id)));
    const c = await changes(s.deps, s.a, t.tour_id);
    expect([c.status, c.json.previous]).toEqual([200, null]);
    await listed(s.deps, s.a.token, t.tour_id);
    expect((await send(s.deps, "POST", `/api/v1/tours/${t.tour_id}/unpublish`, { token: s.a.token })).status).toBe(204);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await before.migrate()).toEqual(["0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    await editCaption(s.deps, t.tour_id, 0, "After the migration");
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    let r: Call;
    do r = await send(s.deps, "DELETE", `/api/v1/tours/${t.tour_id}`, { token: s.a.token });
    while (r.status === 202);
    expect(r.status).toBe(200);
    expect(await publishedFiles(s)).toEqual([]);
  });
});

describe("the review's rework", () => {
  it("keep_previous false with a grace while a version is kept: the replaced live files are served within the grace, the discarded kept version's own files are due at once", SLOW, async () => {
    const s = await site(10 * MIN);
    const { t, a, b } = await aThenB(s);
    const aOnly = a.images.filter((k) => !b.images.includes(k));
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 3, 8, 5]);
    await publishAll(s.deps, s.a.token, t.tour_id, { keep_previous: false });
    const c = await imagesOf(s.deps, t.tour_id);
    const bReplaced = b.images.filter((k) => !c.includes(k));
    expect(bReplaced.length).toBeGreaterThan(0);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    for (const k of bReplaced) expect(await served(s.deps, k), k).toBe(200);
    for (const k of aOnly.filter((k) => !c.includes(k))) expect(await served(s.deps, k), k).toBe(404);
    expect((await rowsOf(s.deps, t.tour_id)).map((r) => r.image_key)).toEqual(sorted(bReplaced));
    expect(await publishedFiles(s)).toEqual(sorted([...c, ...bReplaced]));
  });

  it("a publish of the draft that is live already neither removes the version kept nor keeps the live one", SLOW, async () => {
    const s = await site();
    const { t, a } = await aThenB(s);
    expect((await changes(s.deps, s.a, t.tour_id)).json.keeps).toBe(false);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(a.images));
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...(await imagesOf(s.deps, t.tour_id))]));
    // With keep_previous false it removes the version kept all the same.
    await publishAll(s.deps, s.a.token, t.tour_id, { keep_previous: false });
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
  });

  it("the changes answer says whether the next publish keeps the version live now", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2]);
    expect((await changes(s.deps, s.a, t.tour_id)).json.keeps).toBe(false);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect((await changes(s.deps, s.a, t.tour_id)).json.keeps).toBe(false);
    await editCaption(s.deps, t.tour_id, 0, "Edited");
    expect((await changes(s.deps, s.a, t.tour_id)).json.keeps).toBe(true);
    const step = (await s.deps.db.first<{ id: string }>("SELECT id FROM step WHERE tour_id = ? LIMIT 1", [t.tour_id]))!.id;
    await s.deps.db.batch([forgetStatement(s.a.workspaceId, t.tour_id, step)]);
    expect((await changes(s.deps, s.a, t.tour_id)).json.keeps).toBe(false);
    await s.deps.db.run("DELETE FROM publish_forget");
    s.deps.config.publicImageBase = "https://images.example.com";
    expect((await changes(s.deps, s.a, t.tour_id)).json.keeps).toBe(false);
  });

  it("a mark is written only for a tour of the workspace named; the step need not exist", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1]);
    await s.deps.db.batch([forgetStatement(s.b.workspaceId, t.tour_id, "st_" + "0".repeat(24))]);
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM publish_forget"))!.n).toBe(0);
    await s.deps.db.batch([forgetStatement(s.a.workspaceId, t.tour_id, "st_" + "0".repeat(24))]);
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM publish_forget"))!.n).toBe(1);
  });

  it("keep_previous false on a call of a publish that has committed already removes the kept version before the answer", SLOW, async () => {
    const s = await site();
    const { t } = await aThenB(s);
    const live = (await snapshotOf(s.deps, t.tour_id))!.publish_id;
    expect((await keptRows(s.deps, t.tour_id)).length).toBe(1);
    const again = await publish(s.deps, s.a.token, t.tour_id, { publish_id: live, keep_previous: false });
    expect(again.status, again.text).toBe(200);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(await imagesOf(s.deps, t.tour_id)));
  });

  it("both routes are limited per workspace; a check that answers 202 counts", SLOW, async () => {
    const s = await site();
    const { t, a } = await aThenB(s);
    const window = s.clock.now - (s.clock.now % LIMITS_KEPT.request.windowMs);
    await s.deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?)", [LIMITS_KEPT.request.bucket, await workspaceKey(s.a.workspaceId), window, LIMITS_KEPT.request.most]);
    const r = await goBackOnce(s.deps, s.a, t.tour_id, a.id);
    expect([r.status, r.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await removePrevious(s.deps, s.a, t.tour_id)).status).toBe(429);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    // Another workspace's count is its own.
    const theirs = await aThenB(s, s.b);
    expect((await goBack(s.deps, s.b, theirs.t.tour_id, theirs.a.id)).status).toBe(200);
  });

  it("with PUBLIC_IMAGE_BASE set, a public tour cannot go back, and housekeeping removes what it kept from before", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    s.deps.config.publicImageBase = "https://images.example.com";
    const r = await goBack(s.deps, s.a, t.tour_id, a.id);
    expect([r.status, r.json.error]).toEqual([409, "no_previous_version"]);
    expect((await changes(s.deps, s.a, t.tour_id)).json.previous).toBeNull();
    await listed(s.deps, s.a.token, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(b.images));
  });

  it("the scheduled pass: a workspace whose clean-up fails never holds up the others, and the call budget sets how many are cleaned", SLOW, async () => {
    const s = await site();
    const one = await aThenB(s, s.a);
    const two = await aThenB(s, s.b);
    s.clock.now += KEEP_MS + MIN;
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      if (stmts.some((x) => (x.params ?? []).includes(s.a.workspaceId) && x.sql.includes("publish_job"))) throw new Error("this workspace's clean-up fails");
      return realBatch(stmts);
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    // Room for one workspace a run. The rotation starts at the failing workspace: it takes the one
    // place, fails, and the other waits.
    const oneRun = (start: string) => {
      let calls = 0;
      return publishedHousekeeping(s.deps, (cost) => (calls += cost) <= 6, KEPT_SWEEP_LIMIT, start);
    };
    expect(await oneRun(s.a.workspaceId)).toBe(0);
    expect((await keptRows(s.deps, two.t.tour_id)).length).toBe(1);
    // The next run starts just past it (the order wraps round): the failing one does not take the
    // first place again, and the other is cleaned.
    expect(await oneRun(s.a.workspaceId + "0")).toBe(1);
    s.deps.db.batch = realBatch;
    log.mockRestore();
    expect(await keptRows(s.deps, two.t.tour_id)).toEqual([]);
    expect((await keptRows(s.deps, one.t.tour_id)).length).toBe(1);
    // With room enough, one run takes every workspace due.
    expect(await publishedHousekeeping(s.deps, () => true)).toBe(1);
    expect(await keptRows(s.deps, one.t.tour_id)).toEqual([]);
  });

  it("expiry removes at most 50 kept versions a batch", SLOW, async () => {
    const s = await site();
    for (let i = 0; i < 51; i++) {
      const id = "tour_" + i.toString(16).padStart(24, "e");
      await s.deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'Old', ?, 'published', 1, 1)", [id, s.a.workspaceId, "zzzzzzzz" + "abcdefghijklmnopqrstuvwxyz234567"[i >> 5] + "abcdefghijklmnopqrstuvwxyz234567"[i & 31]]);
      await s.deps.db.run("INSERT INTO kept_version (tour_id, publish_id, data, published_at, kept_at, keep_until) VALUES (?, ?, '{}', 1, 1, 2)", [id, "pub_" + i.toString(16).padStart(24, "0")]);
    }
    const count = async () => (await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM kept_version"))!.n;
    await send(s.deps, "GET", "/api/v1/tours", { token: s.a.token });
    expect(await count()).toBe(1);
    await send(s.deps, "GET", "/api/v1/tours", { token: s.a.token });
    expect(await count()).toBe(0);
  });

  it("a commit whose answer is lost with a version kept: the publish looks, finds itself live, and the kept version is the one it replaced", SLOW, async () => {
    const s = await site();
    const { t, b } = await aThenB(s);
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 9, 4, 6]);
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    let lost = false;
    s.deps.db.batch = async (stmts) => {
      await realBatch(stmts);
      if (!lost && stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) {
        lost = true;
        throw new Error("connection lost after commit");
      }
    };
    const r = await publish(s.deps, s.a.token, t.tour_id);
    s.deps.db.batch = realBatch;
    expect(lost).toBe(true);
    expect(r.status, r.text).toBe(200);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([b.id]);
    expect(await keptKeys(s.deps, t.tour_id)).toEqual(sorted(b.images));
    expect(await publishedFiles(s)).toEqual(sorted([...b.images, ...(await imagesOf(s.deps, t.tour_id))]));
  });

  it("a commit that is undone leaves the kept version as it was", SLOW, async () => {
    const s = await site();
    const { t, a, b } = await aThenB(s);
    await replaceChapter(s.deps, s.a.token, t, [1, 2, 9, 4, 6]);
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      if (stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) throw new Error("database unavailable");
      return realBatch(stmts);
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await publish(s.deps, s.a.token, t.tour_id);
    s.deps.db.batch = realBatch;
    expect([409, 500]).toContain(r.status);
    expect((await snapshotOf(s.deps, t.tour_id))!.publish_id).toBe(b.id);
    expect((await keptRows(s.deps, t.tour_id)).map((x) => x.publish_id)).toEqual([a.id]);
    expect(await publishedFiles(s)).toEqual(sorted([...a.images, ...b.images]));
  });

  it("a restricted tour goes back with its text in private_data, the stub in data, and the title as it is now", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2, 3]);
    await switchTo(s.deps, s.a, t.tour_id, { access: "me" });
    await publishAll(s.deps, s.a.token, t.tour_id);
    const a = (await snapshotOf(s.deps, t.tour_id))!;
    await replaceChapter(s.deps, s.a.token, t, [1, 9, 3]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    const renamed = await send(s.deps, "PATCH", `/api/v1/tours/${t.tour_id}`, { token: s.a.token, headers: JSON_HEADERS, body: JSON.stringify({ title: "Private and renamed" }) });
    expect(renamed.status).toBe(200);
    expect((await goBack(s.deps, s.a, t.tour_id, a.publish_id)).status).toBe(200);
    const row = (await s.deps.db.first<{ data: string; private_data: string; publish_id: string }>("SELECT data, private_data, publish_id FROM snapshot WHERE tour_id = ?", [t.tour_id]))!;
    expect(row.publish_id).toBe(a.publish_id);
    expect(row.data).toBe('{"restricted":true}');
    expect(JSON.parse(row.private_data).title).toBe("Private and renamed");
    for (const k of await liveKeys(s.deps, t.tour_id)) expect(k.startsWith("v/")).toBe(true);
  });

  it("a live version without a publish id of today's shape (published before them) is not kept: its files retire as before", SLOW, async () => {
    const s = await site();
    const t = await uploadPics(s.deps, s.a.token, [1, 2]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    await s.deps.db.run("UPDATE snapshot SET publish_id = NULL WHERE tour_id = ?", [t.tour_id]);
    await replaceChapter(s.deps, s.a.token, t, [1, 9]);
    await publishAll(s.deps, s.a.token, t.tour_id);
    expect(await keptRows(s.deps, t.tour_id)).toEqual([]);
    expect(await publishedFiles(s)).toEqual(sorted(await imagesOf(s.deps, t.tour_id)));
  });
});
