// The tour draft's revision for API clients (draft_version): the answer of POST
// /api/v1/uploads/{id}/commit and each row of GET /api/v1/tours carry it, and the invariant the
// desktop app's "Update tour" question relies on: every web-editor save raises it, an upload of a
// chapter or a replace raises it, and a publish or a going back to the previous version of an
// unchanged draft leaves it as it was. A rename does not move it, by design (src/replace.ts):
// the title is written into the live snapshot itself. Runs on both targets.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import type { Deps } from "../src/ports.ts";
import { clone, commit, createUpload, fixtures, jpeg, png, putStep, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";

const v2 = fixtures.v2 as Json;
const T0 = 1_800_000_000_000;
const JSON_HEADERS = { "content-type": "application/json" };
const SLOW = { timeout: 120_000 };

type Account = { workspaceId: string; userId: string; token: string };
type As = { token: string } | { headers: Record<string, string> };

async function setup(before?: (name: string) => boolean) {
  const ctx = before === undefined ? await makeDeps({ retiredGraceMs: 0 }) : await makeDepsBefore(before, { retiredGraceMs: 0 });
  let now = T0;
  ctx.deps.now = () => now;
  await seedAccount(ctx.deps, { admin: true });
  const a: Account = await seedAccount(ctx.deps);
  const b: Account = await seedAccount(ctx.deps);
  return { ...ctx, a, b, sa: await sessionOf(ctx.deps, a.userId), advance: (ms: number) => (now += ms) };
}

const opts = (as: As, body?: unknown) => {
  const base = "token" in as ? { token: as.token, headers: {} as Record<string, string> } : { headers: { ...as.headers } };
  if (body === undefined) return base;
  if (body instanceof Uint8Array) return { ...base, body, headers: { ...base.headers, "content-type": "application/octet-stream" } };
  return { ...base, body: JSON.stringify(body), headers: { ...base.headers, ...JSON_HEADERS } };
};

function smallManifest(pics: number[], title: string): Json {
  const m = clone(v2);
  m.title = title;
  m.steps = pics.map((_, i) => ({ ...clone(v2.steps[1]), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120 }));
  return m;
}

/** An upload of small steps, committed: its answer. */
async function upload(deps: Deps, token: string, pics: number[], target: Json = { kind: "new" }): Promise<Call> {
  const m = smallManifest(pics, "Small");
  const created = await createUpload(deps, token, m, target);
  expect(created.status, created.text).toBe(201);
  for (let i = 0; i < pics.length; i++) expect((await putStep(deps, token, created.json.upload_id, i + 1, stepImage(m.steps[i], pics[i]))).status).toBe(204);
  const done = await commit(deps, token, created.json.upload_id);
  expect(done.status, done.text).toBe(201);
  return done;
}

const row = async (deps: Deps, token: string, tourId: string) => ((await send(deps, "GET", "/api/v1/tours", { token })).json.tours as Json[]).find((t) => t.id === tourId)!;
const draft = async (deps: Deps, as: As, tourId: string) => (await send(deps, "GET", `/api/v1/tours/${tourId}/draft`, opts(as))).json;
const stored = async (deps: Deps, tourId: string) => (await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ?", [tourId]))!.v;
const publish = (deps: Deps, token: string, tourId: string, publishId?: string) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/publish`, publishId === undefined ? { token } : { token, body: JSON.stringify({ publish_id: publishId }), headers: JSON_HEADERS });
async function publishAll(deps: Deps, token: string, tourId: string): Promise<void> {
  let r = await publish(deps, token, tourId);
  while (r.status === 202) r = await publish(deps, token, tourId, r.json.publish_id);
  expect(r.status, r.text).toBe(200);
}

describe("draft_version for API clients", SLOW, () => {
  it("a commit answers the draft's revision after it, for a new tour, a new chapter and a chapter's replace, and the tours list says the same", async () => {
    const { deps, a } = await setup();
    const made = await upload(deps, a.token, [1, 2]);
    expect(made.json.draft_version).toBe(1);
    expect(made.json.draft_version).toBe(await stored(deps, made.json.tour_id));
    expect((await row(deps, a.token, made.json.tour_id)).draft_version).toBe(1);
    const second = await upload(deps, a.token, [3], { kind: "chapter", tour_id: made.json.tour_id });
    expect(second.json.draft_version).toBe(2);
    expect((await row(deps, a.token, made.json.tour_id)).draft_version).toBe(2);
    const replaced = await upload(deps, a.token, [4, 5], { kind: "replace", tour_id: made.json.tour_id, chapter_id: second.json.chapter_id });
    expect(replaced.json.draft_version).toBe(3);
    expect(await stored(deps, made.json.tour_id)).toBe(3);
    expect((await row(deps, a.token, made.json.tour_id)).draft_version).toBe(3);
    // The draft route's revision is the same number.
    expect((await draft(deps, a, made.json.tour_id)).revision).toBe(3);
  });

  it("every save of the web editor raises it, each by one", async () => {
    const { deps, a } = await setup();
    const t = (await upload(deps, a.token, [1, 2])).json;
    const steps = () => draft(deps, a, t.tour_id).then((d) => d.chapters[0].steps as Json[]);
    let v = await stored(deps, t.tour_id);
    const raised = async (name: string, r: Call) => {
      expect(r.status, `${name}: ${r.text}`).toBeLessThan(300);
      const now = (await row(deps, a.token, t.tour_id)).draft_version;
      expect(now, name).toBe(v + 1);
      v = now;
    };
    const [s1, s2] = await steps();
    await raised("a step's card", await send(deps, "PATCH", `/api/v1/tours/${t.tour_id}/steps/${s1.id}`, opts(a, { revision: v, card: { title: "Hello", anchor: "none" } })));
    await raised("the settings", await send(deps, "PATCH", `/api/v1/tours/${t.tour_id}/settings`, opts(a, { revision: v, theme: { accent: "#0f766e" } })));
    await raised("the steps' order", await send(deps, "PUT", `/api/v1/tours/${t.tour_id}/chapters/${t.chapter_id}/steps`, opts(a, { revision: v, steps: [s2.id, s1.id] })));
    await raised("a step's duplicate", await send(deps, "POST", `/api/v1/tours/${t.tour_id}/steps/${s1.id}/duplicate`, opts(a, { revision: v })));
    const pic = jpeg(80, 40, 300, 7);
    await raised("a step's picture", await send(deps, "PUT", `/api/v1/tours/${t.tour_id}/steps/${s1.id}/image?revision=${v}&sha256=${await sha256Hex(pic)}`, opts(a, pic)));
    const added = png(64, 64, 120, 9);
    await raised("a step from a picture", await send(deps, "POST", `/api/v1/tours/${t.tour_id}/chapters/${t.chapter_id}/steps?revision=${v}&sha256=${await sha256Hex(added)}&after=${s1.id}`, opts(a, added)));
    // A second chapter (an upload, which raises it too), then the chapters' order.
    await upload(deps, a.token, [6], { kind: "chapter", tour_id: t.tour_id });
    v += 1;
    expect((await row(deps, a.token, t.tour_id)).draft_version).toBe(v);
    const chapters = (await send(deps, "GET", `/api/v1/tours/${t.tour_id}/chapters`, opts(a))).json;
    await raised("the chapters' order", await send(deps, "PUT", `/api/v1/tours/${t.tour_id}/chapters`, opts(a, { revision: v, chapters: (chapters.chapters as Json[]).map((c) => c.id).reverse() })));
  });

  it("a publish and a going back of an unchanged draft leave it as it was; so does a rename, by design", async () => {
    const { deps, a, sa } = await setup();
    const t = (await upload(deps, a.token, [1, 2])).json;
    await publishAll(deps, a.token, t.tour_id);
    const v1 = (await row(deps, a.token, t.tour_id)).draft_version;
    expect(v1).toBe(1);
    // A change, published: the first version is kept for going back.
    const s1 = (await draft(deps, a, t.tour_id)).chapters[0].steps[0];
    expect((await send(deps, "PATCH", `/api/v1/tours/${t.tour_id}/steps/${s1.id}`, opts(a, { revision: v1, card: { title: "Second", anchor: "none" } }))).status).toBe(200);
    await publishAll(deps, a.token, t.tour_id);
    const v2 = (await row(deps, a.token, t.tour_id)).draft_version;
    expect(v2).toBe(2);
    // Publishing again with nothing changed.
    await publishAll(deps, a.token, t.tour_id);
    expect((await row(deps, a.token, t.tour_id)).draft_version).toBe(v2);
    // Going back to the first published version: the live tour changes, the draft does not.
    const previous = (await send(deps, "GET", `/api/v1/tours/${t.tour_id}/changes`, opts(a))).json.previous;
    expect(previous).not.toBeNull();
    let back = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/go-back`, opts(sa, { version: previous.version }));
    while (back.status === 202) back = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/go-back`, opts(sa, { version: previous.version }));
    expect(back.status, back.text).toBe(200);
    expect((await row(deps, a.token, t.tour_id)).draft_version).toBe(v2);
    // A rename writes the title into the live snapshot and does not move the draft's revision.
    expect((await send(deps, "PATCH", `/api/v1/tours/${t.tour_id}`, { token: a.token, body: JSON.stringify({ title: "New title" }), headers: JSON_HEADERS })).status).toBe(200);
    expect((await row(deps, a.token, t.tour_id)).draft_version).toBe(v2);
  });

  it("another workspace's tours are never in the list, and a commit answers only its own tour's revision", async () => {
    const { deps, a, b } = await setup();
    const mine = (await upload(deps, a.token, [1])).json;
    const theirs = (await upload(deps, b.token, [2, 3])).json;
    await upload(deps, b.token, [4], { kind: "chapter", tour_id: theirs.tour_id });
    const listed = (await send(deps, "GET", "/api/v1/tours", { token: a.token })).json.tours as Json[];
    expect(listed.map((t) => [t.id, t.draft_version])).toEqual([[mine.tour_id, 1]]);
  });

  it("a commit asked again after a web-editor save answers the commit's own revision, never the newer one", async () => {
    const { deps, a } = await setup();
    const t = (await upload(deps, a.token, [1])).json;
    const m = smallManifest([2], "Small");
    const created = await createUpload(deps, a.token, m, { kind: "chapter", tour_id: t.tour_id });
    expect((await putStep(deps, a.token, created.json.upload_id, 1, stepImage(m.steps[0], 2))).status).toBe(204);
    const first = await commit(deps, a.token, created.json.upload_id);
    expect([first.status, first.json.draft_version]).toEqual([201, 2]);
    const s1 = (await draft(deps, a, t.tour_id)).chapters[0].steps[0];
    expect((await send(deps, "PATCH", `/api/v1/tours/${t.tour_id}/steps/${s1.id}`, opts(a, { revision: 2, card: { title: "Later", anchor: "none" } }))).status).toBe(200);
    expect(await stored(deps, t.tour_id)).toBe(3);
    const again = await commit(deps, a.token, created.json.upload_id);
    expect([again.status, again.json.draft_version]).toEqual([201, 2]);
    // A new tour's commit, asked again after a save: its own 1.
    const nm = smallManifest([3], "Other");
    const nc = await createUpload(deps, a.token, nm, { kind: "new" });
    expect((await putStep(deps, a.token, nc.json.upload_id, 1, stepImage(nm.steps[0], 3))).status).toBe(204);
    const made = await commit(deps, a.token, nc.json.upload_id);
    const n1 = (await draft(deps, a, made.json.tour_id)).chapters[0].steps[0];
    expect((await send(deps, "PATCH", `/api/v1/tours/${made.json.tour_id}/steps/${n1.id}`, opts(a, { revision: 1, card: { title: "Later", anchor: "none" } }))).status).toBe(200);
    expect((await commit(deps, a.token, nc.json.upload_id)).json.draft_version).toBe(1);
  });

  it("a web-editor save landing around a commit never makes its answer higher than the revision the commit made", async () => {
    const { deps, a } = await setup();
    const t = (await upload(deps, a.token, [1])).json;
    const m = smallManifest([2], "Small");
    const created = await createUpload(deps, a.token, m, { kind: "chapter", tour_id: t.tour_id });
    expect((await putStep(deps, a.token, created.json.upload_id, 1, stepImage(m.steps[0], 2))).status).toBe(204);
    // A save lands just before the commit's batch, and another right after it, before the answer is made.
    const batch = deps.db.batch.bind(deps.db);
    deps.db.batch = async (stmts) => {
      const committing = stmts.some((x) => x.sql.includes("INSERT INTO chapter"));
      if (committing) await deps.db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
      await batch(stmts);
      if (committing) await deps.db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
    };
    const done = await commit(deps, a.token, created.json.upload_id);
    deps.db.batch = batch;
    // Before: 1; the first save: 2; the commit: 3; the second save: 4. The answer is the commit's own.
    expect(await stored(deps, t.tour_id)).toBe(4);
    expect([done.status, done.json.draft_version]).toEqual([201, 3]);
    expect((await commit(deps, a.token, created.json.upload_id)).json.draft_version).toBe(3);
  });

  it("on a database before migration 0049 a new chapter's commit answers 0, unknown: the client treats the tour as changed", async () => {
    const { deps, a } = await setup((name) => name < "0049");
    const t = await upload(deps, a.token, [1]);
    expect(t.json.draft_version).toBe(1);
    const c = await upload(deps, a.token, [2], { kind: "chapter", tour_id: t.json.tour_id });
    expect(c.json.draft_version).toBe(0);
    expect((await row(deps, a.token, t.json.tour_id)).draft_version).toBe(2);
  });
});

