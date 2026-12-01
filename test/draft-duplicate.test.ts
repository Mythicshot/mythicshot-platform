// Duplicating a step in a tour's draft (src/draft.ts, card W1c of the web editor), on both targets:
// the copy, right after its source in its chapter, with an id of its own and its own card, notes
// and settings copied, shares its source's picture FILE; what that means for the storage
// allowance (a shared file is counted once, and as long as any step uses it), for removing one of
// the two (the file stays) or both (the file goes, and the picture is unreachable at once), for
// publishing (the unchanged-picture reuse keeps one live file and copies the other), and for the
// Windows app's "Update tour" replacing the chapter. Revision-checked and paid-gated like every
// other change of the draft.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import type { Deps } from "../src/ports.ts";
import { MAX_PUBLISH_STEPS } from "../src/publish.ts";
import { clone, commit, createUpload, fixtures, putStep, send, sha256Hex, stepImage, uploadTour, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";

const v2 = fixtures.v2 as Json;
const v3 = fixtures.v3 as Json;
const T0 = 1_800_000_000_000;
const JSON_HEADERS = { "content-type": "application/json" };
const SLOW = { timeout: 120_000 };

type Account = { workspaceId: string; userId: string; token: string };
type As = { token: string } | { headers: Record<string, string> };

async function setup(opts: { billing?: boolean } = {}) {
  const ctx = await makeDeps({ retiredGraceMs: 0 });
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
  return { ...base, body: typeof body === "string" ? body : JSON.stringify(body), headers: { ...base.headers, ...JSON_HEADERS } };
};
const readDraft = (deps: Deps, as: As, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/draft`, opts(as));
const duplicate = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "POST", `/api/v1/tours/${tourId}/steps/${stepId}/duplicate`, opts(as, body));
const editStep = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "PATCH", `/api/v1/tours/${tourId}/steps/${stepId}`, opts(as, body));
const setSteps = (deps: Deps, as: As, tourId: string, chapterId: string, body: unknown) => send(deps, "PUT", `/api/v1/tours/${tourId}/chapters/${chapterId}/steps`, opts(as, body));
const usage = async (deps: Deps, token: string) => (await send(deps, "GET", "/api/v1/usage", { token })).json;
const largest = async (deps: Deps, token: string) => (await send(deps, "GET", "/api/v1/usage/largest", { token })).json;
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
async function smallTour(deps: Deps, token: string, pics: number[], title = "Small", tourId: string | null = null): Promise<{ tour_id: string; chapter_id: string }> {
  const m = smallManifest(pics, title);
  const created = await createUpload(deps, token, m, tourId === null ? { kind: "new" } : { kind: "chapter", tour_id: tourId });
  expect(created.status, created.text).toBe(201);
  for (let i = 0; i < pics.length; i++) expect((await putStep(deps, token, created.json.upload_id, i + 1, stepImage(m.steps[i], pics[i]))).status).toBe(204);
  const done = await commit(deps, token, created.json.upload_id);
  expect(done.status, done.text).toBe(201);
  return done.json;
}

describe("duplicate: the copy", SLOW, () => {
  it("puts a copy right after its source, with an id of its own and every field copied, sharing the picture's file and counting its bytes as any step does; the revision moves on by one", async () => {
    const ctx = await setup();
    const { deps, a, sa } = ctx;
    const first = await uploadTour(deps, a.token, clone(v3));
    const tourId = first.tour_id;
    const d = (await readDraft(deps, a, tourId)).json;
    const [s1, s2, s3] = d.chapters[0].steps as Json[];
    // The pulse is moved first, so the copy shows it keeps the recording's own click beside it.
    const moved = await editStep(deps, a, tourId, s1.id, { revision: d.revision, click: { x: 10, y: 20 } });
    expect(moved.status, moved.text).toBe(200);
    const filesBefore = await ctx.draftKeys();
    const usedBefore = (await usage(deps, a.token)).used_bytes;
    const sizeBefore = (await largest(deps, a.token)).tours[0].bytes;

    const r = await duplicate(deps, sa, tourId, s1.id, { revision: moved.json.revision });
    expect(r.status, r.text).toBe(201);
    const copy = r.json.step as Json;
    expect(copy.id).toMatch(/^st_[0-9a-f]{24}$/);
    expect(copy.id).not.toBe(s1.id);
    const source = moved.json.step as Json;
    expect(copy).toEqual({ ...source, id: copy.id, image: `/api/v1/tours/${tourId}/steps/${copy.id}/image` });
    expect(copy.recorded_click).toEqual(v3.steps[0].click);
    expect(copy.click).toEqual({ x: 10, y: 20 });
    expect(r.json.revision).toBe(moved.json.revision + 1);
    expect(r.json.chapter.steps.map((s: Json) => s.id)).toEqual([s1.id, copy.id, s2.id, s3.id]);
    const after = (await readDraft(deps, a, tourId)).json;
    expect(after.revision).toBe(r.json.revision);
    expect(after.chapters[0]).toEqual(r.json.chapter);
    // One file for both steps: nothing was written to storage, and the copy's picture is its source's.
    expect(await keyOf(deps, copy.id)).toBe(await keyOf(deps, s1.id));
    expect(await ctx.draftKeys()).toEqual(filesBefore);
    const pic = await send(deps, "GET", copy.image, opts(a));
    expect([pic.status, pic.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
    expect(pic.bytes).toEqual(stepImage(v3.steps[0]));
    // The copy counts its picture's bytes, as every step does (a publish copies one live file per step).
    const bytes = (await deps.db.first<{ b: number }>("SELECT bytes AS b FROM step WHERE id = ?", [s1.id]))!.b;
    expect((await usage(deps, a.token)).used_bytes).toBe(usedBefore + bytes);
    expect((await largest(deps, a.token)).tours[0].bytes).toBe(sizeBefore + bytes);
    // The copy is a step like any other: its own fields change alone.
    const edited = await editStep(deps, a, tourId, copy.id, { revision: r.json.revision, card: { title: "Only the copy" } });
    expect(edited.status, edited.text).toBe(200);
    const again = (await readDraft(deps, a, tourId)).json.chapters[0].steps as Json[];
    expect(again[0].card.title).toBe(source.card.title);
    expect(again[1].card.title).toBe("Only the copy");
  });

  it("refuses a stale revision, another workspace's tour, a step of another tour or workspace, and a body that is not one, each changing nothing", async () => {
    const ctx = await setup();
    const { deps, a, b } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const elsewhere = await smallTour(deps, a.token, [3], "Elsewhere");
    const theirs = await smallTour(deps, b.token, [4]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    const elsewhereStep = (await readDraft(deps, a, elsewhere.tour_id)).json.chapters[0].steps[0].id;
    const theirStep = (await deps.db.first<{ id: string }>("SELECT id FROM step WHERE tour_id = ?", [theirs.tour_id]))!.id;
    const snap = await everything(ctx);
    const rev = d.revision;
    const cases: [string, string, string, unknown, number, string, string?][] = [
      ["a stale revision", t.tour_id, s1, { revision: rev - 1 }, 409, "tour_changed"],
      ["no revision", t.tour_id, s1, {}, 400, "bad_request"],
      ["an unknown field", t.tour_id, s1, { revision: rev, after: s1 }, 400, "bad_request"],
      ["not JSON", t.tour_id, s1, "nope", 400, "bad_request"],
      ["a list", t.tour_id, s1, [rev], 400, "bad_request"],
      ["a step of another tour", t.tour_id, elsewhereStep, { revision: rev }, 404, "not_found", "no such step"],
      ["a step of another workspace", t.tour_id, theirStep, { revision: rev }, 404, "not_found", "no such step"],
      ["a step id of the wrong shape", t.tour_id, "st_nope", { revision: rev }, 404, "not_found", "no such step"],
      ["another workspace's tour", theirs.tour_id, theirStep, { revision: 0 }, 404, "not_found", "no such tour"],
      ["another workspace's tour at its own revision", theirs.tour_id, theirStep, { revision: rev }, 404, "not_found", "no such tour"],
      ["a tour that does not exist", "tour_" + "0".repeat(24), s1, { revision: rev }, 404, "not_found", "no such tour"],
    ];
    for (const [what, tourId, stepId, body, status, error, detail] of cases) {
      const r = await duplicate(deps, a, tourId, stepId, body);
      expect([r.status, r.json?.error], what).toEqual([status, error]);
      if (detail !== undefined) expect(r.json.detail, what).toBe(detail);
    }
    expect((await send(deps, "POST", `/api/v1/tours/${t.tour_id}/steps/${s1}/duplicate`, { body: JSON.stringify({ revision: rev }), headers: JSON_HEADERS })).status).toBe(401);
    expect(await everything(ctx)).toEqual(snap);
  });

  it("refuses a copy that would take the tour past the steps a tour can publish", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    // The tour is filled to the most a publish takes, with rows that share the first step's file.
    await deps.db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, notes)
       SELECT 'st_' || printf('%024x', i), s.tour_id, s.chapter_id, s.position + i, s.image_key, s.image_type, s.width, s.height, s.bytes, '[]' FROM n, step s WHERE s.id = ?`,
      [MAX_PUBLISH_STEPS - 1, s1],
    );
    const snap = await everything(ctx);
    const r = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect([r.status, r.json.error]).toEqual([400, "too_many_steps"]);
    expect(await everything(ctx)).toEqual(snap);
  });

  it("is for paid plans only, as every change of the draft is: a trial gets editor_not_in_plan and nothing changes", async () => {
    const ctx = await setup({ billing: true });
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1]);
    const rev = (await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ?", [t.tour_id]))!.v;
    const s1 = (await deps.db.first<{ id: string }>("SELECT id FROM step WHERE tour_id = ?", [t.tour_id]))!.id;
    await deps.db.run("UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL WHERE id = ?", [a.workspaceId]);
    const snap = await everything(ctx);
    const r = await duplicate(deps, a, t.tour_id, s1, { revision: rev });
    expect([r.status, r.json.error]).toEqual([402, "editor_not_in_plan"]);
    // The plan is asked about the caller's own tour only.
    expect((await duplicate(deps, a, "tour_" + "0".repeat(24), s1, { revision: rev })).status).toBe(404);
    expect(await everything(ctx)).toEqual(snap);
  });
});

describe("duplicate: the shared file", SLOW, () => {
  it("removing one of two steps that share a file keeps the file; removing the other removes it, and its picture is unreachable at once", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];
    const shared = (await keyOf(deps, s1))!;
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect(dup.status, dup.text).toBe(201);
    const copy = dup.json.step.id as string;
    // Before the copy two steps of 120 bytes, after it three: the copy counts as any step does.
    expect((await usage(deps, a.token)).used_bytes).toBe(3 * 120);

    // The source goes: the copy still uses the file, so nothing is queued or deleted; its own bytes are freed.
    const one = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: dup.json.revision, steps: [copy, s2] });
    expect(one.status, one.text).toBe(200);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    expect(await ctx.draftKeys()).toContain(shared);
    expect((await send(deps, "GET", `/api/v1/tours/${t.tour_id}/steps/${s1}/image`, opts(a))).status).toBe(404);
    expect((await send(deps, "GET", `/api/v1/tours/${t.tour_id}/steps/${copy}/image`, opts(a))).status).toBe(200);
    expect((await usage(deps, a.token)).used_bytes).toBe(2 * 120);

    // The copy goes too: no step uses the file any more, so it is deleted, and the room is free.
    const two = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: one.json.revision, steps: [s2] });
    expect(two.status, two.text).toBe(200);
    expect((await send(deps, "GET", `/api/v1/tours/${t.tour_id}/steps/${copy}/image`, opts(a))).status).toBe(404);
    expect(await ctx.draftKeys()).not.toContain(shared);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    expect((await usage(deps, a.token)).used_bytes).toBe(120);
  });

  it("removing both in one change removes the file once", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];
    const shared = (await keyOf(deps, s1))!;
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    const r = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: dup.json.revision, steps: [s2] });
    expect(r.status, r.text).toBe(200);
    expect(await ctx.draftKeys()).not.toContain(shared);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    expect((await usage(deps, a.token)).used_bytes).toBe(120);
  });

  it("a tour's size and the workspace's count take every step's bytes, copies included, as before this card", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2, 3]);
    const other = await smallTour(deps, a.token, [4], "Other");
    let d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    let rev = d.revision;
    for (let i = 0; i < 3; i++) {
      const r = await duplicate(deps, a, t.tour_id, s1, { revision: rev });
      expect(r.status, r.text).toBe(201);
      rev = r.json.revision;
    }
    d = (await readDraft(deps, a, t.tour_id)).json;
    expect(d.chapters[0].steps).toHaveLength(6);
    expect((await usage(deps, a.token)).used_bytes).toBe(7 * 120);
    const sizes = new Map(((await largest(deps, a.token)).tours as Json[]).map((x) => [x.id, x.bytes]));
    expect([sizes.get(t.tour_id), sizes.get(other.tour_id)]).toEqual([6 * 120, 120]);
  });
});

describe("duplicate: publishing and the Windows app", SLOW, () => {
  it("both steps that share a file publish: one keeps the live file of the picture, the other gets a copy; the next publish copies nothing", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    await publishAll(deps, a.token, t.tour_id);
    const live = await snapshotOf(deps, t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id) as string[];
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    const copy = dup.json.step.id as string;
    const publicBefore = await ctx.publicKeys();

    await publishAll(deps, a.token, t.tour_id);
    const snap = await snapshotOf(deps, t.tour_id);
    expect(snap.chapters[0].steps.map((s: Json) => s.id)).toEqual([s1, copy, s2]);
    const images = snap.chapters[0].steps.map((s: Json) => s.image) as string[];
    expect(new Set(images).size).toBe(3);
    // The source keeps its live file (and address); the copy's is a new file with the same bytes.
    expect(images[0]).toBe(live.chapters[0].steps[0].image);
    expect(images[2]).toBe(live.chapters[0].steps[1].image);
    expect(publicBefore).toContain(images[0]);
    expect(publicBefore).not.toContain(images[1]);
    const slug = (await send(deps, "GET", "/api/v1/tours", { token: a.token })).json.tours[0].slug;
    for (const key of images) {
      const r = await send(deps, "GET", `/${key}`);
      expect(r.status, key).toBe(200);
      expect(r.bytes).toEqual(stepImage(smallManifest([1], "x").steps[0], images.indexOf(key) === 2 ? 2 : 1));
    }
    expect((await send(deps, "GET", `/t/${slug}`)).status).toBe(200);

    // Nothing changed: the next publish keeps all three live files and copies none (the two steps
    // that share a picture may take each other's file, which holds the very same bytes).
    const publicNow = await ctx.publicKeys();
    const again = await publish(deps, a.token, t.tour_id);
    expect(again.status, again.text).toBe(200);
    const kept = (await snapshotOf(deps, t.tour_id)).chapters[0].steps.map((s: Json) => s.image) as string[];
    expect([...kept].sort()).toEqual([...images].sort());
    expect(kept[2]).toBe(images[2]);
    expect(await ctx.publicKeys()).toEqual(publicNow);
  });

  it("the app's Update tour replacing the chapter replaces the copy too: the shared file goes once no step uses it, and the count follows", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    const shared = (await keyOf(deps, s1))!;
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect(dup.status).toBe(201);
    // A replace with two new pictures: neither is the shared one.
    const m = smallManifest([5, 6], "Replace");
    const sha256 = await Promise.all([5, 6].map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
    const open = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    expect(open.status, open.text).toBe(201);
    for (let i = 0; i < 2; i++) expect((await putStep(deps, a.token, open.json.upload_id, i + 1, stepImage(m.steps[i], [5, 6][i]))).status).toBe(204);
    const done = await commit(deps, a.token, open.json.upload_id);
    expect(done.status, done.text).toBe(201);
    // The tour has other changes than the replace: the copy was made in the browser.
    const after = (await readDraft(deps, a, t.tour_id)).json;
    expect(after.chapters[0].steps).toHaveLength(2);
    expect(await ctx.draftKeys()).not.toContain(shared);
    expect((await usage(deps, a.token)).used_bytes).toBe(2 * 120);
  });

  it("a replace that reuses the shared picture keeps the file, and its create is held to the growth of the chapter, every step counted", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    const shared = (await keyOf(deps, s1))!;
    const dup = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect(dup.status).toBe(201);
    // The allowance is exactly what the three steps (the copy among them) use now.
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [3 * 120, a.workspaceId]);
    const target = { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id };
    const create = async (pics: number[]) => {
      const m = smallManifest(pics, "Replace");
      const sha256 = await Promise.all(pics.map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
      return { m, r: await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target, sha256 }), headers: JSON_HEADERS }) };
    };
    // Four steps for three: the chapter grows by one step, past the allowance.
    const over = await create([1, 7, 8, 9]);
    expect([over.r.status, over.r.json.error]).toEqual([413, "storage_full"]);
    // Three steps for three: no growth, which fits.
    const fits = await create([1, 7, 8]);
    expect(fits.r.status, fits.r.text).toBe(201);
    for (const n of [2, 3]) expect((await putStep(deps, a.token, fits.r.json.upload_id, n, stepImage(fits.m.steps[n - 1], [1, 7, 8][n - 1]))).status).toBe(204);
    const done = await commit(deps, a.token, fits.r.json.upload_id);
    expect(done.status, done.text).toBe(201);
    expect(await ctx.draftKeys()).toContain(shared);
    expect((await usage(deps, a.token)).used_bytes).toBe(3 * 120);
  });
});

describe("duplicate: the storage allowance", SLOW, () => {
  it("a batch that fails while the revision is unchanged but the room is back by the re-check answers tour_changed, never an invented storage_full", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [3 * 120, a.workspaceId]);
    // The room is gone for the batch alone, and back before the route looks again.
    const batch = deps.db.batch.bind(deps.db);
    let once = true;
    deps.db.batch = async (stmts) => {
      if (!once || !stmts.some((s) => s.sql.includes("INSERT INTO step"))) return batch(stmts);
      once = false;
      await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [2 * 120, a.workspaceId]);
      try {
        return await batch(stmts);
      } finally {
        await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [3 * 120, a.workspaceId]);
      }
    };
    const r = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect([r.status, r.json.error]).toEqual([409, "tour_changed"]);
    expect((await readDraft(deps, a, t.tour_id)).json.chapters[0].steps).toHaveLength(2);
  });

  it("a copy needs room for its picture's bytes, as a step upload does: refused with storage_full when there is none, changing nothing; with room it is made", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    // Exactly what the workspace uses: no room for one more step of 120 bytes.
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [2 * 120, a.workspaceId]);
    const snap = await everything(ctx);
    const full = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect(full.status, full.text).toBe(413);
    expect(full.json).toEqual({
      error: "storage_full",
      detail: "this copy of a step needs 120 bytes of room, but the workspace has 0 bytes left of its 240 bytes allowance. Nothing was copied. Delete what you no longer need, or ask the site's admin for more room",
      used_bytes: 240,
      allowance_bytes: 240,
      needed_bytes: 120,
    });
    expect(await everything(ctx)).toEqual(snap);
    // Room for one more: made, and counted.
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [3 * 120, a.workspaceId]);
    const made = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect(made.status, made.text).toBe(201);
    expect((await usage(deps, a.token)).used_bytes).toBe(3 * 120);
    // And no room for another.
    const again = await duplicate(deps, a, t.tour_id, s1, { revision: made.json.revision });
    expect([again.status, again.json.error]).toEqual([413, "storage_full"]);
  });

  it("a room check that fails inside the batch (another change took the room between the check and the copy) refuses with storage_full and changes nothing", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const s1 = d.chapters[0].steps[0].id;
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [3 * 120, a.workspaceId]);
    // The room is taken right after the route's own check: the batch's guard must refuse.
    const batch = deps.db.batch.bind(deps.db);
    let once = true;
    deps.db.batch = async (stmts) => {
      if (once && stmts.some((s) => s.sql.includes("INSERT INTO step"))) {
        once = false;
        await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [2 * 120, a.workspaceId]);
      }
      return batch(stmts);
    };
    const snap = { ...(await everything(ctx)), workspace: null };
    const r = await duplicate(deps, a, t.tour_id, s1, { revision: d.revision });
    expect([r.status, r.json.error]).toEqual([413, "storage_full"]);
    expect({ ...(await everything(ctx)), workspace: null }).toEqual(snap);
  });
});
