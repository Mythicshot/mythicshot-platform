// Editing a tour's draft in place (src/draft.ts, card W1a of the web editor), on both targets:
// the draft read, a step's fields, the tour's settings, reordering and removing a chapter's
// steps, the one revision every change is checked against (shared with the Chapters box and
// the replace), the paid-plan rule, publishing an edited draft, and the draft pictures. Every
// request goes through test/bundle.ts, which holds each one to the call budget.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import type { Deps, Stmt } from "../src/ports.ts";
import { LIMITS_DRAFT, workspaceKey } from "../src/rate.ts";
import { clone, commit, createUpload, fixtures, putStep, send, sha256Hex, stepImage, uploadTour, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";

const v2 = fixtures.v2 as Json;
const v3 = fixtures.v3 as Json;
const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const JSON_HEADERS = { "content-type": "application/json" };
const SLOW = { timeout: 120_000 };

type Account = { workspaceId: string; userId: string; token: string };
/** How a request is signed: a token, or a session as the site's own page sends it. */
type As = { token: string } | { headers: Record<string, string> };

async function setup(opts: { billing?: boolean } = {}) {
  const ctx = await makeDeps({ retiredGraceMs: 0 });
  let now = T0;
  ctx.deps.now = () => now;
  const stripe = opts.billing === true ? withBilling(ctx.deps, BILLING_ALL) : null;
  // A site signs nobody in before it has an admin.
  await seedAccount(ctx.deps, { admin: true });
  const a: Account = await seedAccount(ctx.deps);
  const b: Account = await seedAccount(ctx.deps);
  return { ...ctx, a, b, stripe, sa: await sessionOf(ctx.deps, a.userId), advance: (ms: number) => (now += ms) };
}

afterEach(() => vi.restoreAllMocks());

const opts = (as: As, body?: unknown) => {
  const base = "token" in as ? { token: as.token, headers: {} as Record<string, string> } : { headers: { ...as.headers } };
  if (body === undefined) return base;
  return { ...base, body: typeof body === "string" ? body : JSON.stringify(body), headers: { ...base.headers, ...JSON_HEADERS } };
};
const readDraft = (deps: Deps, as: As, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/draft`, opts(as));
const editStep = (deps: Deps, as: As, tourId: string, stepId: string, body: unknown) => send(deps, "PATCH", `/api/v1/tours/${tourId}/steps/${stepId}`, opts(as, body));
const editSettings = (deps: Deps, as: As, tourId: string, body: unknown) => send(deps, "PATCH", `/api/v1/tours/${tourId}/settings`, opts(as, body));
const setSteps = (deps: Deps, as: As, tourId: string, chapterId: string, body: unknown) => send(deps, "PUT", `/api/v1/tours/${tourId}/chapters/${chapterId}/steps`, opts(as, body));
const chapters = (deps: Deps, as: As, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/chapters`, opts(as));
const publish = (deps: Deps, token: string, tourId: string, publishId?: string) =>
  send(deps, "POST", `/api/v1/tours/${tourId}/publish`, publishId === undefined ? { token } : { token, body: JSON.stringify({ publish_id: publishId }), headers: JSON_HEADERS });
async function publishAll(deps: Deps, token: string, tourId: string): Promise<Call> {
  let r = await publish(deps, token, tourId);
  while (r.status === 202) r = await publish(deps, token, tourId, r.json.publish_id);
  expect(r.status, r.text).toBe(200);
  return r;
}
const snapshotOf = async (deps: Deps, tourId: string) => JSON.parse((await deps.db.first<{ data: string }>("SELECT data FROM snapshot WHERE tour_id = ?", [tourId]))!.data) as Json;
const tours = async (deps: Deps, token: string) => (await send(deps, "GET", "/api/v1/tours", { token })).json.tours as Json[];

/** Every row the feature could touch and both stores' keys, to show a refusal changed nothing. */
async function everything(ctx: { deps: Deps; draftKeys: () => Promise<string[]>; publicKeys: () => Promise<string[]> }) {
  const out: Json = {};
  for (const t of ["tour", "chapter", "step", "replaced_object", "upload", "upload_step", "snapshot", "snapshot_object", "public_object", "publish_job"]) {
    out[t] = await ctx.deps.db.all(`SELECT * FROM ${t} ORDER BY rowid`);
  }
  out.drafts = await ctx.draftKeys();
  out.public = await ctx.publicKeys();
  return out;
}

/** A manifest of small PNG steps, one per entry of `pics`: the same number gives the same bytes. */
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

/** The v3 fixture as a new tour (with its logo), and a second chapter of two small steps. */
async function richTour(deps: Deps, token: string) {
  const first = await uploadTour(deps, token, clone(v3));
  const second = await smallTour(deps, token, [7, 8], "Second", first.tour_id);
  return { tour: first.tour_id, first: first.chapter_id, second: second.chapter_id };
}

describe("draft: the read", SLOW, () => {
  it("gives the settings and every chapter's steps in order, each with its fields, its picture's size and the address the editor fetches it from", async () => {
    const ctx = await setup();
    const { deps, a, sa } = ctx;
    const t = await richTour(deps, a.token);
    const r = await readDraft(deps, a, t.tour);
    expect(r.status, r.text).toBe(200);
    const revision = (await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ?", [t.tour]))!.v;
    const ids = await deps.db.all<{ id: string; chapter_id: string }>("SELECT id, chapter_id FROM step WHERE tour_id = ? ORDER BY position, id", [t.tour]);
    const of = (chapter: string) => ids.filter((s) => s.chapter_id === chapter).map((s) => s.id);
    const [s1, s2, s3] = of(t.first);
    const image = (id: string) => `/api/v1/tours/${t.tour}/steps/${id}/image`;
    // Each step names its picture (card W3): 16 hex characters, the same for steps that share one file.
    const PIC = expect.stringMatching(/^[0-9a-f]{16}$/);
    expect(r.json).toEqual({
      revision,
      title: "Send an invoice",
      logo: "logo.png",
      logo_image: `/api/v1/tours/${t.tour}/logo`,
      settings: {
        spotlight_dim: 60,
        theme: v3.theme,
        zoom: v3.zoom,
        cover: v3.cover,
        cta: v3.cta,
        end: v3.end,
        autoplay: v3.autoplay,
      },
      chapters: [
        {
          id: t.first,
          title: "Send an invoice",
          steps: [
            { id: s1, width: 1280, height: 720, image: image(s1), picture: PIC, recorded_click: v3.steps[0].click, click: v3.steps[0].click, spotlight: v3.steps[0].spotlight, notes: v3.steps[0].notes, card: v3.steps[0].card, advance: "anywhere", zoom: false },
            { id: s2, width: 1280, height: 720, image: image(s2), picture: PIC, recorded_click: v3.steps[1].click, click: v3.steps[1].click, spotlight: null, notes: v3.steps[1].notes, card: v3.steps[1].card, advance: "hotspot", zoom: null },
            { id: s3, width: 1280, height: 720, image: image(s3), picture: PIC, recorded_click: null, click: null, spotlight: null, notes: [], card: v3.steps[2].card, advance: "hotspot", zoom: null },
          ],
        },
        {
          id: t.second,
          title: "Second",
          steps: of(t.second).map((id) => ({ id, width: 64, height: 64, image: image(id), picture: PIC, recorded_click: v2.steps[1].click, click: v2.steps[1].click, spotlight: null, notes: v2.steps[1].notes, card: null, advance: "hotspot", zoom: null })),
        },
      ],
    });
    // The revision is the one the Chapters box reads and sends back.
    expect((await chapters(deps, a, t.tour)).json.revision).toBe(revision);
    // A session reads the same; and the picture's address answers the draft picture to the
    // signed-in editor (token or session), privately, never a storage or public address.
    expect((await readDraft(deps, sa, t.tour)).json).toEqual(r.json);
    for (const as of [a, sa] as As[]) {
      const pic = await send(deps, "GET", image(s1), opts(as));
      expect(pic.status).toBe(200);
      expect(pic.headers.get("content-type")).toBe("image/png");
      expect(pic.headers.get("cache-control")).toBe("private, no-store");
      expect(pic.bytes).toEqual(stepImage(v3.steps[0]));
    }
    expect(r.text).not.toMatch(/u\/up_|"p\/|"v\/|https?:\/\/[^"]*\/(?:u|p|v)\//);
    expect((await send(deps, "GET", image(s1), {})).status).toBe(401);
  });

  it("a tour of a version 1 or 2 manifest reads with the settings it plays with: zoom and the progress bar off, no cover, button or end card", async () => {
    const { deps, a } = await setup();
    const t = await uploadTour(deps, a.token, clone(v2));
    const r = await readDraft(deps, a, t.tour_id);
    expect([r.json.logo, r.json.logo_image]).toEqual([null, null]);
    expect(r.json.settings).toEqual({
      spotlight_dim: v2.spotlight_dim ?? null,
      theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: false, backdrop: "auto", spotlight_soft: true },
      zoom: { enabled: false, percent: 118 },
      cover: null,
      cta: null,
      end: null,
      autoplay: { enabled: false, seconds: 5 },
    });
  });

  it("answers 404 for another workspace's tour and for a tour that does not exist, and 401 without a credential", async () => {
    const { deps, a, b } = await setup();
    const theirs = await smallTour(deps, b.token, [1]);
    expect([(await readDraft(deps, a, theirs.tour_id)).status, (await readDraft(deps, a, theirs.tour_id)).json]).toEqual([404, { error: "not_found", detail: "no such tour" }]);
    expect((await readDraft(deps, a, "tour_" + "0".repeat(24))).json).toEqual({ error: "not_found", detail: "no such tour" });
    expect((await readDraft(deps, a, "nonsense")).json).toEqual({ error: "not_found", detail: "no such tour" });
    expect((await send(deps, "GET", `/api/v1/tours/${theirs.tour_id}/draft`, {})).status).toBe(401);
  });
});

describe("draft: one step's fields", SLOW, () => {
  it("changes only the fields sent, merges a card into the one it has, trims text, moves the revision on by one, and changes nothing a viewer sees", async () => {
    const ctx = await setup();
    const { deps, a, sa } = ctx;
    const t = await richTour(deps, a.token);
    await publishAll(deps, a.token, t.tour);
    const live = await snapshotOf(deps, t.tour);
    const before = (await readDraft(deps, a, t.tour)).json;
    const step = before.chapters[0].steps[0];
    const r = await editStep(deps, sa, t.tour, step.id, { revision: before.revision, card: { title: "  Paid invoices  " }, click: { x: 12.5, y: 80 } });
    expect(r.status, r.text).toBe(200);
    const want = { ...step, click: { x: 12.5, y: 80 }, card: { ...step.card, title: "Paid invoices" } };
    expect(r.json).toEqual({ revision: before.revision + 1, step: want });
    const after = (await readDraft(deps, a, t.tour)).json;
    expect(after.revision).toBe(before.revision + 1);
    expect(after.chapters[0].steps).toEqual([want, ...before.chapters[0].steps.slice(1)]);
    expect(after.settings).toEqual(before.settings);
    // Nothing public moved; the list says the draft has changes.
    expect(await snapshotOf(deps, t.tour)).toEqual(live);
    expect((await tours(deps, a.token))[0].unpublished_changes).toBe(true);
    // The Chapters box sees the new revision too.
    expect((await chapters(deps, a, t.tour)).json.revision).toBe(after.revision);

    // Every other field, by token: a card removed, notes replaced, a spotlight cleared, the advance and zoom.
    const notes = [{ kind: "text", x: 1, y: 2, text: " Hi\nthere ", size: 3, color: "#ABCDEF" }];
    const second = await editStep(deps, a, t.tour, step.id, { revision: after.revision, card: null, notes, spotlight: null, advance: "hotspot", zoom: true });
    expect(second.status, second.text).toBe(200);
    expect(second.json.step).toEqual({ ...want, card: null, notes: [{ kind: "text", x: 1, y: 2, text: "Hi\nthere", size: 3, color: "#abcdef" }], spotlight: null, advance: "hotspot", zoom: true });
    expect(second.json.revision).toBe(after.revision + 1);
    // A card on a step that has none starts from the defaults, as an upload's does.
    const third = await editStep(deps, a, t.tour, step.id, { revision: second.json.revision, card: { body: "New" } });
    expect(third.json.step.card).toEqual({ title: "", body: "New", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" });
  });

  it("a change that changes nothing answers the step as it is, at the same revision", async () => {
    const { deps, a } = await setup();
    const t = await richTour(deps, a.token);
    const before = (await readDraft(deps, a, t.tour)).json;
    const step = before.chapters[0].steps[1];
    for (const body of [{ revision: before.revision }, { revision: before.revision, advance: step.advance, card: { title: step.card.title } }]) {
      const r = await editStep(deps, a, t.tour, step.id, body);
      expect(r.json).toEqual({ revision: before.revision, step });
    }
    expect((await readDraft(deps, a, t.tour)).json.revision).toBe(before.revision);
  });

  it("refuses every value the upload manifest refuses, an unknown field, and a body that is not one, each changing nothing", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await richTour(deps, a.token);
    const d = (await readDraft(deps, a, t.tour)).json;
    const [withClick, , noClick] = d.chapters[0].steps;
    const rev = d.revision;
    const snap = await everything(ctx);
    const cases: [string, string, unknown, number, string, RegExp?][] = [
      ["not JSON", withClick.id, "{", 400, "bad_request"],
      ["not an object", withClick.id, [rev], 400, "bad_request"],
      ["no revision", withClick.id, { advance: "hotspot" }, 400, "bad_request"],
      ["a revision that is not a whole number", withClick.id, { revision: "1" }, 400, "bad_request"],
      ["an unknown field", withClick.id, { revision: rev, image: "step-009.png" }, 400, "bad_field", /^image: /],
      ["an unknown field whose name is not plain, which is never repeated", withClick.id, { revision: rev, "a b<i>": 1 }, 400, "bad_field", /^the change: holds a field that cannot be changed$/],
      ["an unknown field of the card", withClick.id, { revision: rev, card: { colour: "#ffffff" } }, 400, "bad_field", /^card\.colour: /],
      ["an unknown field of a note", withClick.id, { revision: rev, notes: [{ kind: "text", x: 1, y: 1, text: "a", size: 1, color: "#000000", w: 3 }] }, 400, "bad_field", /^notes\[0\]\.w: /],
      ["a card title over its limit", withClick.id, { revision: rev, card: { title: "x".repeat(81) } }, 400, "bad_field", /^card\.title: must be at most 80 characters/],
      ["a card body with a control character", withClick.id, { revision: rev, card: { body: "a\u0007b" } }, 400, "bad_field", /^card\.body: /],
      ["an empty button label", withClick.id, { revision: rev, card: { next_label: "  " } }, 400, "bad_field", /^card\.next_label: must not be empty/],
      ["a card with neither title nor body", withClick.id, { revision: rev, card: { title: "", body: "" } }, 400, "bad_field", /^card: needs a title or a body/],
      ["a card pointing at the hotspot of a step with no click", noClick.id, { revision: rev, card: { anchor: "hotspot" } }, 400, "bad_field", /^card\.anchor: /],
      ["the click removed from a step whose card points at the hotspot", withClick.id, { revision: rev, click: null }, 400, "bad_field", /^card\.anchor: /],
      ["a point with no anchor at a point", withClick.id, { revision: rev, card: { point: { x: 1, y: 1 } } }, 400, "bad_field", /^card\.point: /],
      ["a placement unknown", withClick.id, { revision: rev, card: { placement: "middle" } }, 400, "bad_field", /^card\.placement: /],
      ["a click outside the picture", withClick.id, { revision: rev, click: { x: 101, y: 1 } }, 400, "bad_field", /^click\.x: /],
      ["a spotlight that ends outside the picture", withClick.id, { revision: rev, spotlight: { x: 90, y: 1, w: 20, h: 5 } }, 400, "bad_field", /^spotlight: /],
      ["too many notes", withClick.id, { revision: rev, notes: Array.from({ length: 21 }, () => ({ kind: "text", x: 1, y: 1, text: "a", size: 1, color: "#000000" })) }, 400, "bad_field", /^notes: /],
      ["a note colour by name", withClick.id, { revision: rev, notes: [{ kind: "text", x: 1, y: 1, text: "a", size: 1, color: "red" }] }, 400, "bad_field", /^notes\[0\]\.color: /],
      ["an advance unknown", withClick.id, { revision: rev, advance: "never" }, 400, "bad_field", /^advance: /],
      ["a zoom that is not true, false or null", withClick.id, { revision: rev, zoom: "on" }, 400, "bad_field", /^zoom: /],
      ["notes set to null", withClick.id, { revision: rev, notes: null }, 400, "bad_field", /^notes: /],
      ["a body over its limit", withClick.id, JSON.stringify({ revision: rev, pad: "x".repeat(300_000) }), 413, "too_large"],
      ["a stale revision", withClick.id, { revision: rev - 1, advance: "hotspot" }, 409, "tour_changed"],
      ["a step that does not exist", "st_" + "0".repeat(24), { revision: rev, advance: "hotspot" }, 404, "not_found"],
    ];
    for (const [what, stepId, body, status, error, detail] of cases) {
      const r = await editStep(deps, a, t.tour, stepId, body);
      expect([r.status, r.json?.error], what).toEqual([status, error]);
      if (detail !== undefined) expect(r.json.detail, what).toMatch(detail);
    }
    expect(await everything(ctx)).toEqual(snap);
  });

  it("a spotlight needs the tour's darkening, as an upload's does; once the settings have one it is taken", async () => {
    const { deps, a } = await setup();
    const t = await smallTour(deps, a.token, [1, 2]);
    await deps.db.run("UPDATE tour SET spotlight_dim = NULL WHERE id = ?", [t.tour_id]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const step = d.chapters[0].steps[0];
    const box = { x: 10, y: 10, w: 20, h: 20 };
    const r = await editStep(deps, a, t.tour_id, step.id, { revision: d.revision, spotlight: box });
    expect([r.status, r.json.error]).toEqual([400, "bad_field"]);
    expect(r.json.detail).toMatch(/^spotlight: /);
    const set = await editSettings(deps, a, t.tour_id, { revision: d.revision, spotlight_dim: 40 });
    expect(set.status, set.text).toBe(200);
    const ok = await editStep(deps, a, t.tour_id, step.id, { revision: set.json.revision, spotlight: box });
    expect([ok.status, ok.json.step.spotlight]).toEqual([200, box]);
    // And the darkening cannot be taken away while a step has a spotlight.
    const off = await editSettings(deps, a, t.tour_id, { revision: ok.json.revision, spotlight_dim: null });
    expect([off.status, off.json.error]).toEqual([400, "bad_field"]);
    expect(off.json.detail).toMatch(/^spotlight_dim: /);
  });

  it("is refused at a revision the draft has moved past: another tab's change, a replace from the app, a change of the chapters", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const step = d.chapters[0].steps[0];
    // Another tab.
    expect((await editStep(deps, a, t.tour_id, step.id, { revision: d.revision, advance: "anywhere" })).status).toBe(200);
    const stale = await editStep(deps, a, t.tour_id, step.id, { revision: d.revision, zoom: true });
    expect([stale.status, stale.json.error]).toEqual([409, "tour_changed"]);
    // The app replacing the chapter.
    const now = (await readDraft(deps, a, t.tour_id)).json;
    const m = smallManifest([1, 3], "Replaced");
    const sha256 = await Promise.all([1, 3].map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
    const created = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    expect(created.status, created.text).toBe(201);
    expect((await putStep(deps, a.token, created.json.upload_id, 2, stepImage(m.steps[1], 3))).status).toBe(204);
    expect((await commit(deps, a.token, created.json.upload_id)).status).toBe(201);
    const snap = await everything(ctx);
    for (const r of [
      await editStep(deps, a, t.tour_id, step.id, { revision: now.revision, zoom: true }),
      await editSettings(deps, a, t.tour_id, { revision: now.revision, theme: { accent: "#000000" } }),
      await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: now.revision, steps: now.chapters[0].steps.map((s: Json) => s.id).reverse() }),
    ]) {
      // The replaced chapter's steps are new, so the old step is gone too; the revision is looked at first.
      expect([r.status, r.json.error]).toEqual([409, "tour_changed"]);
    }
    expect(await everything(ctx)).toEqual(snap);
  });

  it("an edit makes the app's next replace answer other_changes, as any other change of the draft does", async () => {
    const { deps, a } = await setup();
    const t = await smallTour(deps, a.token, [1, 2]);
    await publishAll(deps, a.token, t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    expect((await editStep(deps, a, t.tour_id, d.chapters[0].steps[1].id, { revision: d.revision, card: { title: "Edited on the web", anchor: "none" } })).status).toBe(200);
    const m = smallManifest([1, 2], "Replaced");
    const sha256 = await Promise.all([1, 2].map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
    const created = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    expect(created.json.have).toEqual([1, 2]);
    const done = await commit(deps, a.token, created.json.upload_id);
    expect([done.status, done.json.publish]).toEqual([201, "other_changes"]);
  });
});

describe("draft: the tour's settings", SLOW, () => {
  it("merges each object sent into the one the tour has, takes null for the ones a tour may go without, and refuses what an upload refuses", async () => {
    const ctx = await setup();
    const { deps, a, sa } = ctx;
    const t = await richTour(deps, a.token);
    const d = (await readDraft(deps, a, t.tour)).json;
    const r = await editSettings(deps, sa, t.tour, {
      revision: d.revision,
      theme: { accent: "#FF0000", card_style: "light" },
      zoom: { percent: 130 },
      cover: { title: " Welcome " },
      end: { text: "Bye", secondary: { label: "Docs", url: "HTTPS://docs.example.com/x" } },
      autoplay: { enabled: true },
      spotlight_dim: 75,
      cta: null,
    });
    expect(r.status, r.text).toBe(200);
    const want = {
      spotlight_dim: 75,
      theme: { ...v3.theme, accent: "#ff0000", card_style: "light" },
      zoom: { ...v3.zoom, percent: 130 },
      cover: { ...v3.cover, title: "Welcome" },
      cta: null,
      end: { ...v3.end, text: "Bye", secondary: { label: "Docs", url: "https://docs.example.com/x" } },
      autoplay: { ...v3.autoplay, enabled: true },
    };
    expect(r.json).toEqual({ revision: d.revision + 1, settings: want });
    const after = (await readDraft(deps, a, t.tour)).json;
    expect(after.settings).toEqual(want);
    expect(after.chapters).toEqual(d.chapters);
    // No cover, then a new one from its defaults (its title is required); the logo may be left off.
    const off = await editSettings(deps, a, t.tour, { revision: after.revision, cover: null, end: null });
    expect([off.json.settings.cover, off.json.settings.end]).toEqual([null, null]);
    const missing = await editSettings(deps, a, t.tour, { revision: off.json.revision, cover: { body: "No title" } });
    expect([missing.status, missing.json.error]).toEqual([400, "bad_field"]);
    expect(missing.json.detail).toMatch(/^cover\.title: is required/);
    const fresh = await editSettings(deps, a, t.tour, { revision: off.json.revision, cover: { title: "Again", logo: null } });
    expect(fresh.json.settings.cover).toEqual({ title: "Again", body: "", button: "Start", logo: null });
    const logo = await editSettings(deps, a, t.tour, { revision: fresh.json.revision, cover: { logo: "logo.png" } });
    expect(logo.json.settings.cover.logo).toBe("logo.png");

    const snap = await everything(ctx);
    const rev = logo.json.revision;
    const cases: [string, unknown, number, string, RegExp?][] = [
      ["an unknown field", { revision: rev, title: "Renamed" }, 400, "bad_field", /^title: /],
      ["an unknown field of the theme", { revision: rev, theme: { font: "serif" } }, 400, "bad_field", /^theme\.font: /],
      ["an unknown field of a link", { revision: rev, cta: { label: "Go", url: "https://a.example.com", target: "_blank" } }, 400, "bad_field", /^cta\.target: /],
      ["a theme of null", { revision: rev, theme: null }, 400, "bad_field", /^theme: /],
      ["an accent by name", { revision: rev, theme: { accent: "red" } }, 400, "bad_field", /^theme\.accent: /],
      ["a zoom too far", { revision: rev, zoom: { percent: 141 } }, 400, "bad_field", /^zoom\.percent: /],
      ["autoplay too fast", { revision: rev, autoplay: { seconds: 1 } }, 400, "bad_field", /^autoplay\.seconds: /],
      ["a darkening too light", { revision: rev, spotlight_dim: 5 }, 400, "bad_field", /^spotlight_dim: /],
      ["a link over http", { revision: rev, cta: { label: "Go", url: "http://a.example.com" } }, 400, "bad_field", /^cta\.url: /],
      ["a link to an address", { revision: rev, end: { primary: { label: "Go", url: "https://127.0.0.1/" } } }, 400, "bad_field", /^end\.primary\.url: /],
      ["a cover title over its limit", { revision: rev, cover: { title: "x".repeat(81) } }, 400, "bad_field", /^cover\.title: /],
      ["a logo the tour does not have", { revision: rev, cover: { logo: "logo.jpg" } }, 400, "bad_field", /^cover\.logo: /],
      ["a stale revision", { revision: rev - 1, theme: { accent: "#000000" } }, 409, "tour_changed"],
      ["no revision", { theme: { accent: "#000000" } }, 400, "bad_request"],
    ];
    for (const [what, body, status, error, detail] of cases) {
      const res = await editSettings(deps, a, t.tour, body);
      expect([res.status, res.json?.error], what).toEqual([status, error]);
      if (detail !== undefined) expect(res.json.detail, what).toMatch(detail);
    }
    expect(await everything(ctx)).toEqual(snap);
  });

  it("a tour with no logo takes no logo on its cover", async () => {
    const { deps, a } = await setup();
    const t = await smallTour(deps, a.token, [1]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const r = await editSettings(deps, a, t.tour_id, { revision: d.revision, cover: { title: "Hello", logo: "logo.png" } });
    expect([r.status, r.json.error]).toEqual([400, "bad_field"]);
    expect((await editSettings(deps, a, t.tour_id, { revision: d.revision, cover: { title: "Hello" } })).json.settings.cover).toEqual({ title: "Hello", body: "", button: "Start", logo: null });
  });
});

describe("draft: reordering and removing steps", SLOW, () => {
  it("reorders a chapter's steps, removes the ones left out with their pictures, closes a replace of the chapter still being uploaded, and leaves every other chapter alone", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2, 3, 4]);
    const other = await smallTour(deps, a.token, [5], "Other", t.tour_id);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2, s3, s4] = d.chapters[0].steps.map((s: Json) => s.id);
    const keyOf = async (id: string) => (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE id = ?", [id]))!.k;
    const gone = await keyOf(s2);
    const kept = await Promise.all([s1, s3, s4].map(keyOf));
    // A replace of this chapter, still being uploaded: it reuses this chapter's pictures, so it can no longer commit once one goes.
    const m = smallManifest([1, 2], "Replace");
    const sha256 = await Promise.all([1, 2].map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
    const open = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    expect(open.status, open.text).toBe(201);

    const r = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: [s4, s1, s3] });
    expect(r.status, r.text).toBe(200);
    const byId = new Map<string, Json>(d.chapters[0].steps.map((s: Json) => [s.id, s]));
    expect(r.json).toEqual({ revision: d.revision + 1, chapter: { id: t.chapter_id, title: "Small", steps: [s4, s1, s3].map((id) => byId.get(id)) } });
    const after = (await readDraft(deps, a, t.tour_id)).json;
    expect(after.chapters).toEqual([r.json.chapter, d.chapters[1]]);
    expect(after.chapters[1].id).toBe(other.chapter_id);
    // The removed picture is deleted, the others stay; nothing is left waiting.
    const drafts = await ctx.draftKeys();
    expect(drafts).not.toContain(gone);
    for (const k of kept) expect(drafts).toContain(k);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
    // The open replace is gone, and its commit answers as for no upload.
    expect(await deps.db.all("SELECT id FROM upload")).toEqual([]);
    expect((await commit(deps, a.token, open.json.upload_id)).status).toBe(404);
    // The storage count follows the steps that remain.
    expect((await send(deps, "GET", "/api/v1/usage", { token: a.token })).json.used_bytes).toBe(4 * 120);
  });

  it("keeps a picture another step still uses, and a picture a publish of the draft before still copies until it is done", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    // Fourteen pictures: more than one publish request copies, so the publish is in progress between requests.
    const t = await smallTour(deps, a.token, Array.from({ length: 14 }, (_, i) => i + 1));
    const ids = (await readDraft(deps, a, t.tour_id)).json.chapters[0].steps.map((s: Json) => s.id) as string[];
    // Two steps share one picture, as a replace that sent the same picture twice makes them.
    const shared = (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE id = ?", [ids[0]]))!.k;
    const orphan = (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE id = ?", [ids[1]]))!.k;
    await deps.db.run("UPDATE step SET image_key = ? WHERE id = ?", [shared, ids[1]]);
    await deps.drafts.delete([orphan]);
    const started = await publish(deps, a.token, t.tour_id);
    expect(started.status).toBe(202);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const last = (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE id = ?", [ids[13]]))!.k;
    const r = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: ids.slice(1, 13) });
    expect(r.status, r.text).toBe(200);
    // The shared picture is used by a kept step: never queued. The last one waits for the publish.
    expect((await deps.db.all<{ image_key: string }>("SELECT image_key FROM replaced_object")).map((x) => x.image_key)).toEqual([last]);
    expect(await ctx.draftKeys()).toContain(shared);
    expect(await ctx.draftKeys()).toContain(last);
    // The publish finishes from the draft it started from, all fourteen steps.
    let p = await publish(deps, a.token, t.tour_id, started.json.publish_id);
    while (p.status === 202) p = await publish(deps, a.token, t.tour_id, p.json.publish_id);
    expect([p.status, p.json.steps]).toEqual([200, 14]);
    // Then the next request of the workspace removes it.
    await tours(deps, a.token);
    expect(await ctx.draftKeys()).not.toContain(last);
    expect(await deps.db.all("SELECT * FROM replaced_object")).toEqual([]);
  });

  it("refuses an empty list, a step of another chapter or workspace, a step listed twice, a chapter of another tour, and a stale revision, each changing nothing", async () => {
    const ctx = await setup();
    const { deps, a, b } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const other = await smallTour(deps, a.token, [3], "Other", t.tour_id);
    const elsewhere = await smallTour(deps, a.token, [4], "Elsewhere");
    const theirs = await smallTour(deps, b.token, [5]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const [s1, s2] = d.chapters[0].steps.map((s: Json) => s.id);
    const otherStep = d.chapters[1].steps[0].id;
    const theirStep = (await deps.db.first<{ id: string }>("SELECT id FROM step WHERE tour_id = ?", [theirs.tour_id]))!.id;
    const snap = await everything(ctx);
    const rev = d.revision;
    const cases: [string, string, string, unknown, number, string, string?][] = [
      ["an empty list", t.tour_id, t.chapter_id, { revision: rev, steps: [] }, 400, "last_step"],
      ["a step listed twice", t.tour_id, t.chapter_id, { revision: rev, steps: [s1, s1, s2] }, 400, "bad_request"],
      ["a list of numbers", t.tour_id, t.chapter_id, { revision: rev, steps: [1] }, 400, "bad_request"],
      ["an unknown field", t.tour_id, t.chapter_id, { revision: rev, steps: [s1, s2], chapter: other.chapter_id }, 400, "bad_request"],
      ["a step of another chapter", t.tour_id, t.chapter_id, { revision: rev, steps: [s1, s2, otherStep] }, 404, "not_found", "no such step"],
      ["a step of another workspace", t.tour_id, t.chapter_id, { revision: rev, steps: [s1, s2, theirStep] }, 404, "not_found", "no such step"],
      ["a chapter of another tour", t.tour_id, elsewhere.chapter_id, { revision: rev, steps: [s1, s2] }, 404, "not_found", "no such chapter"],
      ["a chapter of another workspace", t.tour_id, theirs.chapter_id, { revision: rev, steps: [theirStep] }, 404, "not_found", "no such chapter"],
      ["another workspace's tour", theirs.tour_id, theirs.chapter_id, { revision: 0, steps: [theirStep] }, 404, "not_found", "no such tour"],
      ["a stale revision", t.tour_id, t.chapter_id, { revision: rev - 1, steps: [s2] }, 409, "tour_changed"],
      ["too many ids", t.tour_id, t.chapter_id, { revision: rev, steps: Array.from({ length: 401 }, (_, i) => "st_" + String(i).padStart(24, "0")) }, 400, "bad_request"],
    ];
    for (const [what, tourId, chapterId, body, status, error, detail] of cases) {
      const r = await setSteps(deps, a, tourId, chapterId, body);
      expect([r.status, r.json?.error], what).toEqual([status, error]);
      if (detail !== undefined) expect(r.json.detail, what).toBe(detail);
    }
    expect(await everything(ctx)).toEqual(snap);
    // The order as it is changes nothing and keeps the revision.
    const same = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: rev, steps: [s1, s2] });
    expect([same.status, same.json.revision]).toEqual([200, rev]);
    expect(await everything(ctx)).toEqual(snap);
  });
});

describe("draft: publishing an edited draft", SLOW, () => {
  it("puts every edit live at the next publish, exactly as the player reads it", async () => {
    const { deps, a } = await setup();
    const t = await richTour(deps, a.token);
    await publishAll(deps, a.token, t.tour);
    const d = (await readDraft(deps, a, t.tour)).json;
    const [s1, s2, s3] = d.chapters[0].steps.map((s: Json) => s.id);
    let rev = d.revision;
    const step = await editStep(deps, a, t.tour, s2, { revision: rev, card: { title: "Pick the customer", placement: "left" }, click: { x: 30, y: 40 }, zoom: true });
    rev = step.json.revision;
    const settings = await editSettings(deps, a, t.tour, { revision: rev, theme: { accent: "#123456" }, end: { text: "Done" }, cover: null });
    rev = settings.json.revision;
    const order = await setSteps(deps, a, t.tour, t.first, { revision: rev, steps: [s3, s2] });
    expect(order.status, order.text).toBe(200);
    await publishAll(deps, a.token, t.tour);
    const snap = await snapshotOf(deps, t.tour);
    expect(snap.theme.accent).toBe("#123456");
    expect(snap.end).toEqual({ ...v3.end, text: "Done" });
    expect(snap.cover).toBeNull();
    expect(snap.chapters[0].steps.map((s: Json) => s.id)).toEqual([s3, s2]);
    expect(snap.chapters[0].steps.map((s: Json) => s.id)).not.toContain(s1);
    expect(snap.chapters[0].steps[1]).toMatchObject({ click: { x: 30, y: 40, size: 4 }, zoom: true, card: { ...v3.steps[1].card, title: "Pick the customer", placement: "left" } });
    expect(snap.chapters[1].steps).toHaveLength(2);
    expect((await tours(deps, a.token))[0].unpublished_changes).toBe(false);
    // The public page renders it.
    const page = await send(deps, "GET", `/t/${(await tours(deps, a.token))[0].slug}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Pick the customer");
  });
});

describe("draft: rework (second review)", SLOW, () => {
  it("keeps where the recording's click was: the read gives it beside the pulse, an edit never changes it, the pulse can be put back on it, and the published snapshot carries no new field", async () => {
    const { deps, a } = await setup();
    const t = await richTour(deps, a.token);
    const d = (await readDraft(deps, a, t.tour)).json;
    const step = d.chapters[0].steps[0];
    expect(step.recorded_click).toEqual(v3.steps[0].click);
    const moved = await editStep(deps, a, t.tour, step.id, { revision: d.revision, click: { x: 5, y: 6 } });
    expect([moved.json.step.click, moved.json.step.recorded_click]).toEqual([{ x: 5, y: 6 }, v3.steps[0].click]);
    const again = (await readDraft(deps, a, t.tour)).json.chapters[0].steps[0];
    expect([again.click, again.recorded_click]).toEqual([{ x: 5, y: 6 }, v3.steps[0].click]);
    // Unknown to a change: it is never written by the editor.
    const refusedChange = await editStep(deps, a, t.tour, step.id, { revision: moved.json.revision, recorded_click: { x: 1, y: 1 } });
    expect([refusedChange.status, refusedChange.json.error]).toEqual([400, "bad_field"]);
    const back = await editStep(deps, a, t.tour, step.id, { revision: moved.json.revision, click: again.recorded_click });
    expect(back.json.step.click).toEqual(v3.steps[0].click);
    // A replace from the app records its own clicks.
    const m = smallManifest([1, 2], "Replaced");
    m.steps[0].click = { x: 33, y: 44 };
    const created = await createUpload(deps, a.token, m, { kind: "replace", tour_id: t.tour, chapter_id: t.second });
    for (let i = 0; i < 2; i++) expect((await putStep(deps, a.token, created.json.upload_id, i + 1, stepImage(m.steps[i], i + 1))).status).toBe(204);
    expect((await commit(deps, a.token, created.json.upload_id)).status).toBe(201);
    const replaced = (await readDraft(deps, a, t.tour)).json.chapters[1].steps[0];
    expect([replaced.click, replaced.recorded_click]).toEqual([{ x: 33, y: 44 }, { x: 33, y: 44 }]);
    // The snapshot's steps hold exactly the fields they always held.
    await publishAll(deps, a.token, t.tour);
    for (const ch of (await snapshotOf(deps, t.tour)).chapters as Json[]) {
      for (const st of ch.steps as Json[]) expect(Object.keys(st)).toEqual(["id", "image", "width", "height", "click", "caption", "spotlight", "notes", "card", "advance", "zoom"]);
    }
  });

  it("serves the tour's draft logo to the signed-in editor alone, privately, as a step's picture is served", async () => {
    const { deps, a, b, sa } = await setup();
    const t = await richTour(deps, a.token);
    const plain = await smallTour(deps, a.token, [1]);
    const theirs = await uploadTour(deps, b.token, clone(v3));
    const logo = `/api/v1/tours/${t.tour}/logo`;
    for (const as of [a, sa] as As[]) {
      const r = await send(deps, "GET", logo, opts(as));
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("image/png");
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(r.headers.get("content-disposition")).toBe('inline; filename="logo.png"');
    }
    const none = { error: "not_found", detail: "no such logo" };
    for (const path of [`/api/v1/tours/${theirs.tour_id}/logo`, `/api/v1/tours/${plain.tour_id}/logo`, `/api/v1/tours/tour_${"0".repeat(24)}/logo`, "/api/v1/tours/nonsense/logo"]) {
      const r = await send(deps, "GET", path, opts(a));
      expect([r.status, r.json], path).toEqual([404, none]);
    }
    expect((await send(deps, "GET", logo, {})).status).toBe(401);
  });

  it("refuses __proto__, constructor and prototype at the top of a change like any field it does not know, and changes nothing", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await richTour(deps, a.token);
    const d = (await readDraft(deps, a, t.tour)).json;
    const step = d.chapters[0].steps[0].id;
    const snap = await everything(ctx);
    for (const name of ["__proto__", "constructor", "prototype"]) {
      for (const inner of ['{"card":{"title":"Sneaked"}}', '{"accent":"#000000"}', "null", "1"]) {
        const raw = `{"revision":${d.revision},"${name}":${inner}}`;
        for (const r of [await editStep(deps, a, t.tour, step, raw), await editSettings(deps, a, t.tour, raw)]) {
          expect([r.status, r.json.error], raw).toEqual([400, "bad_field"]);
          expect(r.json.detail, raw).toBe(`${name}: is not a field that can be changed`);
        }
      }
    }
    expect(await everything(ctx)).toEqual(snap);
  });

  it("a step of another of the caller's own tours answers as no step, in a change of a step and in a chapter's list", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const other = await smallTour(deps, a.token, [3], "Other tour");
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const mine = d.chapters[0].steps.map((x: Json) => x.id);
    const foreign = (await readDraft(deps, a, other.tour_id)).json.chapters[0].steps[0].id;
    const snap = await everything(ctx);
    const one = await editStep(deps, a, t.tour_id, foreign, { revision: d.revision, zoom: true });
    expect([one.status, one.json]).toEqual([404, { error: "not_found", detail: "no such step" }]);
    const list = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: [...mine, foreign] });
    expect([list.status, list.json]).toEqual([404, { error: "not_found", detail: "no such step" }]);
    const swap = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: [mine[0], foreign] });
    expect([swap.status, swap.json]).toEqual([404, { error: "not_found", detail: "no such step" }]);
    expect(await everything(ctx)).toEqual(snap);
  });

  it("a change of a chapter's steps answers the revision it made, never one read afterwards", async () => {
    const { deps, a } = await setup();
    const t = await smallTour(deps, a.token, [1, 2]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const ids = d.chapters[0].steps.map((x: Json) => x.id);
    const real = deps.db.batch.bind(deps.db);
    deps.db.batch = async (stmts: Stmt[]) => {
      await real(stmts);
      // Another change lands right after this one.
      await deps.db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [t.tour_id]);
    };
    const r = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: [ids[1], ids[0]] });
    deps.db.batch = real;
    expect([r.status, r.json.revision]).toEqual([200, d.revision + 1]);
    const now = (await readDraft(deps, a, t.tour_id)).json.revision;
    expect(now).toBe(d.revision + 2);
    const same = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: now, steps: [ids[1], ids[0]] });
    expect([same.status, same.json.revision]).toEqual([200, now]);
  });

  it("a change to a tour deleted between its read and its batch answers 404 and changes nothing", async () => {
    const { deps, a } = await setup();
    for (const which of ["step", "settings", "steps"] as const) {
      const t = await smallTour(deps, a.token, [1, 2], `Gone ${which}`);
      const d = (await readDraft(deps, a, t.tour_id)).json;
      const ids = d.chapters[0].steps.map((x: Json) => x.id);
      const real = deps.db.batch.bind(deps.db);
      deps.db.batch = async (stmts: Stmt[]) => {
        deps.db.batch = real;
        for (const sql of ["DELETE FROM step WHERE tour_id = ?", "DELETE FROM chapter WHERE tour_id = ?", "DELETE FROM tour WHERE id = ?"]) await real([{ sql, params: [t.tour_id] }]);
        await real(stmts);
      };
      const r =
        which === "step"
          ? await editStep(deps, a, t.tour_id, ids[0], { revision: d.revision, zoom: true })
          : which === "settings"
            ? await editSettings(deps, a, t.tour_id, { revision: d.revision, theme: { accent: "#000000" } })
            : await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: [ids[1]] });
      deps.db.batch = real;
      expect([r.status, r.json], which).toEqual([404, { error: "not_found", detail: "no such tour" }]);
      expect(await deps.db.all("SELECT id FROM step WHERE tour_id = ?", [t.tour_id]), which).toEqual([]);
    }
  });

  it("a removal of steps that lands while a replace of the chapter is being created makes that create refuse, so no replace can commit a picture going away", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2, 3]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const ids = d.chapters[0].steps.map((x: Json) => x.id) as string[];
    const going = (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM step WHERE id = ?", [ids[0]]))!.k;
    // The replace sends picture 1 again, which the chapter has: it would reuse the file that goes.
    const m = smallManifest([1, 9], "Replace");
    const sha256 = await Promise.all([1, 9].map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
    const real = deps.db.all.bind(deps.db);
    let fired = false;
    deps.db.all = (async (sql: string, params?: unknown[]) => {
      const rows = await real(sql, params as never);
      if (!fired && sql.includes("s.sha256 IS NOT NULL AND s.sha256 <> ''")) {
        fired = true;
        // The editor removes step 1 between the read of the chapter's pictures and the create's insert.
        const removed = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: ids.slice(1) });
        expect(removed.status, removed.text).toBe(200);
      }
      return rows;
    }) as typeof deps.db.all;
    const created = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    deps.db.all = real;
    expect(fired).toBe(true);
    expect([created.status, created.json]).toEqual([409, { error: "chapter_changed", detail: "the chapter changed while this upload was in progress; start again" }]);
    expect(await deps.db.all("SELECT id FROM upload")).toEqual([]);
    expect(await ctx.draftKeys()).not.toContain(going);
    // Started again, it reuses nothing that is gone and commits.
    const again = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    expect([again.status, again.json.have]).toEqual([201, []]);
  });

  it("a replace whose reused picture was queued for removal can never commit, even when nothing else stops it", async () => {
    const ctx = await setup();
    const { deps, a } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const m = smallManifest([1, 9], "Replace");
    const sha256 = await Promise.all([1, 9].map((p, i) => sha256Hex(stepImage(m.steps[i], p))));
    const created = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: m, target: { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id }, sha256 }), headers: JSON_HEADERS });
    expect(created.json.have).toEqual([1]);
    expect((await putStep(deps, a.token, created.json.upload_id, 2, stepImage(m.steps[1], 9))).status).toBe(204);
    // Seeded as an interleaving no request makes on its own: the reused picture is waiting for removal.
    const reused = (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM upload_step WHERE upload_id = ? AND reused = 1", [created.json.upload_id]))!.k;
    await deps.db.run("INSERT INTO replaced_object (tour_id, image_key, draft_version, created_at) VALUES (?, ?, 999, ?)", [t.tour_id, reused, T0]);
    const before = await everything(ctx);
    const sent = (await deps.db.first<{ k: string }>("SELECT image_key AS k FROM upload_step WHERE upload_id = ? AND reused = 0", [created.json.upload_id]))!.k;
    const done = await commit(deps, a.token, created.json.upload_id);
    expect([done.status, done.json]).toEqual([409, { error: "chapter_changed", detail: "the chapter changed while this upload was in progress; start again" }]);
    // The chapter is as it was; the replace, which can never commit, is removed with the picture it sent (never the reused one).
    const after = await everything(ctx);
    for (const table of ["tour", "chapter", "step", "replaced_object", "snapshot", "snapshot_object", "public_object", "publish_job"]) expect(after[table], table).toEqual(before[table]);
    expect([after.upload, after.upload_step]).toEqual([[], []]);
    expect(after.drafts).toEqual((before.drafts as string[]).filter((k) => k !== sent));
    expect(after.drafts).toContain(reused);
    expect((await commit(deps, a.token, created.json.upload_id)).status).toBe(404);
  });

  it("counts a workspace's changes in an hour, far above an editor saving every second, and refuses past it with retry-after; reads are not counted", async () => {
    const { deps, a, b } = await setup();
    expect(LIMITS_DRAFT.change.windowMs).toBe(3_600_000);
    expect(LIMITS_DRAFT.change.most).toBeGreaterThanOrEqual(3600);
    const t = await smallTour(deps, a.token, [1, 2]);
    const theirs = await smallTour(deps, b.token, [3]);
    const d = (await readDraft(deps, a, t.tour_id)).json;
    const ids = d.chapters[0].steps.map((x: Json) => x.id);
    const window = T0 - (T0 % LIMITS_DRAFT.change.windowMs);
    await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [LIMITS_DRAFT.change.bucket, await workspaceKey(a.workspaceId), window, LIMITS_DRAFT.change.most]);
    for (const r of [
      await editStep(deps, a, t.tour_id, ids[0], { revision: d.revision, zoom: true }),
      await editSettings(deps, a, t.tour_id, { revision: d.revision, theme: { accent: "#000000" } }),
      await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: d.revision, steps: [ids[1], ids[0]] }),
    ]) {
      expect([r.status, r.json.error]).toEqual([429, "too_many_changes"]);
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect((await readDraft(deps, a, t.tour_id)).json.revision).toBe(d.revision);
    // The other workspace's count is its own.
    const td = (await readDraft(deps, b, theirs.tour_id)).json;
    expect((await editSettings(deps, b, theirs.tour_id, { revision: td.revision, theme: { accent: "#000000" } })).status).toBe(200);
  });
});

/** The standings the paid-plan rule tells apart (the SQL as test/workspace-brand.test.ts sets them). */
const STANDINGS: Record<string, { sql: string; params?: number[]; read: boolean; write: "ok" | "editor_not_in_plan" | "subscription_ended" }> = {
  trial: { sql: "UPDATE workspace SET billing_trial = 1 WHERE id = ?", read: false, write: "editor_not_in_plan" },
  trial_over: { sql: "UPDATE workspace SET billing_trial = 1, created_at = ? WHERE id = ?", params: [T0 - 200 * DAY], read: false, write: "editor_not_in_plan" },
  lapsed: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 - DAY, T0 - DAY], read: false, write: "editor_not_in_plan" },
  monthly: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 + 30 * DAY], read: true, write: "ok" },
  yearly: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'yearly' WHERE id = ?", params: [T0 + 300 * DAY], read: true, write: "ok" },
  past_due: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'past_due', subscription_period_end = ?, subscription_plan = 'monthly' WHERE id = ?", params: [T0 + 2 * DAY], read: true, write: "ok" },
  personal: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", params: [T0 + 30 * DAY], read: true, write: "ok" },
  exempt: { sql: "UPDATE workspace SET billing_trial = 0 WHERE id = ?", read: true, write: "ok" },
  allowance: { sql: "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = 1000000000 WHERE id = ?", read: true, write: "ok" },
  // A live status whose period ended long ago, which the payment service could not confirm a moment ago: read-only.
  stale: { sql: "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly', billing_checked_at = ?, billing_check_ok = 0 WHERE id = ?", params: [T0 - 10 * DAY, T0 - 1000], read: true, write: "subscription_ended" },
};

describe("draft: paid plans only", SLOW, () => {
  it("on a site with billing, a trial and a workspace without a paid plan get editor_not_in_plan from every route, a read-only one subscription_ended from the changes, and nothing changes", async () => {
    const ctx = await setup({ billing: true });
    const { deps, a, stripe } = ctx;
    const t = await smallTour(deps, a.token, [1, 2]);
    const reset = "UPDATE workspace SET billing_trial = 1, created_at = ?, storage_allowance_bytes = NULL, stripe_customer_id = NULL, stripe_subscription_id = NULL, subscription_status = NULL, subscription_period_end = NULL, subscription_ended_at = NULL, subscription_plan = NULL, subscription_plan_personal = NULL, billing_checked_at = NULL, billing_check_ok = NULL WHERE id = ?";
    for (const [name, s] of Object.entries(STANDINGS)) {
      await deps.db.run(reset, [T0, a.workspaceId]);
      await deps.db.run(s.sql, [...(s.params ?? []), a.workspaceId]);
      const snap = await everything(ctx);
      const rev = (await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ?", [t.tour_id]))!.v;
      const steps = await deps.db.all<{ id: string }>("SELECT id FROM step WHERE tour_id = ? ORDER BY position", [t.tour_id]);
      const read = await readDraft(deps, a, t.tour_id);
      expect(read.status, name).toBe(s.read ? 200 : 402);
      if (!s.read) expect(read.json.error, name).toBe("editor_not_in_plan");
      if (s.write === "ok") {
        // Each change passes the plan check and is made, each at the revision the one before it answered.
        const one = await editStep(deps, a, t.tour_id, steps[0].id, { revision: rev, card: { title: name, anchor: "none" } });
        expect([one.status, one.json.revision], name).toEqual([200, rev + 1]);
        const two = await editSettings(deps, a, t.tour_id, { revision: one.json.revision, theme: { accent: "#000000" }, end: { text: name } });
        expect([two.status, two.json.revision], name).toEqual([200, rev + 2]);
        const three = await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: two.json.revision, steps: [steps[1].id, steps[0].id] });
        expect([three.status, three.json.revision], name).toEqual([200, rev + 3]);
        continue;
      }
      const writes = [
        await editStep(deps, a, t.tour_id, steps[0].id, { revision: rev, card: { title: name, anchor: "none" } }),
        await editSettings(deps, a, t.tour_id, { revision: rev, theme: { accent: "#000000" } }),
        await setSteps(deps, a, t.tour_id, t.chapter_id, { revision: rev, steps: [steps[1].id, steps[0].id] }),
      ];
      for (const w of writes) expect([w.status, w.json.error], name).toEqual([402, s.write]);
      // The plan is asked about the caller's own tour only: a tour that is not one answers as it always does.
      expect((await readDraft(deps, a, "tour_" + "0".repeat(24))).json, name).toEqual({ error: "not_found", detail: "no such tour" });
      expect((await editSettings(deps, a, "tour_" + "0".repeat(24), { revision: rev, theme: { accent: "#000000" } })).status, name).toBe(404);
      expect(await everything(ctx), name).toEqual(snap);
    }
    // The payment service was never asked: every standing above is decided from the workspace's row.
    expect(stripe!.calls).toEqual([]);
    // A live status whose period ended long ago and is due to be read back: a read still never asks it.
    await deps.db.run(reset, [T0, a.workspaceId]);
    await deps.db.run(STANDINGS.stale.sql, [T0 - 10 * DAY, null, a.workspaceId]);
    expect((await readDraft(deps, a, t.tour_id)).status).toBe(200);
    expect(stripe!.calls).toEqual([]);
  });

  it("a site without billing has the editor for every workspace", async () => {
    const { deps, a } = await setup();
    await deps.db.run("UPDATE workspace SET billing_trial = 1 WHERE id = ?", [a.workspaceId]);
    const t = await smallTour(deps, a.token, [1]);
    expect((await readDraft(deps, a, t.tour_id)).status).toBe(200);
  });
});
