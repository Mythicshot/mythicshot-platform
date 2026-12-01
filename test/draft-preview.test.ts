// What the Publish dialog lists and what Preview shows (src/draft-view.ts, card W1c of the web
// editor), on both targets:
// - GET /api/v1/tours/:id/changes compares the draft with the live version, step by step and for
//   the settings, from the database alone (no picture is read): true across sessions, paid-gated
//   and isolated like the draft read.
// - GET /tours/:id/preview is the draft as a viewer would see it once published, drawn by the
//   real player, for the signed-in owner alone: never cached, never indexed, never a public or
//   storage address, every picture from the app's own per-request-checked draft routes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import type { Deps } from "../src/ports.ts";
import { PLAYER_CSS_PATH, PLAYER_JS_PATH } from "../src/player/assets.ts";
import { clone, commit, createUpload, fixtures, putStep, send, stepImage, uploadTour, type Call, type Json } from "./bundle.ts";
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
  return { ...ctx, a, b, sa: await sessionOf(ctx.deps, a.userId), sb: await sessionOf(ctx.deps, b.userId) };
}

afterEach(() => vi.restoreAllMocks());

const opts = (as: As, body?: unknown) => {
  const base = "token" in as ? { token: as.token, headers: {} as Record<string, string> } : { headers: { ...as.headers } };
  if (body === undefined) return base;
  return { ...base, body: JSON.stringify(body), headers: { ...base.headers, ...JSON_HEADERS } };
};
const readDraft = (deps: Deps, as: As, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/draft`, opts(as));
const changes = (deps: Deps, as: As, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/changes`, opts(as));
const preview = (deps: Deps, as: As | null, tourId: string) => send(deps, "GET", `/tours/${tourId}/preview`, as === null ? {} : opts(as));
const editStep = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "PATCH", `/api/v1/tours/${tourId}/steps/${stepId}`, opts(as, body));
const editSettings = (deps: Deps, as: As, tourId: string, body: unknown) => send(deps, "PATCH", `/api/v1/tours/${tourId}/settings`, opts(as, body));
const setSteps = (deps: Deps, as: As, tourId: string, chapterId: string, body: unknown) => send(deps, "PUT", `/api/v1/tours/${tourId}/chapters/${chapterId}/steps`, opts(as, body));
const duplicate = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "POST", `/api/v1/tours/${tourId}/steps/${stepId}/duplicate`, opts(as, body));
const publish = (deps: Deps, token: string, tourId: string, publishId?: string) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/publish`, publishId === undefined ? { token } : { token, body: JSON.stringify({ publish_id: publishId }), headers: JSON_HEADERS });
async function publishAll(deps: Deps, token: string, tourId: string): Promise<Call> {
  let r = await publish(deps, token, tourId);
  while (r.status === 202) r = await publish(deps, token, tourId, r.json.publish_id);
  expect(r.status, r.text).toBe(200);
  return r;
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

const NONE = { text: 0, picture: 0, card: 0, pulse: 0, spotlight: 0, notes: 0, settings: 0, added: 0, removed: 0 };
const NOTHING = { published: true, steps: NONE, picture_bytes: 0, order: false, chapters: false, tour: [], previous: null, keeps: false };

/** The data block of a page the player reads. */
function dataOf(html: string): Json {
  const m = /<script type="application\/json" id="tour">([^<]*)<\/script>/.exec(html);
  expect(m).not.toBeNull();
  return JSON.parse(m![1]) as Json;
}

describe("changes: what the Publish dialog lists", SLOW, () => {
  it("a tour never published says so, with nothing listed", async () => {
    const { deps, a } = await setup();
    const t = await smallTour(deps, a.token, [1, 2]);
    const r = await changes(deps, a, t.tour_id);
    expect(r.status, r.text).toBe(200);
    expect(r.json).toEqual({ published: false, steps: NONE, picture_bytes: 0, order: false, chapters: false, tour: [], previous: null, keeps: false });
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("a published tour with no change lists nothing; each kind of edit is counted by step, the order, and each setting by name; publishing clears it", async () => {
    const { deps, a, sa } = await setup();
    const first = await uploadTour(deps, a.token, clone(v3));
    const tourId = first.tour_id;
    const second = await smallTour(deps, a.token, [7, 8, 9], "Second", tourId);
    await publishAll(deps, a.token, tourId);
    expect((await changes(deps, a, tourId)).json).toEqual(NOTHING);

    const d = (await readDraft(deps, a, tourId)).json;
    const [s1, s2, s3] = d.chapters[0].steps as Json[];
    const [x1, x2, x3] = d.chapters[1].steps as Json[];
    let rev = d.revision;
    const ok = (r: Call) => {
      expect(r.status, r.text).toBeLessThan(300);
      rev = r.json.revision;
    };
    // Text on two steps (a card's title, a note's words), a card's side on one, the pulse, a spotlight, a note's place, a step's zoom.
    ok(await editStep(deps, a, tourId, s1.id, { revision: rev, card: { title: "New title" } }));
    ok(await editStep(deps, a, tourId, s2.id, { revision: rev, notes: s2.notes.map((n: Json) => ({ ...n, text: "Other words" })) }));
    ok(await editStep(deps, a, tourId, s3.id, { revision: rev, card: { placement: s3.card.placement === "left" ? "right" : "left" } }));
    ok(await editStep(deps, a, tourId, x1.id, { revision: rev, click: { x: 3, y: 4 } }));
    ok(await editStep(deps, a, tourId, x2.id, { revision: rev, spotlight: { x: 10, y: 10, w: 20, h: 20 } }));
    ok(await editStep(deps, a, tourId, s2.id, { revision: rev, zoom: true }));
    // The tour's accent colour and end card.
    ok(await editSettings(deps, a, tourId, { revision: rev, theme: { accent: "#123456" }, end: { text: "Bye" } }));
    // A copy, a removal and a new order in the second chapter.
    const dup = await duplicate(deps, a, tourId, x1.id, { revision: rev });
    ok(dup);
    ok(await setSteps(deps, a, tourId, second.chapter_id, { revision: rev, steps: [x2.id, x1.id, dup.json.step.id] }));
    void x3;

    // Read by another session of the same workspace: the comparison is the server's.
    const r = await changes(deps, sa, tourId);
    expect(r.status, r.text).toBe(200);
    expect(r.json).toEqual({
      published: true,
      steps: { text: 2, picture: 0, card: 1, pulse: 1, spotlight: 1, notes: 0, settings: 1, added: 1, removed: 1 },
      picture_bytes: 0,
      order: true,
      chapters: false,
      tour: ["theme.accent", "end"],
      previous: null,
      keeps: true,
    });

    await publishAll(deps, a.token, tourId);
    // Nothing left to publish; the version that publish replaced is kept for 30 days (card W5, src/kept.ts).
    expect((await changes(deps, a, tourId)).json).toEqual({ ...NOTHING, previous: { version: expect.stringMatching(/^pub_[0-9a-f]{24}$/), published_at: expect.any(Number), until: expect.any(Number) } });
  });

  it("a card added or removed, a note moved and a setting of every part are each named; the logo's live address is never compared", async () => {
    const { deps, a } = await setup();
    const first = await uploadTour(deps, a.token, clone(v3));
    const tourId = first.tour_id;
    await publishAll(deps, a.token, tourId);
    const d = (await readDraft(deps, a, tourId)).json;
    const [s1, s2] = d.chapters[0].steps as Json[];
    let rev = d.revision;
    const ok = (r: Call) => {
      expect(r.status, r.text).toBe(200);
      rev = r.json.revision;
    };
    ok(await editStep(deps, a, tourId, s1.id, { revision: rev, card: null }));
    ok(await editStep(deps, a, tourId, s2.id, { revision: rev, notes: s2.notes.map((n: Json) => ({ ...n, x: n.x === 50 ? 51 : 50 })) }));
    ok(await editSettings(deps, a, tourId, { revision: rev, spotlight_dim: 30, theme: { card_style: "light", hotspot: "dot", backdrop: "#101010", progress_bar: !d.settings.theme.progress_bar, spotlight_soft: !d.settings.theme.spotlight_soft }, zoom: { percent: 130 }, cta: null, autoplay: { enabled: !d.settings.autoplay.enabled } }));
    const r = (await changes(deps, a, tourId)).json;
    expect(r.steps).toEqual({ ...NONE, card: 1, notes: 1 });
    expect(r.tour).toEqual(["spotlight_dim", "theme.card_style", "theme.hotspot", "theme.backdrop", "theme.progress_bar", "theme.spotlight_soft", "zoom", "cta", "autoplay"]);
    // The cover is the same (its logo is the live copy's address in the snapshot and its name in the draft).
    expect(r.tour).not.toContain("cover");
  });

  it("is paid-gated and isolated as the draft read is", async () => {
    const ctx = await setup({ billing: true });
    const { deps, a, b } = ctx;
    const mine = await smallTour(deps, a.token, [1]);
    const theirs = await smallTour(deps, b.token, [2]);
    const noTour = { error: "not_found", detail: "no such tour" };
    expect([(await changes(deps, a, theirs.tour_id)).status, (await changes(deps, a, theirs.tour_id)).json]).toEqual([404, noTour]);
    expect((await changes(deps, a, "tour_" + "0".repeat(24))).json).toEqual(noTour);
    expect((await changes(deps, a, "nonsense")).json).toEqual(noTour);
    expect((await send(deps, "GET", `/api/v1/tours/${mine.tour_id}/changes`, {})).status).toBe(401);
    await deps.db.run("UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL WHERE id = ?", [a.workspaceId]);
    const r = await changes(deps, a, mine.tour_id);
    expect([r.status, r.json.error]).toEqual([402, "editor_not_in_plan"]);
    expect((await changes(deps, a, theirs.tour_id)).json).toEqual(noTour);
  });
});

describe("preview: the draft as a viewer would see it", SLOW, () => {
  it("serves the draft to its signed-in owner through the real player, with every setting, its pictures from the checked draft routes, never cached or indexed", async () => {
    const { deps, a, sa } = await setup();
    const first = await uploadTour(deps, a.token, clone(v3));
    const tourId = first.tour_id;
    await publishAll(deps, a.token, tourId);
    const d = (await readDraft(deps, a, tourId)).json;
    const s1 = d.chapters[0].steps[0];
    const e1 = await editStep(deps, a, tourId, s1.id, { revision: d.revision, card: { title: "Only in the draft" } });
    await editSettings(deps, a, tourId, { revision: e1.json.revision, theme: { accent: "#123456" }, autoplay: { enabled: true, seconds: 4 } });

    const r = await preview(deps, sa, tourId);
    expect(r.status, r.text).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("connect-src 'none'");
    // The real player, unchanged, and the page's own stylesheet for its bar.
    expect(r.text).toContain(`<script src="${PLAYER_JS_PATH}" defer></script>`);
    expect(r.text).toContain(`<link rel="stylesheet" href="${PLAYER_CSS_PATH}">`);
    expect(r.text).toContain('<meta name="robots" content="noindex, nofollow">');
    expect(r.text).toContain("Preview of your draft");
    expect(r.text).toContain(`href="/tours/${tourId}/edit"`);
    expect(r.text).not.toMatch(/<script>|<style|style="/);
    // The draft, with its settings, exactly as a publish would build it; its pictures from the draft routes.
    const data = dataOf(r.text);
    expect(data.base).toBe(`/api/v1/tours/${tourId}`);
    expect(data.tour.chapters[0].steps[0].card.title).toBe("Only in the draft");
    expect(data.tour.theme.accent).toBe("#123456");
    expect(data.tour.autoplay).toEqual({ enabled: true, seconds: 4 });
    expect(data.tour.cover).toEqual({ ...v3.cover, logo: "logo" });
    expect(data.tour.end).toEqual(v3.end);
    expect(data.tour.zoom).toEqual(v3.zoom);
    expect(data.tour.chapters[0].steps.map((s: Json) => s.image)).toEqual(d.chapters[0].steps.map((s: Json) => `steps/${s.id}/image`));
    expect(data.stamp).toBeUndefined();
    // No storage, public or live address anywhere, and no chapter, workspace or account id.
    expect(r.text).not.toMatch(/u\/up_|"p\/|"v\/|ch_[0-9a-f]{24}|ws_[0-9a-f]{24}|usr_[0-9a-f]{24}/);
    // Each picture it names answers the owner, privately, and nobody else.
    for (const s of data.tour.chapters[0].steps as Json[]) {
      const pic = await send(deps, "GET", `${data.base}/${s.image}`, opts(sa));
      expect([pic.status, pic.headers.get("cache-control")]).toEqual([200, "private, no-store"]);
      expect((await send(deps, "GET", `${data.base}/${s.image}`, {})).status).toBe(401);
    }
    expect((await send(deps, "GET", `${data.base}/logo`, opts(sa))).status).toBe(200);
    // The public page still shows what was published.
    const slug = (await send(deps, "GET", "/api/v1/tours", { token: a.token })).json.tours[0].slug;
    expect((await send(deps, "GET", `/t/${slug}`)).text).not.toContain("Only in the draft");
    // A tour never published previews the same way.
    const fresh = await smallTour(deps, a.token, [1]);
    expect((await preview(deps, sa, fresh.tour_id)).status).toBe(200);
  });

  it("with two addresses the preview on the app address loads the player's script and stylesheet from the app address itself, as its policy allows", async () => {
    const ctx = await makeDeps({ retiredGraceMs: 0, hosts: { tours: "tours.example.com", app: "app.example.com" } });
    const APP = "https://app.example.com";
    await seedAccount(ctx.deps, { admin: true });
    const a: Account = await seedAccount(ctx.deps);
    const s = await sessionOf(ctx.deps, a.userId);
    const headers = { ...s.headers, origin: APP };
    const t = await smallTour(ctx.deps, a.token, [1]);
    const r = await send(ctx.deps, "GET", `/tours/${t.tour_id}/preview`, { headers, origin: APP });
    expect(r.status, r.text).toBe(200);
    const script = /<script src="([^"]+)" defer><\/script>/.exec(r.text)![1];
    const sheets = [...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
    expect(sheets).toEqual([PLAYER_CSS_PATH, "/dash/preview.css"]);
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toContain(`script-src ${APP}${script};`);
    expect(csp).toContain(`style-src ${APP}${PLAYER_CSS_PATH} ${APP}/dash/preview.css;`);
    for (const path of [script, ...sheets]) {
      const f = await send(ctx.deps, "GET", path, { origin: APP });
      expect([f.status, path]).toEqual([200, path]);
    }
    // The player's files stay on the tours address too, where the public pages load them.
    expect((await send(ctx.deps, "GET", script, { origin: "https://tours.example.com" })).status).toBe(200);
  });

  it("answers another workspace's tour exactly as one that does not exist, refuses anyone but a signed-in person, and sends a workspace without a paid plan to the editor's lock line", async () => {
    const ctx = await setup({ billing: true });
    const { deps, a, b, sa } = ctx;
    const mine = await smallTour(deps, a.token, [1]);
    const theirs = await smallTour(deps, b.token, [2]);
    const nobody = await preview(deps, sa, "tour_" + "0".repeat(24));
    expect(nobody.status).toBe(404);
    expect(nobody.headers.get("cache-control")).toBe("private, no-store");
    for (const id of [theirs.tour_id, "tour_" + "f".repeat(24)]) {
      const r = await preview(deps, sa, id);
      expect([r.status, r.text]).toEqual([404, nobody.text]);
      expect([...r.headers.entries()]).toEqual([...nobody.headers.entries()]);
    }
    expect(nobody.text).not.toContain(theirs.tour_id);
    // Not signed in, or a token: refused as every draft route refuses; the preview takes a signed-in person's session alone.
    const out = await preview(deps, null, mine.tour_id);
    expect([out.status, out.text]).toEqual([401, '{"error":"unauthorized"}']);
    const token = await preview(deps, a, mine.tour_id);
    expect([token.status, token.text]).toEqual([401, '{"error":"unauthorized"}']);
    // A trial: to the editor, which says the editor comes with a paid plan; the draft is not shown.
    await deps.db.run("UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL WHERE id = ?", [a.workspaceId]);
    const trial = await preview(deps, sa, mine.tour_id);
    expect([trial.status, trial.headers.get("location")]).toEqual([302, `/tours/${mine.tour_id}/edit`]);
    // Another workspace's tour still answers as none, whatever the caller's plan.
    expect((await preview(deps, sa, theirs.tour_id)).text).toBe(nobody.text);
  });
});
