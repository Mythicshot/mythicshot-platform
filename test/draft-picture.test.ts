// Picture edits in the web editor (card W3), on both targets: replacing one step's picture with a
// picture the browser made or the author chose, and adding a step from a picture. The browser
// draws; the server checks the file exactly as an uploaded step picture is checked (its type from
// its own bytes, its size, its sides and its SHA-256), never opens it, and stores it under a key
// of its own. What must hold: the step keeps everything but its picture; the storage allowance;
// a file shared with a duplicate is never deleted while a step still uses it; the old file is
// unreachable through the draft route at once and is removed by the clean-up once no step uses
// it; "hidden means gone": a picture changed to hide something (Obfuscate, Crop) changes every
// step that shows that file, and once published the original is unreachable at once, its old live
// address answering as retired with no grace; an app replace of the chapter in flight; the
// 400-step cap; revision-checked, paid-gated, counted as a change.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import type { Deps } from "../src/ports.ts";
import { MAX_PUBLISH_STEPS } from "../src/publish.ts";
import { LIMITS_DRAFT, workspaceKey } from "../src/rate.ts";
import { PENDING_PICTURE_MS } from "../src/draft-picture.ts";
import { clone, commit, createUpload, fixtures, jpeg, png, putStep, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";

const v2 = fixtures.v2 as Json;
const T0 = 1_800_000_000_000;
const JSON_HEADERS = { "content-type": "application/json" };
const SLOW = { timeout: 120_000 };
const GRACE = 10 * 60_000;

type Account = { workspaceId: string; userId: string; token: string };
type As = { token: string } | { headers: Record<string, string> };

async function setup(opts: { billing?: boolean; grace?: number } = {}) {
  const ctx = await makeDeps({ retiredGraceMs: opts.grace ?? 0 });
  let now = T0;
  ctx.deps.now = () => now;
  if (opts.billing === true) withBilling(ctx.deps, BILLING_ALL);
  await seedAccount(ctx.deps, { admin: true });
  const a: Account = await seedAccount(ctx.deps);
  const b: Account = await seedAccount(ctx.deps);
  return { ...ctx, a, b, sa: await sessionOf(ctx.deps, a.userId), advance: (ms: number) => (now += ms) };
}

afterEach(() => vi.restoreAllMocks());

const opts = (as: As, body?: unknown) => {
  const base = "token" in as ? { token: as.token, headers: {} as Record<string, string> } : { headers: { ...as.headers } };
  if (body === undefined) return base;
  if (body instanceof Uint8Array) return { ...base, body, headers: { ...base.headers, "content-type": "application/octet-stream" } };
  return { ...base, body: typeof body === "string" ? body : JSON.stringify(body), headers: { ...base.headers, ...JSON_HEADERS } };
};
const query = (q: Record<string, string | number | undefined>) => {
  const parts = Object.entries(q).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${encodeURIComponent(String(v))}`]));
  return parts.length === 0 ? "" : "?" + parts.join("&");
};
const readDraft = (deps: Deps, as: As, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/draft`, opts(as));
type PicQuery = { revision: number | string; sha256?: string; hide?: string; crop?: string; after?: string };
async function withHash(bytes: Uint8Array, q: PicQuery): Promise<PicQuery> {
  return Object.hasOwn(q, "sha256") ? q : { ...q, sha256: await sha256Hex(bytes) };
}
const replacePicture = async (deps: Deps, as: As, tourId: string, stepId: string, bytes: Uint8Array, q: PicQuery) =>
  send(deps, "PUT", `/api/v1/tours/${tourId}/steps/${stepId}/image${query(await withHash(bytes, q))}`, opts(as, bytes));
const addStep = async (deps: Deps, as: As, tourId: string, chapterId: string, bytes: Uint8Array, q: PicQuery) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/chapters/${chapterId}/steps${query(await withHash(bytes, q))}`, opts(as, bytes));
const duplicate = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "POST", `/api/v1/tours/${tourId}/steps/${stepId}/duplicate`, opts(as, body));
const editStep = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "PATCH", `/api/v1/tours/${tourId}/steps/${stepId}`, opts(as, body));
const setSteps = (deps: Deps, as: As, tourId: string, chapterId: string, body: unknown) => send(deps, "PUT", `/api/v1/tours/${tourId}/chapters/${chapterId}/steps`, opts(as, body));
const usage = async (deps: Deps, token: string) => (await send(deps, "GET", "/api/v1/usage", { token })).json;
const changes = async (deps: Deps, as: As, tourId: string) => (await send(deps, "GET", `/api/v1/tours/${tourId}/changes`, opts(as))).json;
const publish = (deps: Deps, token: string, tourId: string, publishId?: string) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/publish`, publishId === undefined ? { token } : { token, body: JSON.stringify({ publish_id: publishId }), headers: JSON_HEADERS });
async function publishAll(deps: Deps, token: string, tourId: string): Promise<Call> {
  let r = await publish(deps, token, tourId);
  while (r.status === 202) r = await publish(deps, token, tourId, r.json.publish_id);
  expect(r.status, r.text).toBe(200);
  return r;
}
const snapshotOf = async (deps: Deps, tourId: string) => JSON.parse((await deps.db.first<{ data: string }>("SELECT data FROM snapshot WHERE tour_id = ?", [tourId]))!.data) as Json;
const keyOf = async (deps: Deps, stepId: string) => (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE id = ?", [stepId]))?.k ?? null;
const rowOf = async (deps: Deps, stepId: string) => deps.db.first<Json>("SELECT image_key, image_type, width, height, bytes, sha256 FROM step WHERE id = ?", [stepId]);

async function everything(ctx: { deps: Deps; draftKeys: () => Promise<string[]>; publicKeys: () => Promise<string[]> }) {
  const out: Json = {};
  for (const t of ["tour", "chapter", "step", "replaced_object", "upload", "upload_step", "snapshot", "snapshot_object", "public_object", "publish_job"]) {
    out[t] = await ctx.deps.db.all(`SELECT * FROM ${t} ORDER BY rowid`);
  }
  out.drafts = await ctx.draftKeys();
  out.public = await ctx.publicKeys();
  return out;
}

function smallManifest(pics: number[], title: string): Json {
  const m = clone(v2);
  m.title = title;
  m.steps = pics.map((_, i) => ({ ...clone(v2.steps[1]), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120 }));
  return m;
}
async function smallTour(deps: Deps, token: string, pics: number[], title = "Small"): Promise<{ tour_id: string; chapter_id: string }> {
  const m = smallManifest(pics, title);
  const created = await createUpload(deps, token, m, { kind: "new" });
  expect(created.status, created.text).toBe(201);
  for (let i = 0; i < pics.length; i++) expect((await putStep(deps, token, created.json.upload_id, i + 1, stepImage(m.steps[i], pics[i]))).status).toBe(204);
  const done = await commit(deps, token, created.json.upload_id);
  expect(done.status, done.text).toBe(201);
  return done.json;
}
/** The picture as the small tour's steps have it: 64 x 64, 120 bytes, the fill telling them apart. */
const smallPicture = (fill: number) => png(64, 64, 120, fill);

describe("replace a step's picture", SLOW, () => {
  it("the step keeps its id, card, pulse, spotlight, notes and settings and takes the new picture's key, type, size, bytes and hash; the old file goes; the draft route serves the new one at once", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps as Json[];
    const carded = await editStep(deps, a, t.tour_id, s1.id, { revision: d.revision, card: { title: "Kept", anchor: "point", point: { x: 20, y: 30 } }, advance: "anywhere", zoom: true });
    expect(carded.status, carded.text).toBe(200);
    const before = carded.json.step as Json;
    const oldKey = (await keyOf(deps, s1.id))!;
    const usedBefore = (await usage(deps, a.token)).used_bytes;

    const pic = jpeg(80, 40, 300, 7);
    const r = await replacePicture(deps, a, t.tour_id, s1.id, pic, { revision: carded.json.revision });
    expect(r.status, r.text).toBe(200);
    expect(r.json.revision).toBe(carded.json.revision + 1);
    expect(r.json.steps).toEqual([{ ...before, width: 80, height: 40, picture: r.json.steps[0].picture }]);
    expect(r.json.steps[0].picture).not.toBe(before.picture);
    const row = (await rowOf(deps, s1.id))!;
    expect(row).toEqual({ image_key: row.image_key, image_type: "jpg", width: 80, height: 40, bytes: 300, sha256: await sha256Hex(pic) });
    expect(row.image_key).toMatch(/^u\/up_[0-9a-f]{24}\/step-000\.jpg$/);
    expect(row.image_key).not.toBe(oldKey);
    // The draft as read again: the step is the answered one.
    const again = (await readDraft(deps, a, t.tour_id)).json;
    expect(again.revision).toBe(r.json.revision);
    expect(again.chapters[0].steps[0]).toEqual(r.json.steps[0]);
    expect(again.chapters[0].steps[1]).toEqual(s2);
    // The draft route serves the new bytes at once, with the type read from them; the old file is gone, and nothing waits.
    const got = await send(deps, "GET", s1.image, opts(a));
    expect([got.status, got.headers.get("content-type"), got.headers.get("cache-control")]).toEqual([200, "image/jpeg", "private, no-store"]);
    expect(got.bytes).toEqual(pic);
    expect(await ctx.draftKeys()).not.toContain(oldKey);
    expect(await ctx.draftKeys()).toContain(row.image_key);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    // The count follows the step: 300 bytes in the place of 120.
    expect((await usage(deps, a.token)).used_bytes).toBe(usedBefore - 120 + 300);
  });

  it("refuses what an uploaded step picture is refused, a hash that is not the file's, a malformed query, and a stale revision, each changing nothing and storing nothing", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id as string;
    const snap = await everything(ctx);
    const pic = smallPicture(9);
    const cases: [string, Promise<Call>, number, string][] = [
      ["not a picture", replacePicture(deps, a, t.tour_id, s1, new TextEncoder().encode("<html>not a picture</html>"), { revision: d.revision }), 400, "bad_image"],
      ["a GIF", replacePicture(deps, a, t.tour_id, s1, new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0]), { revision: d.revision }), 400, "bad_image"],
      ["over 4096 pixels", replacePicture(deps, a, t.tour_id, s1, png(4097, 10, 200), { revision: d.revision }), 400, "bad_image"],
      ["over 2,000,000 bytes", replacePicture(deps, a, t.tour_id, s1, png(64, 64, 2_000_001), { revision: d.revision }), 413, "too_large"],
      ["a hash of other bytes", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision, sha256: "0".repeat(64) }), 400, "bad_image"],
      ["no hash", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision, sha256: undefined as unknown as string }), 400, "bad_request"],
      ["a hash in capitals", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision, sha256: (await sha256Hex(pic)).toUpperCase() }), 400, "bad_request"],
      ["no revision", replacePicture(deps, a, t.tour_id, s1, pic, { revision: "" }), 400, "bad_request"],
      ["a revision that is not a number", replacePicture(deps, a, t.tour_id, s1, pic, { revision: "3x" }), 400, "bad_request"],
      ["hide that is not 1", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision, hide: "yes" }), 400, "bad_request"],
      ["a crop that is not four whole numbers", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision, crop: "0,0,64" }), 400, "bad_request"],
      ["a field it does not know", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision, after: s1 }), 400, "bad_request"],
      ["a crop outside the picture", replacePicture(deps, a, t.tour_id, s1, png(32, 32, 120), { revision: d.revision, crop: "40,40,32,32" }), 400, "bad_request"],
      ["a crop whose size is not the file's", replacePicture(deps, a, t.tour_id, s1, png(32, 32, 120), { revision: d.revision, crop: "0,0,30,32" }), 400, "bad_image"],
      ["a stale revision", replacePicture(deps, a, t.tour_id, s1, pic, { revision: d.revision - 1 }), 409, "tour_changed"],
    ];
    for (const [what, p, status, error] of cases) {
      const r = await p;
      expect([r.status, r.json?.error], what).toEqual([status, error]);
    }
    expect(await everything(ctx)).toEqual(snap);
  });

  it("another workspace's tour or step answers exactly as one that does not exist, whatever is sent, and the plan is asked about the caller's own tour only", async () => {
    const ctx = await setup({ billing: true });
    const { deps, a, b } = ctx;
    // Both on a paid footing first (exempt from billing), as the plan is asked of them.
    await deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id IN (?, ?)", [a.workspaceId, b.workspaceId]);
    const mine = await smallTour(deps, a.token, [1]);
    const theirs = await smallTour(deps, b.token, [2]);
    const md = (await readDraft(deps, a, mine.tour_id)).json;
    const td = (await readDraft(deps, b, theirs.tour_id)).json;
    const mineStep = md.chapters[0].steps[0].id as string;
    const theirStep = td.chapters[0].steps[0].id as string;
    const snap = await everything(ctx);
    const pic = smallPicture(5);
    const none = "tour_" + "0".repeat(24);
    const noStep = "st_" + "0".repeat(24);
    const pairs: [Call, Call][] = [
      [await replacePicture(deps, a, theirs.tour_id, theirStep, pic, { revision: td.revision }), await replacePicture(deps, a, none, theirStep, pic, { revision: td.revision })],
      [await replacePicture(deps, a, mine.tour_id, theirStep, pic, { revision: md.revision }), await replacePicture(deps, a, mine.tour_id, noStep, pic, { revision: md.revision })],
      [await replacePicture(deps, a, theirs.tour_id, mineStep, pic, { revision: td.revision }), await replacePicture(deps, a, none, mineStep, pic, { revision: td.revision })],
      [await addStep(deps, a, theirs.tour_id, theirs.chapter_id, pic, { revision: td.revision }), await addStep(deps, a, none, theirs.chapter_id, pic, { revision: td.revision })],
      [await addStep(deps, a, mine.tour_id, theirs.chapter_id, pic, { revision: md.revision }), await addStep(deps, a, mine.tour_id, "ch_" + "0".repeat(24), pic, { revision: md.revision })],
      [await addStep(deps, a, mine.tour_id, mine.chapter_id, pic, { revision: md.revision, after: theirStep }), await addStep(deps, a, mine.tour_id, mine.chapter_id, pic, { revision: md.revision, after: noStep })],
    ];
    for (const [theirsAnswer, noneAnswer] of pairs) {
      expect(theirsAnswer.status).toBe(404);
      expect(theirsAnswer.text).toBe(noneAnswer.text);
    }
    expect(await everything(ctx)).toEqual(snap);
    // A trial is refused for its own tour, and still answers 404 for one that is not its own.
    await deps.db.run("UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL WHERE id = ?", [a.workspaceId]);
    const own = await replacePicture(deps, a, mine.tour_id, mineStep, pic, { revision: md.revision });
    expect([own.status, own.json.error]).toEqual([402, "editor_not_in_plan"]);
    expect((await addStep(deps, a, mine.tour_id, mine.chapter_id, pic, { revision: md.revision })).json.error).toBe("editor_not_in_plan");
    expect((await replacePicture(deps, a, theirs.tour_id, theirStep, pic, { revision: td.revision })).status).toBe(404);
    expect(await everything(ctx)).toEqual(snap);
  });

  it("needs room for what the change adds: refused with storage_full, storing nothing; a smaller picture always fits", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id as string;
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [2 * 120 + 50, a.workspaceId]);
    const snap = await everything(ctx);
    const big = png(64, 64, 300, 3);
    const r = await replacePicture(deps, a, t.tour_id, s1, big, { revision: d.revision });
    expect(r.status, r.text).toBe(413);
    expect(r.json).toEqual({
      error: "storage_full",
      detail: "this picture needs 180 bytes of room, but the workspace has 50 bytes left of its 290 bytes allowance. Nothing was uploaded. Delete what you no longer need, or ask the site's admin for more room",
      used_bytes: 240,
      allowance_bytes: 290,
      needed_bytes: 180,
    });
    expect(await everything(ctx)).toEqual(snap);
    // A picture that adds 50 bytes fits exactly; one smaller than the old fits too.
    const fits = await replacePicture(deps, a, t.tour_id, s1, png(64, 64, 170, 3), { revision: d.revision });
    expect(fits.status, fits.text).toBe(200);
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [100, a.workspaceId]);
    const smaller = await replacePicture(deps, a, t.tour_id, s1, png(64, 64, 100, 3), { revision: fits.json.revision });
    expect(smaller.status, smaller.text).toBe(200);
  });

  it("a request cut off after its file was stored leaves no file behind for good: the clean-up takes it once its moment has passed", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];
    const keysBefore = await ctx.draftKeys();
    // The change's batch never reaches the database: the request ends with an error after the file was stored.
    const real = deps.db.batch.bind(deps.db);
    const spy = vi.spyOn(deps.db, "batch").mockImplementationOnce(async () => {
      throw new Error("cut off");
    });
    expect((await replacePicture(deps, a, t.tour_id, s1, smallPicture(8), { revision: d.revision })).status).toBe(500);
    spy.mockImplementation(real);
    const stray = (await ctx.draftKeys()).filter((k) => !keysBefore.includes(k));
    expect(stray).toHaveLength(1);
    // Not yet: a request still under way may finish within its moment (the tour list runs the clean-up).
    expect((await send(deps, "GET", "/api/v1/tours", { token: a.token })).status).toBe(200);
    expect(await ctx.draftKeys()).toContain(stray[0]);
    // A picture change still finishes within its moment.
    const early = await replacePicture(deps, a, t.tour_id, s2, smallPicture(7), { revision: d.revision });
    expect(early.status, early.text).toBe(200);
    expect(await ctx.draftKeys()).toContain(stray[0]);
    // Once its moment has passed, the next clean-up removes it.
    ctx.advance(PENDING_PICTURE_MS + 1);
    expect((await send(deps, "GET", "/api/v1/tours", { token: a.token })).status).toBe(200);
    expect(await ctx.draftKeys()).not.toContain(stray[0]);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
  });

  it("counts as one of the workspace's changes of tour drafts, refused past the hour's count with retry-after", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const window = T0 - (T0 % LIMITS_DRAFT.change.windowMs);
    await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [LIMITS_DRAFT.change.bucket, await workspaceKey(a.workspaceId), window, LIMITS_DRAFT.change.most]);
    const snap = await everything(ctx);
    for (const r of [await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(4), { revision: d.revision }), await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(4), { revision: d.revision })]) {
      expect([r.status, r.json.error]).toEqual([429, "too_many_changes"]);
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect(await everything(ctx)).toEqual(snap);
  });
});

describe("replace a picture that a duplicate shares", SLOW, () => {
  it("a plain replace changes the one step: the copy keeps the file, which is never deleted while it uses it, and goes once the copy is removed", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];
    const shared = (await keyOf(deps, s1))!;
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    const copy = dup.json.step.id as string;
    const r = await replacePicture(deps, a, t.tour_id, s1, png(64, 64, 200, 6), { revision: dup.json.revision });
    expect(r.status, r.text).toBe(200);
    expect(r.json.steps.map((s: Json) => s.id)).toEqual([s1]);
    expect(await keyOf(deps, copy)).toBe(shared);
    expect(await keyOf(deps, s1)).not.toBe(shared);
    expect(await ctx.draftKeys()).toContain(shared);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    expect((await send(deps, "GET", `/api/v1/tours/${t.tour_id}/steps/${copy}/image`, opts(a))).bytes).toEqual(smallPicture(1));
    // The copy still holds the old picture's 120 bytes, the step its new 200.
    expect((await usage(deps, a.token)).used_bytes).toBe(120 + 200 + 120);
    // The copy goes: no step uses the old file any more, so it is deleted.
    const removed = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: r.json.revision, steps: [s1, s2] });
    expect(removed.status, removed.text).toBe(200);
    expect(await ctx.draftKeys()).not.toContain(shared);
  });

  it("hidden means gone: an obfuscated picture changes every step that shows the file, the original draft file goes at once, and after Publish the original's live files answer as retired at once, for the copy that was never edited too", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d0.chapters[0].steps.map((s: Json) => s.id) as string[];
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d0.revision });
    const copy = dup.json.step.id as string;
    // The copy has a card of its own, which it keeps.
    const carded = await editStep(deps, a, t.tour_id, copy, { revision: dup.json.revision, card: { title: "The copy's own", anchor: "none" } });
    await publishAll(deps, a.token, t.tour_id);
    const live = await snapshotOf(deps, t.tour_id);
    const [liveS1, liveCopy, liveS2] = live.chapters[0].steps.map((s: Json) => s.image) as string[];
    for (const key of [liveS1, liveCopy, liveS2]) expect((await send(deps, "GET", `/${key}`)).status, key).toBe(200);
    const original = (await keyOf(deps, s1))!;

    const hidden = png(64, 64, 140, 0xaa);
    const r = await replacePicture(deps, a, t.tour_id, s1, hidden, { revision: carded.json.revision, hide: "1" });
    expect(r.status, r.text).toBe(200);
    // Both steps that showed the file take the new picture, each keeping its own card.
    expect(r.json.steps.map((s: Json) => s.id)).toEqual([s1, copy]);
    expect(r.json.steps[1].card.title).toBe("The copy's own");
    expect(await keyOf(deps, copy)).toBe(await keyOf(deps, s1));
    expect(await ctx.draftKeys()).not.toContain(original);
    for (const id of [s1, copy]) expect((await send(deps, "GET", `/api/v1/tours/${t.tour_id}/steps/${id}/image`, opts(a))).bytes).toEqual(hidden);
    // Viewers see the live version until Publish.
    expect((await send(deps, "GET", `/${liveS1}`)).bytes).toEqual(smallPicture(1));

    await publishAll(deps, a.token, t.tour_id);
    const now = await snapshotOf(deps, t.tour_id);
    const images = now.chapters[0].steps.map((s: Json) => s.image) as string[];
    expect(images[0]).not.toBe(liveS1);
    expect(images[1]).not.toBe(liveCopy);
    // The unchanged step keeps its live file and address.
    expect(images[2]).toBe(liveS2);
    for (const key of images.slice(0, 2)) expect((await send(deps, "GET", `/${key}`)).bytes).toEqual(hidden);
    // The original's two live files: unreachable at once, with no grace, and deleted by the next clean-up.
    for (const key of [liveS1, liveCopy]) expect((await send(deps, "GET", `/${key}`)).status, key).toBe(404);
    const due = await deps.db.all<{ image_key: string; delete_after: number }>("SELECT image_key, delete_after FROM public_object WHERE state = 'retired' ORDER BY image_key");
    expect(due.map((x) => x.delete_after).every((v) => v <= T0)).toBe(true);
    await send(deps, "GET", "/api/v1/tours", { token: a.token });
    const publicNow = await ctx.publicKeys();
    for (const key of [liveS1, liveCopy]) expect(publicNow).not.toContain(key);
    // Nothing of the original is kept anywhere: no row names it, no store holds it.
    const all = JSON.stringify(await everything(ctx));
    expect(all).not.toContain(original);
    for (const key of [liveS1, liveCopy]) expect(all).not.toContain(key);
  });

  it("a replace that hides nothing keeps the old live address for the grace, as any re-publish does", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    await publishAll(deps, a.token, t.tour_id);
    const before = (await snapshotOf(deps, t.tour_id)).chapters[0].steps[0].image as string;
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const r = await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(3), { revision: d.revision });
    expect(r.status, r.text).toBe(200);
    await publishAll(deps, a.token, t.tour_id);
    expect((await send(deps, "GET", `/${before}`)).status).toBe(200);
    ctx.advance(GRACE + 1);
    expect((await send(deps, "GET", `/${before}`)).status).toBe(404);
  });

  it("a crop hides what it cuts away: every step of the file takes the cropped picture, and its pulse, spotlight, notes, card point and recorded click are moved onto the same content, what falls outside dropped or held to the edge", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d0.chapters[0].steps[0] as Json;
    // 64 x 64; the click at (10%, 25%) is (6.4, 16) px; the bubble at (55%, 60%) 30% x 15.5% with its tail on the click.
    const set = await editStep(deps, a, t.tour_id, s1.id, { revision: d0.revision, spotlight: { x: 0, y: 0, w: 50, h: 50 }, card: { title: "Here", anchor: "point", point: { x: 90, y: 90 } } });
    expect(set.status, set.text).toBe(200);
    const dup = await duplicate(deps, a, t.tour_id, s1.id, { revision: set.json.revision });
    await publishAll(deps, a.token, t.tour_id);
    const liveKeys = (await snapshotOf(deps, t.tour_id)).chapters[0].steps.map((s: Json) => s.image) as string[];
    // The left half: x 0..32, y 0..64.
    const cropped = png(32, 64, 110, 0x55);
    const r = await replacePicture(deps, a, t.tour_id, s1.id, cropped, { revision: dup.json.revision, crop: "0,0,32,64" });
    expect(r.status, r.text).toBe(200);
    expect(r.json.steps.map((s: Json) => s.id)).toEqual([s1.id, dup.json.step.id]);
    for (const st of r.json.steps as Json[]) {
      expect([st.width, st.height]).toEqual([32, 64]);
      expect(st.click).toEqual({ x: 20, y: 25 });
      expect(st.recorded_click).toEqual({ x: 20, y: 25 });
      expect(st.spotlight).toEqual({ x: 0, y: 0, w: 100, h: 50 });
      // The bubble lay right of the middle (55%..85% across): it is cut away.
      expect(st.notes).toEqual([]);
      expect(st.card.point).toEqual({ x: 100, y: 90 });
    }
    expect((await readDraft(deps, a, t.tour_id)).json.chapters[0].steps).toEqual(r.json.steps);
    await publishAll(deps, a.token, t.tour_id);
    for (const key of liveKeys) expect((await send(deps, "GET", `/${key}`)).status, key).toBe(404);
  });
});

describe("replace a picture: other changes around it", SLOW, () => {
  it("cancels an app replace of the chapter still being uploaded, which could reuse the picture going away", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const m = smallManifest([1, 2], "Again");
    const pics = [stepImage(m.steps[0], 1), stepImage(m.steps[1], 2)];
    const created = await send(deps, "POST", "/api/v1/uploads", {
      token: a.token,
      body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256: [await sha256Hex(pics[0]), await sha256Hex(pics[1])] }),
      headers: JSON_HEADERS,
    });
    expect(created.status, created.text).toBe(201);
    expect(created.json.have).toEqual([1, 2]);
    const r = await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(9), { revision: d.revision, hide: "1" });
    expect(r.status, r.text).toBe(200);
    const done = await commit(deps, a.token, created.json.upload_id);
    expect(done.status, done.text).toBe(404);
    // The tour is the web editor's: its new picture stays.
    expect((await send(deps, "GET", `/api/v1/tours/${t.tour_id}/steps/${d.chapters[0].steps[0].id}/image`, opts(a))).bytes).toEqual(smallPicture(9));
  });

  it("makes the app's next replace answer other_changes, as any change of the draft does", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    await publishAll(deps, a.token, t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    expect((await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(9), { revision: d.revision })).status).toBe(200);
    const m = smallManifest([4], "Again");
    const created = await createUpload(deps, a.token, m, { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id });
    expect((await putStep(deps, a.token, created.json.upload_id, 1, stepImage(m.steps[0], 4))).status).toBe(204);
    const done = await commit(deps, a.token, created.json.upload_id);
    expect([done.status, done.json.publish]).toEqual([201, "other_changes"]);
  });
});

describe("add a step from a picture", SLOW, () => {
  it("puts a new step with no card right after the given one, or at the end of the chapter, with the picture's size; the revision moves on by one and the picture counts", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];
    const usedBefore = (await usage(deps, a.token)).used_bytes;
    const pic = png(100, 50, 400, 4);
    const r = await addStep(deps, a, t.tour_id, t.chapter_id, pic, { revision: d.revision, after: s1 });
    expect(r.status, r.text).toBe(201);
    const made = r.json.step as Json;
    expect(made).toEqual({ id: made.id, width: 100, height: 50, image: `/api/v1/tours/${t.tour_id}/steps/${made.id}/image`, picture: expect.stringMatching(/^[0-9a-f]{16}$/), recorded_click: null, click: null, spotlight: null, notes: [], card: null, advance: "hotspot", zoom: null });
    expect(r.json.revision).toBe(d.revision + 1);
    expect(r.json.chapter.steps.map((s: Json) => s.id)).toEqual([s1, made.id, s2]);
    expect((await send(deps, "GET", made.image, opts(a))).bytes).toEqual(pic);
    expect((await usage(deps, a.token)).used_bytes).toBe(usedBefore + 400);
    const end = await addStep(deps, a, t.tour_id, t.chapter_id, jpeg(20, 20, 200, 4), { revision: r.json.revision });
    expect(end.status, end.text).toBe(201);
    expect(end.json.chapter.steps.map((s: Json) => s.id)).toEqual([s1, made.id, s2, end.json.step.id]);
    expect((await readDraft(deps, a, t.tour_id)).json.chapters[0]).toEqual(end.json.chapter);
  });

  it("refuses a tour at the most steps a publish takes, no room, a stale revision and a malformed query, changing nothing", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id as string;
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [150, a.workspaceId]);
    let snap = await everything(ctx);
    const full = await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(2), { revision: d.revision });
    expect([full.status, full.json.error, full.json.needed_bytes]).toEqual([413, "storage_full", 120]);
    expect((await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(2), { revision: d.revision - 1 })).json.error).toBe("tour_changed");
    expect((await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(2), { revision: d.revision, hide: "1" })).json.error).toBe("bad_request");
    expect((await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(2), { revision: d.revision, after: "nope" })).json).toEqual({ error: "not_found", detail: "no such step" });
    expect(await everything(ctx)).toEqual(snap);
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = NULL WHERE id = ?", [a.workspaceId]);
    await deps.db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, notes)
       SELECT 'st_' || printf('%024x', i), s.tour_id, s.chapter_id, s.position + i, s.image_key, s.image_type, s.width, s.height, s.bytes, '[]' FROM n, step s WHERE s.id = ?`,
      [MAX_PUBLISH_STEPS - 1, s1],
    );
    snap = await everything(ctx);
    const many = await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(2), { revision: d.revision });
    expect([many.status, many.json.error]).toEqual([400, "too_many_steps"]);
    expect(await everything(ctx)).toEqual(snap);
  });

  it("an app replace of the chapter afterwards takes the added step out with the rest, and its file goes", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const r = await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(6), { revision: d.revision });
    const key = (await keyOf(deps, r.json.step.id))!;
    const m = smallManifest([4], "Again");
    const created = await createUpload(deps, a.token, m, { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id });
    expect((await putStep(deps, a.token, created.json.upload_id, 1, stepImage(m.steps[0], 4))).status).toBe(204);
    expect((await commit(deps, a.token, created.json.upload_id)).status).toBe(201);
    expect(await ctx.draftKeys()).not.toContain(key);
  });
});

describe("the list of changes", SLOW, () => {
  it("names steps whose picture changed, with their bytes, and steps added; Publish leaves nothing to list", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    await publishAll(deps, a.token, t.tour_id);
    expect((await changes(deps, a, t.tour_id)).steps.picture).toBe(0);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const r = await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, png(64, 64, 2048, 3), { revision: d.revision });
    const added = await addStep(deps, a, t.tour_id, t.chapter_id, smallPicture(5), { revision: r.json.revision });
    expect(added.status, added.text).toBe(201);
    const c = await changes(deps, a, t.tour_id);
    expect([c.steps.picture, c.picture_bytes, c.steps.added]).toEqual([1, 2048, 1]);
    await publishAll(deps, a.token, t.tour_id);
    const after = await changes(deps, a, t.tour_id);
    expect([after.steps.picture, after.picture_bytes, after.steps.added]).toEqual([0, 0, 0]);
  });
});

describe("rework (review of card W3)", SLOW, () => {
  const liveOf = async (deps: Deps, tourId: string) => (await snapshotOf(deps, tourId)).chapters.flatMap((c: Json) => c.steps.map((s: Json) => [s.id, s.image])) as [string, string][];

  it("S1: an older live copy of the hidden picture, retired by an earlier publish and still in its grace, stops answering at the publish after the hide", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d0.chapters[0].steps.map((s: Json) => s.id) as string[];
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d0.revision });
    const copy = dup.json.step.id as string;
    await publishAll(deps, a.token, t.tour_id);
    const first = new Map(await liveOf(deps, t.tour_id));
    // The copy goes and the tour is published: the copy's live file of the original is retired, in its grace.
    const removed = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: dup.json.revision, steps: [s1, s2] });
    await publishAll(deps, a.token, t.tour_id);
    expect((await send(deps, "GET", `/${first.get(copy)}`)).status).toBe(200);
    // Hidden, then published within that grace: both old addresses of the original answer 404 at once.
    const h = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x33), { revision: removed.json.revision, hide: "1" });
    expect(h.status, h.text).toBe(200);
    await publishAll(deps, a.token, t.tour_id);
    expect((await send(deps, "GET", `/${first.get(s1)}`)).status).toBe(404);
    expect((await send(deps, "GET", `/${first.get(copy)}`)).status).toBe(404);
  });

  it("S1: live files whose source is not known (as an access switch leaves them) retire with no grace at the publish after a hide", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    await publishAll(deps, a.token, t.tour_id);
    const live = await liveOf(deps, t.tour_id);
    await deps.db.run("UPDATE snapshot_object SET source_key = NULL, source_sha256 = NULL WHERE tour_id = ?", [t.tour_id]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    expect((await replacePicture(deps, a, t.tour_id, live[0][0], smallPicture(0x44), { revision: d.revision, hide: "1" })).status).toBe(200);
    await publishAll(deps, a.token, t.tour_id);
    for (const [, image] of live) expect((await send(deps, "GET", `/${image}`)).status, image).toBe(404);
  });

  it("S2: a publish started before a hide can never finish and put the original live", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const pics = Array.from({ length: 14 }, (_, i) => i + 1);
    const t = await smallTour(deps, a.token, pics);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id as string;
    const started = await publish(deps, a.token, t.tour_id);
    expect(started.status, started.text).toBe(202);
    const h = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x55), { revision: d.revision, hide: "1" });
    expect(h.status, h.text).toBe(200);
    // The job was cancelled: driving it on puts nothing live.
    let r = await publish(deps, a.token, t.tour_id, started.json.publish_id);
    for (let i = 0; r.status === 202 && i < 20; i++) r = await publish(deps, a.token, t.tour_id, r.json.publish_id);
    expect(await deps.db.first("SELECT tour_id FROM snapshot WHERE tour_id = ?", [t.tour_id])).toBeNull();
    // A fresh publish puts the hidden picture live.
    await publishAll(deps, a.token, t.tour_id);
    const now = new Map(await liveOf(deps, t.tour_id));
    expect((await send(deps, "GET", `/${now.get(s1)}`)).bytes).toEqual(smallPicture(0x55));
  });

  it("S3: a picture being stored counts against the allowance until its row goes, and the scheduled clean-up removes a left file once its moment has passed", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const before = (await usage(deps, a.token)).used_bytes;
    const real = deps.db.batch.bind(deps.db);
    const spy = vi.spyOn(deps.db, "batch").mockImplementationOnce(async () => {
      throw new Error("cut off");
    });
    expect((await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, png(64, 64, 500, 9), { revision: d.revision })).status).toBe(500);
    spy.mockImplementation(real);
    expect((await usage(deps, a.token)).used_bytes).toBe(before + 500);
    const keys = await ctx.draftKeys();
    ctx.advance(PENDING_PICTURE_MS + 1);
    const { scheduledParts } = await import("../src/scheduled.ts");
    await scheduledParts(deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, () => {}, () => {}).storage();
    expect((await ctx.draftKeys()).length).toBe(keys.length - 1);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    expect((await usage(deps, a.token)).used_bytes).toBe(before);
  });

  it("S4: a change whose stored file's row is within a minute of its time is refused, and its file goes", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const keys = await ctx.draftKeys();
    const real = deps.drafts.put.bind(deps.drafts);
    vi.spyOn(deps.drafts, "put").mockImplementation(async (k, b, m) => {
      await real(k, b, m);
      ctx.advance(PENDING_PICTURE_MS - 30_000);
    });
    const r = await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(9), { revision: d.revision });
    expect([r.status, r.json.error]).toEqual([409, "tour_changed"]);
    expect(await ctx.draftKeys()).toEqual(keys);
    expect((await readDraft(deps, a, t.tour_id)).json.revision).toBe(d.revision);
  });

  it("S7: a tour deleted while its picture was being stored leaves no file", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const real = deps.drafts.put.bind(deps.drafts);
    vi.spyOn(deps.drafts, "put").mockImplementation(async (k, b, m) => {
      await real(k, b, m);
      // The tour row goes in the moment after the file landed (its delete's rows with it).
      await deps.db.batch([
        { sql: "DELETE FROM replaced_object WHERE tour_id = ?", params: [t.tour_id] },
        { sql: "DELETE FROM step WHERE tour_id = ?", params: [t.tour_id] },
        { sql: "DELETE FROM chapter WHERE tour_id = ?", params: [t.tour_id] },
        { sql: "DELETE FROM tour WHERE id = ?", params: [t.tour_id] },
      ]);
    });
    const r = await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(9), { revision: d.revision });
    expect(r.status).toBe(404);
    for (const k of await ctx.draftKeys()) expect(k).not.toMatch(/step-000/);
  });

  it("B4: the draft names each step's picture, the same for steps that share one; a change that landed answers 200 with the steps that still exist when one went meanwhile", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const [s1] = d0.chapters[0].steps.map((s: Json) => s.id) as string[];
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d0.revision });
    const copy = dup.json.step.id as string;
    const d1 = (await readDraft(deps, a, t.tour_id)).json;
    const pic = (id: string) => (d1.chapters[0].steps as Json[]).find((s) => s.id === id)!.picture;
    expect(pic(s1)).toMatch(/^[0-9a-f]{16}$/);
    expect(pic(copy)).toBe(pic(s1));
    expect(pic(d1.chapters[0].steps[2].id)).not.toBe(pic(s1));
    // The copy is removed by someone else right after the hide lands (while its old file is cleaned up).
    const realDelete = deps.drafts.delete.bind(deps.drafts);
    vi.spyOn(deps.drafts, "delete").mockImplementationOnce(async (keys) => {
      await deps.db.run("DELETE FROM step WHERE id = ?", [copy]);
      return realDelete(keys);
    });
    const r = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x66), { revision: dup.json.revision, hide: "1" });
    expect(r.status, r.text).toBe(200);
    expect(r.json.steps.map((s: Json) => s.id)).toEqual([s1]);
    expect(r.json.steps[0].picture).not.toBe(pic(s1));
  });

  it("B7 and B11: picture_bytes counts a file shared by two steps once; the stamp flag goes from the chapter of every step that took the picture", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d0.chapters[0].steps[0].id as string;
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d0.revision });
    await publishAll(deps, a.token, t.tour_id);
    await deps.db.run("UPDATE chapter SET stamped = 1 WHERE tour_id = ?", [t.tour_id]);
    const r = await replacePicture(deps, a, t.tour_id, s1, png(64, 64, 4000, 2), { revision: dup.json.revision, hide: "1" });
    expect(r.status, r.text).toBe(200);
    const c = await changes(deps, a, t.tour_id);
    expect([c.steps.picture, c.picture_bytes]).toEqual([2, 4000]);
    expect((await deps.db.first<{ s: number }>("SELECT stamped AS s FROM chapter WHERE tour_id = ?", [t.tour_id]))!.s).toBe(0);
  });
});

describe("hidden means gone, with the previous version kept for going back (card W5)", SLOW, () => {
  const liveImages = async (deps: Deps, tourId: string) => new Map((await snapshotOf(deps, tourId)).chapters.flatMap((c: Json) => c.steps.map((s: Json) => [s.id, s.image])) as [string, string][]);
  const goBack = (deps: Deps, as: As, tourId: string, version: string) => send(deps, "POST", `/api/v1/tours/${tourId}/go-back`, opts(as, { version }));
  const keptRows = async (deps: Deps, tourId: string) => deps.db.all<{ image_key: string; source_key: string | null }>("SELECT image_key, source_key FROM kept_object WHERE tour_id = ?", [tourId]);

  it("a: a kept version holding the original goes the moment the picture is hidden (its own files unreachable at once), going back is refused, and after Publish no address serves the original", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a, sa } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d0.chapters[0].steps[0].id as string;
    await publishAll(deps, a.token, t.tour_id);
    const first = (await liveImages(deps, t.tour_id)).get(s1)!;
    const original = (await keyOf(deps, s1))!;
    // An arrow drawn on step 1, published: the first live file is kept for going back, its own (served in its grace).
    const arrow = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x21), { revision: d0.revision });
    await publishAll(deps, a.token, t.tour_id);
    const second = (await liveImages(deps, t.tour_id)).get(s1)!;
    const arrowKey = (await keyOf(deps, s1))!;
    expect((await changes(deps, a, t.tour_id)).previous).not.toBeNull();
    expect((await send(deps, "GET", `/${first}`)).status).toBe(200);
    // Hidden: the kept version is discarded in the same batch.
    const h = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x22), { revision: arrow.json.revision, hide: "1" });
    expect(h.status, h.text).toBe(200);
    const c = await changes(deps, a, t.tour_id);
    expect([c.previous, c.keeps]).toEqual([null, false]);
    expect(await keptRows(deps, t.tour_id)).toEqual([]);
    const versions = await deps.db.all<{ publish_id: string }>("SELECT publish_id FROM kept_version WHERE tour_id = ?", [t.tour_id]);
    expect(versions).toEqual([]);
    expect((await send(deps, "GET", `/${first}`)).status).toBe(404);
    const back = await goBack(deps, sa, t.tour_id, "pub_" + "0".repeat(24));
    expect([back.status, back.json.error]).toEqual([409, "no_previous_version"]);
    // Viewers see the live version until Publish; then nothing serves either old file, and nothing is kept.
    expect((await send(deps, "GET", `/${second}`)).status).toBe(200);
    await publishAll(deps, a.token, t.tour_id);
    for (const image of [first, second]) expect((await send(deps, "GET", `/${image}`)).status, image).toBe(404);
    expect((await changes(deps, a, t.tour_id)).previous).toBeNull();
    expect(await keptRows(deps, t.tour_id)).toEqual([]);
    const all = JSON.stringify(await everything(ctx));
    for (const k of [original, arrowKey, first, second]) expect(all).not.toContain(k);
  });

  it("c: the publish after the hide keeps nothing; a later publish keeps the hidden version as usual, and the original is in no kept or live row", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d0 = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d0.chapters[0].steps[0].id as string;
    await publishAll(deps, a.token, t.tour_id);
    const original = (await keyOf(deps, s1))!;
    const firstLive = (await liveImages(deps, t.tour_id)).get(s1)!;
    const h = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x23), { revision: d0.revision, hide: "1" });
    await publishAll(deps, a.token, t.tour_id);
    expect((await changes(deps, a, t.tour_id)).previous).toBeNull();
    expect(await deps.db.all("SELECT * FROM publish_forget WHERE tour_id = ?", [t.tour_id])).toEqual([]);
    const hiddenLive = (await liveImages(deps, t.tour_id)).get(s1)!;
    const edited = await editStep(deps, a, t.tour_id, s1, { revision: h.json.revision, card: { title: "After the hide", anchor: "none" } });
    expect(edited.status, edited.text).toBe(200);
    expect((await changes(deps, a, t.tour_id)).keeps).toBe(true);
    await publishAll(deps, a.token, t.tour_id);
    const c = await changes(deps, a, t.tour_id);
    expect(c.previous).not.toBeNull();
    const kept = await keptRows(deps, t.tour_id);
    expect(kept.map((k) => k.image_key)).toContain(hiddenLive);
    for (const k of kept) {
      expect(k.image_key).not.toBe(firstLive);
      expect(k.source_key).not.toBe(original);
    }
    const live = await deps.db.all<{ image_key: string; source_key: string | null }>("SELECT image_key, source_key FROM snapshot_object WHERE tour_id = ?", [t.tour_id]);
    for (const l of live) expect(l.source_key).not.toBe(original);
  });

  it("d: a publish running when the picture is hidden is cancelled, and the marks hold for the next publish, which keeps nothing and clears them", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, Array.from({ length: 14 }, (_, i) => i + 1));
    await publishAll(deps, a.token, t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id as string;
    const edited = await editStep(deps, a, t.tour_id, d.chapters[0].steps[1].id, { revision: d.revision, card: { title: "Edited", anchor: "none" } });
    // The live files' sources forgotten, so the next publish copies every picture: it is running when the hide lands.
    const changedPic = await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[2].id, smallPicture(0x30), { revision: edited.json.revision });
    await deps.db.run("UPDATE snapshot_object SET source_sha256 = NULL WHERE tour_id = ?", [t.tour_id]);
    const started = await publish(deps, a.token, t.tour_id);
    expect(started.status, started.text).toBe(202);
    const h = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x31), { revision: changedPic.json.revision, hide: "1" });
    expect(h.status, h.text).toBe(200);
    expect(await deps.db.all("SELECT * FROM publish_job WHERE tour_id = ?", [t.tour_id])).toEqual([]);
    expect((await deps.db.all("SELECT * FROM publish_forget WHERE tour_id = ?", [t.tour_id])).length).toBe(1);
    expect((await changes(deps, a, t.tour_id)).keeps).toBe(false);
    await publishAll(deps, a.token, t.tour_id);
    expect((await changes(deps, a, t.tour_id)).previous).toBeNull();
    expect(await deps.db.all("SELECT * FROM publish_forget WHERE tour_id = ?", [t.tour_id])).toEqual([]);
  });

  it("e: a tour whose list of hidden pictures holds anything keeps nothing at its publish, even when no mark tells the job so (as an older build would leave it)", async () => {
    const ctx = await setup({ grace: GRACE });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    await publishAll(deps, a.token, t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id as string;
    const live = await liveImages(deps, t.tour_id);
    const h = await replacePicture(deps, a, t.tour_id, s1, smallPicture(0x41), { revision: d.revision, hide: "1" });
    expect(h.status, h.text).toBe(200);
    await deps.db.run("DELETE FROM publish_forget WHERE tour_id = ?", [t.tour_id]);
    expect((await changes(deps, a, t.tour_id)).keeps).toBe(true);
    await publishAll(deps, a.token, t.tour_id);
    expect((await changes(deps, a, t.tour_id)).previous).toBeNull();
    expect(await keptRows(deps, t.tour_id)).toEqual([]);
    // The hidden step's old file answers 404 at once; the unchanged step keeps its live file.
    expect((await send(deps, "GET", `/${live.get(s1)}`)).status).toBe(404);
    expect((await send(deps, "GET", `/${live.get(d.chapters[0].steps[1].id)}`)).status).toBe(200);
  });

  it("f: the list of changes says keeps false while a hide waits for its publish, so the dialog's 30-day line is not shown", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    await publishAll(deps, a.token, t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const edited = await editStep(deps, a, t.tour_id, d.chapters[0].steps[1].id, { revision: d.revision, card: { title: "Edited", anchor: "none" } });
    expect((await changes(deps, a, t.tour_id)).keeps).toBe(true);
    await replacePicture(deps, a, t.tour_id, d.chapters[0].steps[0].id, smallPicture(0x51), { revision: edited.json.revision, hide: "1" });
    const c = await changes(deps, a, t.tour_id);
    expect([c.keeps, c.steps.picture]).toEqual([false, 1]);
  });
});
