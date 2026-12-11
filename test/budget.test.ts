// Every route, driven to its worst case within the caps, stays at or under the call budget
// (src/budget.ts): 200 steps per upload, 400 steps per tour, 20 notes per step, and the
// grace-period and workspace sweeps with plenty to clean. Every request the shared suite
// sends is held to the budget by test/bundle.ts as well; these tests make sure the worst
// cases are reached and record the highest count per route.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDirectDeps, seedAccount, seedWorkspace } from "#harness";
import { metered, SUBREQUEST_BUDGET, withBudget } from "../src/budget.ts";
import { EXPORT_PATH, EXPORT_WORKER_FILES } from "../src/export.ts";
import { LIMITS } from "../src/manifest.ts";
import { MAX_LOOSE_CLAIMS, PART_BYTES } from "../src/media.ts";
import { MailOff, NO_MAIL } from "../src/mail.ts";
import { DEFER_FAILED, deferOf, mailOf, type Deps } from "../src/ports.ts";
import { COPY_BATCH, MAX_SNAPSHOT_BYTES, STALE_PUBLISH_MS } from "../src/publish.ts";
import { UPLOAD_MAX_AGE_MS } from "../src/uploads.ts";
import { CREATE_SWEEP_PUTS, FORGET_LIMIT, LATE_LANDING_MS, MAX_OPEN_PUTS } from "../src/direct-record.ts";
import { claimedStepKey } from "../src/object-keys.ts";
import { FakeMailer } from "./fake-mail.ts";
import { eventOf, notify, sessionOf, CS, SECRET, withBilling, checkoutBody } from "./fake-stripe.ts";
import { pricesOf } from "../src/billing-prices.ts";
import { clone, commit, createUpload, fixtures, logoPng, mp4, ORIGIN, png, putLogo, putStep, routeOf, send, sendAll, sha256Hex, stepImage, uploadTour, type Call, type Json } from "./bundle.ts";

const v3 = fixtures.v3 as Json;
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

/** The calls of the worst media create (pinned below). */
const MEDIA_WORST_CREATE = 32;
/** The calls of the worst request of each part sent straight to storage (src/media-direct.ts, pinned below). */
const DIRECT_WORST = { capability: 3, address: 14, landed: 22, landedTaken: 20, deleteItem: 26, classicDelete: 10 } as const;
/** The calls of the worst request of each step picture sent straight to storage (src/steps-direct.ts, pinned below), of the worst abort with addresses, and of a create that sweeps five stale uploads holding addresses. */
const STEPS_WORST = { address: 17, landed: 20, landedTaken: 12, landedRefused: 15, abort: 26, expiryCreate: 23 } as const;
const highest = new Map<string, number>();
function noted(r: Call, route: string): Call {
  expect(r.calls, route).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  highest.set(route, Math.max(highest.get(route) ?? 0, r.calls));
  return r;
}
const at = (method: string, path: string) => `${method} ${routeOf(path)}`;
async function call(deps: Deps, method: string, path: string, opts: Parameters<typeof send>[3] = {}): Promise<Call> {
  return noted(await send(deps, method, path, opts), at(method, path));
}

afterEach(() => vi.restoreAllMocks());

/**
 * A manifest of `n` small steps with a spotlight, as many of them carrying
 * LIMITS.notesPerStep notes as the manifest byte cap allows (200 steps of 20 notes each
 * do not fit in one manifest, so the caps cannot all be reached at once).
 */
function heavyManifest(n: number, title = "Heavy", maxBytes: number = LIMITS.manifestBytes): Json {
  const m = clone(v3);
  m.title = title;
  const base = m.steps[0];
  const note = { kind: "text", x: 1, y: 1, text: "n", size: 3, color: "#ffffff" };
  m.steps = Array.from({ length: n }, (_, i) => ({ ...clone(base), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120, card: null, notes: [] }));
  const size = () => new TextEncoder().encode(JSON.stringify(m)).byteLength;
  for (const st of m.steps) {
    st.notes = Array.from({ length: LIMITS.notesPerStep }, () => ({ ...note }));
    if (size() > maxBytes) {
      st.notes = [];
      break;
    }
  }
  return m;
}

async function clocked(config?: Parameters<typeof makeDeps>[0]) {
  const ctx = await makeDeps({ retiredGraceMs: 10 * 60_000, ...config });
  const a = await seedWorkspace(ctx.deps, "Workspace A");
  let now = T0;
  ctx.deps.now = () => now;
  return { ...ctx, a, advance: (ms: number) => (now += ms), now: () => now };
}

const publishPath = (tourId: string) => `/api/v1/tours/${tourId}/publish`;
const resumeOpts = (token: string, id: string) => ({ token, body: JSON.stringify({ publish_id: id }), headers: { "content-type": "application/json" } });

/** Runs a publish to the end, noting every call. */
async function publishAll(deps: Deps, token: string, tourId: string): Promise<Call[]> {
  let r = await call(deps, "POST", publishPath(tourId), { token });
  const calls = [r];
  while (r.status === 202) {
    r = await call(deps, "POST", publishPath(tourId), resumeOpts(token, r.json.publish_id));
    calls.push(r);
  }
  return calls;
}

/** Manifest bytes per half of the 400-step tour, so its snapshot stays just under MAX_SNAPSHOT_BYTES. */
const TOUR_PART_BYTES = 235_000;

/** A 400-step tour of heavy steps, the largest that can be published: two uploads of 200. */
async function tour400(deps: Deps, token: string, fill = 0): Promise<string> {
  const first = await uploadTour(deps, token, heavyManifest(200, "Part 1", TOUR_PART_BYTES), { kind: "new" }, fill);
  await uploadTour(deps, token, heavyManifest(200, "Part 2", TOUR_PART_BYTES), { kind: "chapter", tour_id: first.tour_id }, fill + 1);
  return first.tour_id;
}

/**
 * Plenty for the sweeps: `perTour` retired keys past their grace on this tour and on
 * `others` other tours of the workspace, and a stale pending publish of 400 images on one
 * more. Rows only: deleting a key that was never written is not an error.
 */
async function seedLeftovers(deps: Deps, workspaceId: string, tourId: string, others: number, perTour: number, now: number): Promise<string[]> {
  const tours = [tourId];
  for (let i = 0; i < others + 1; i++) {
    const id = "tour_" + (i + 1).toString(16).padStart(24, "e");
    await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'Other', ?, 'draft', 1, 1)", [id, workspaceId, "zz" + String(i).padStart(8, "2")]);
    tours.push(id);
  }
  const keys = (tour: number, n: number) => JSON.stringify(Array.from({ length: n }, (_, k) => `p/${tour.toString(16).padStart(8, "0")}${k.toString(16).padStart(24, "0")}.png`));
  for (let i = 0; i < others + 1; i++) {
    await deps.db.run(
      "INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, delete_after) SELECT value, ?, 'pub_old', 'retired', ?, ? FROM json_each(?)",
      [tours[i], now - HOUR, now - HOUR + i, keys(i + 1, perTour)],
    );
  }
  const stale = tours[others + 1];
  await deps.db.run(
    "INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, source_key, seq) SELECT value, ?, 'pub_dead', 'pending', ?, 'u/x/step-001.png', key FROM json_each(?)",
    [stale, now - STALE_PUBLISH_MS - HOUR, keys(99, 400)],
  );
  return tours;
}

describe("the call budget, route by route", () => {
  it("setup: check, claim and the connected check", async () => {
    const { deps } = await makeDeps({ setupCode: "correct-horse-battery-staple" });
    const headers = { "content-type": "application/json", origin: ORIGIN };
    const body = (o: unknown) => ({ body: JSON.stringify(o), headers });
    expect((await call(deps, "POST", "/setup/check", body({ code: "correct-horse-battery-staple" }))).status).toBe(204);
    expect((await call(deps, "POST", "/setup/check", body({ code: "wrong-wrong-wrong-wrong" }))).status).toBe(403);
    const claimed = await call(deps, "POST", "/setup/claim", body({ code: "correct-horse-battery-staple", workspace: "Acme", email: "owner@example.com" }));
    expect(claimed.status).toBe(201);
    expect((await call(deps, "POST", "/setup/claim", body({ code: "correct-horse-battery-staple", workspace: "Acme", email: "o2@example.com" }))).status).toBe(404);
    expect((await call(deps, "GET", "/api/v1/setup/connected", { token: claimed.json.token })).status).toBe(200);
    expect((await call(deps, "GET", "/healthz")).status).toBe(200);
    const me = await call(deps, "GET", "/api/v1/me", { token: claimed.json.token });
    expect(me.status).toBe(200);
    // The claim's token is its owner's, and /me says so with the calls it always made: the
    // token's lookup, its use, and the one read of the workspace that also reads the account.
    const owner = await deps.db.first<{ id: string; workspace_id: string }>("SELECT id, workspace_id FROM user WHERE email = ?", ["owner@example.com"]);
    expect([me.json.workspace_id, me.json.account_id]).toEqual([owner!.workspace_id, owner!.id]);
    expect(me.calls).toBe(3);
  });

  it("uploads: create with five stale 200-step uploads to sweep, every step, the logo, commit, abort", async () => {
    const { deps, a, advance } = await clocked({ maxOpenUploads: 5 });
    const big = heavyManifest(200);
    // Five full-size uploads, every step sent, then left for more than a day.
    for (let i = 0; i < 5; i++) await sendAll(deps, a.token, big, { kind: "new" }, i);
    advance(UPLOAD_MAX_AGE_MS + HOUR);
    // Plenty for the publish housekeeping that rides on this request too.
    const anchor = "tour_" + "d".repeat(24);
    await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'Anchor', 'anchor2222', 'draft', 1, 1)", [anchor, a.workspaceId]);
    await seedLeftovers(deps, a.workspaceId, anchor, 5, 1500, deps.now());
    const created = await call(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: big, target: { kind: "new" } }), headers: { "content-type": "application/json" } });
    expect(created.status).toBe(201);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM upload"))!.n).toBe(1);
    const id = created.json.upload_id as string;
    for (let n = 1; n <= 200; n++) noted(await putStep(deps, a.token, id, n, stepImage(big.steps[n - 1])), "PUT /api/v1/uploads/:id/steps/:n");
    noted(await putStep(deps, a.token, id, 1, stepImage(big.steps[0])), "PUT /api/v1/uploads/:id/steps/:n"); // a second send: 409
    noted(await putLogo(deps, a.token, id, logoPng()), "PUT /api/v1/uploads/:id/logo");
    const done = noted(await commit(deps, a.token, id), "POST /api/v1/uploads/:id/commit");
    expect(done.status).toBe(201);
    expect(noted(await commit(deps, a.token, id), "POST /api/v1/uploads/:id/commit").status).toBe(201); // repeated

    // A commit whose new tour collides on its slug every time but the last.
    const id2 = await sendAll(deps, a.token, big, { kind: "new" }, 7);
    const realBatch = deps.db.batch.bind(deps.db);
    let fails = 0;
    deps.db.batch = async (stmts) => {
      if (stmts.some((s) => s.sql.startsWith("INSERT INTO tour ")) && fails++ < 4) throw new Error("UNIQUE constraint failed: tour.slug");
      return realBatch(stmts);
    };
    expect(noted(await commit(deps, a.token, id2), "POST /api/v1/uploads/:id/commit").status).toBe(201);
    deps.db.batch = realBatch;
    expect(fails).toBe(5);

    // A step whose upload is aborted while its image is being written.
    const id3 = (await createUpload(deps, a.token, big)).json.upload_id as string;
    const realPut = deps.drafts.put.bind(deps.drafts);
    deps.drafts.put = async (k, b, m) => {
      await deps.db.run("UPDATE upload SET closing_at = 1 WHERE id = ?", [id3]);
      return realPut(k, b, m);
    };
    noted(await putStep(deps, a.token, id3, 1, stepImage(big.steps[0])), "PUT /api/v1/uploads/:id/steps/:n");
    deps.drafts.put = realPut;

    // Abort of a full upload.
    const id4 = await sendAll(deps, a.token, big, { kind: "new" }, 9);
    expect((await call(deps, "DELETE", `/api/v1/uploads/${id4}`, { token: a.token })).status).toBe(204);

    // The tour list with many tours, and a draft image.
    for (let i = 0; i < 40; i++) {
      await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'T', ?, 'draft', 1, 1)", ["tour_" + i.toString(16).padStart(24, "c"), a.workspaceId, "yy" + String(i).padStart(8, "0")]);
    }
    expect((await call(deps, "GET", "/api/v1/tours", { token: a.token })).status).toBe(200);
    const step = (await deps.db.first<{ id: string; tour_id: string }>("SELECT id, tour_id FROM step LIMIT 1"))!;
    expect((await call(deps, "GET", `/api/v1/tours/${step.tour_id}/steps/${step.id}/image`, { token: a.token })).status).toBe(200);
  }, 600_000);

  it("replace: create with five stale 200-step uploads to sweep and 200 pictures to match, the changed steps, commit with 200 pictures to remove, all within the budget", async () => {
    const ctx = await clocked({ maxOpenUploads: 5 });
    const { deps, a, advance } = ctx;
    const big = heavyManifest(200);
    const STEP ="PUT /api/v1/uploads/:id/steps/:n";
    const COMMIT = "POST /api/v1/uploads/:id/commit";
    const jsonBody = (o: unknown) => ({ token: a.token, body: JSON.stringify(o), headers: { "content-type": "application/json" } });
    // A 200-step tour whose pictures all differ, so each has its own hash.
    const first = (await createUpload(deps, a.token, big)).json.upload_id as string;
    for (let n = 1; n <= 200; n++) expect((await putStep(deps, a.token, first, n, stepImage(big.steps[n - 1], n))).status).toBe(204);
    expect((await putLogo(deps, a.token, first, logoPng())).status).toBe(204);
    const t = (await commit(deps, a.token, first)).json as { tour_id: string; chapter_id: string };
    const target = { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id };
    const hashes = await Promise.all(big.steps.map((s: Json, i: number) => sha256Hex(stepImage(s, i + 1))));
    // Five full-size uploads left for more than a day, and plenty for the publish housekeeping.
    for (let i = 0; i < 5; i++) await sendAll(deps, a.token, big, { kind: "new" }, 210 + i);
    advance(UPLOAD_MAX_AGE_MS + HOUR);
    await seedLeftovers(deps, a.workspaceId, t.tour_id, 5, 1500, deps.now());

    // Create: the sweep, the housekeeping, and all 200 pictures matched and recorded.
    const same = await call(deps, "POST", "/api/v1/uploads", jsonBody({ manifest: big, target, sha256: hashes }));
    expect(same.status).toBe(201);
    expect(same.json.have).toHaveLength(200);
    // 2 authentication, the chapter, 17 for the sweep (one statement closes every stale
    // upload, one lists five, three remove each), 4 housekeeping, the pictures, the batch, one look.
    expect(same.calls).toBe(27);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM upload"))!.n).toBe(1);
    noted(await putStep(deps, a.token, same.json.upload_id, 7, stepImage(big.steps[6], 7)), STEP); // 409: the chapter has it
    // An abort of it deletes none of the 200 pictures it points at.
    expect((await call(deps, "DELETE", `/api/v1/uploads/${same.json.upload_id}`, { token: a.token })).status).toBe(204);
    expect(await ctx.draftKeys()).toHaveLength(201);
    // The same again, committed: no picture to send, and only the previous logo to remove
    // (the chapter is the tour's first, so the settings and the logo come with it).
    const kept = await call(deps, "POST", "/api/v1/uploads", jsonBody({ manifest: big, target, sha256: hashes }));
    expect(kept.json.settings).toBe(true);
    expect(noted(await putLogo(deps, a.token, kept.json.upload_id, logoPng()), "PUT /api/v1/uploads/:id/logo").status).toBe(204);
    expect(noted(await commit(deps, a.token, kept.json.upload_id), COMMIT).status).toBe(201);
    expect(noted(await commit(deps, a.token, kept.json.upload_id), COMMIT).status).toBe(201); // repeated
    expect(await ctx.draftKeys()).toHaveLength(201);

    // 200 changed steps: every one sent, and the commit has 200 pictures to remove,
    // with as many again left over from elsewhere in the workspace.
    const leftovers = JSON.stringify(Array.from({ length: 300 }, (_, i) => `u/up_${"0".repeat(24)}/left-${String(i).padStart(3, "0")}.png`));
    await deps.db.run("INSERT INTO replaced_object (tour_id, image_key, draft_version, created_at) SELECT ?, value, 1, 1 FROM json_each(?)", ["tour_" + "e".repeat(23) + "1", leftovers]);
    const changed = await call(deps, "POST", "/api/v1/uploads", jsonBody({ manifest: big, target, sha256: hashes.map((h: string) => h.replace(/^./, (c) => (c === "0" ? "1" : "0"))) }));
    expect(changed.json.have).toEqual([]);
    for (let n = 1; n <= 200; n++) noted(await putStep(deps, a.token, changed.json.upload_id, n, stepImage(big.steps[n - 1], 255 - (n % 50))), STEP);
    expect(noted(await commit(deps, a.token, changed.json.upload_id), COMMIT).status).toBe(409); // the logo is still to come
    expect(noted(await putLogo(deps, a.token, changed.json.upload_id, logoPng()), "PUT /api/v1/uploads/:id/logo").status).toBe(204);
    const done = noted(await commit(deps, a.token, changed.json.upload_id), COMMIT);
    expect(done.status).toBe(201);
    expect(done.json.steps).toBe(200);
    // 2 authentication, the upload, its stored steps, the batch, the answer, 3 to remove a page,
    // and after the answer the low storage mail's one read (0.1.66; no allowance, so nothing more).
    expect(done.calls).toBe(10);
    expect(await ctx.draftKeys()).toHaveLength(201);
    // The 200 pictures and the previous logo went first; the rest of the page came from the leftovers.
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM replaced_object"))!.n).toBe(251);

    // A second replace of the same chapter that commits too late: refused, within the budget.
    const late = await call(deps, "POST", "/api/v1/uploads", jsonBody({ manifest: big, target }));
    const winner = await call(deps, "POST", "/api/v1/uploads", jsonBody({ manifest: heavyManifest(1, "One"), target }));
    noted(await putStep(deps, a.token, winner.json.upload_id, 1, stepImage(big.steps[0], 3)), STEP);
    for (const up of [winner, late]) expect((await putLogo(deps, a.token, up.json.upload_id, logoPng())).status).toBe(204);
    expect(noted(await commit(deps, a.token, winner.json.upload_id), COMMIT).status).toBe(201);
    for (let n = 1; n <= 200; n++) await putStep(deps, a.token, late.json.upload_id, n, stepImage(big.steps[n - 1], 9));
    const refused = noted(await commit(deps, a.token, late.json.upload_id), COMMIT);
    expect([refused.status, refused.json.error]).toEqual([409, "chapter_changed"]);
    // The tour list removes a page of what is left.
    expect((await call(deps, "GET", "/api/v1/tours", { token: a.token })).status).toBe(200);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM replaced_object"))!.n).toBe(0);
  }, 600_000);

  /**
   * The worst refused create. `direct`: on a store that can remove direct objects, with more upload addresses
   * due for the clean-up than a create takes (src/direct-record.ts): that create's sweep takes
   * CREATE_SWEEP_PUTS of them, at 2 + CREATE_SWEEP_PUTS calls more.
   */
  async function worstRefusedCreate(direct: boolean, billing: "none" | "fresh" | "stale" = "none"): Promise<{ calls: number; removed: string[] }> {
    const ctx = await clocked({ maxOpenUploads: 6 });
    const { deps, a, advance } = ctx;
    const big = heavyManifest(200);
    const jsonBody = (o: unknown) => ({ token: a.token, body: JSON.stringify(o), headers: { "content-type": "application/json" } });
    const first = (await createUpload(deps, a.token, big)).json.upload_id as string;
    for (let n = 1; n <= 200; n++) expect((await putStep(deps, a.token, first, n, stepImage(big.steps[n - 1], n))).status).toBe(204);
    expect((await putLogo(deps, a.token, first, logoPng())).status).toBe(204);
    const t = (await commit(deps, a.token, first)).json as { tour_id: string; chapter_id: string };
    const hashes = await Promise.all(big.steps.map((s: Json, i: number) => sha256Hex(stepImage(s, i + 1))));
    advance(UPLOAD_MAX_AGE_MS + HOUR);
    await seedLeftovers(deps, a.workspaceId, t.tour_id, 5, 1500, deps.now());
    // The workspace is exactly full, with an open upload holding the last of its room, and
    // five full-size uploads beside it that were left for more than a day.
    const holder = (await createUpload(deps, a.token, heavyManifest(1, "Holder"))).json.upload_id as string;
    for (let i = 0; i < 5; i++) await sendAll(deps, a.token, big, { kind: "new" }, 210 + i);
    await deps.db.run("UPDATE upload SET created_at = ? WHERE id <> ?", [deps.now() - UPLOAD_MAX_AGE_MS - HOUR, holder]);
    const used = (await deps.db.first<{ n: number }>("SELECT (SELECT coalesce(sum(bytes), 0) FROM step) + (SELECT coalesce(sum(logo_bytes), 0) FROM tour) + (SELECT reserved_bytes FROM upload WHERE id = ?) AS n", [holder]))!.n;
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [used, a.workspaceId]);

    // The replace grows the chapter by one step. It is refused; the holder is aborted at
    // that moment, so the look finds room and the create is tried again; the allowance
    // drops before that, so it is refused again and the second look gives the answer.
    const grown = clone(big);
    grown.steps[199] = { ...grown.steps[199], bytes: 500 };
    const realBatch = deps.db.batch.bind(deps.db);
    let creates = 0;
    deps.db.batch = async (stmts) => {
      const create = stmts.some((s) => s.sql.startsWith("INSERT INTO upload (id"));
      if (create && ++creates === 2) await deps.db.run("UPDATE workspace SET storage_allowance_bytes = 100 WHERE id = ?", [a.workspaceId]);
      await realBatch(stmts);
      if (create && creates === 1) await deps.db.run("UPDATE upload SET closing_at = 1 WHERE id = ?", [holder]);
    };
    const target = { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id };
    const removed: string[] = [];
    if (direct) {
      deps.direct = { presignPut: async () => { throw new Error("not used"); }, inspect: async () => null, remove: async (key) => void removed.push(key) };
      const due = deps.now() - LATE_LANDING_MS - 3 * 60_000;
      for (let i = 1; i <= CREATE_SWEEP_PUTS + 3; i++) {
        const owner = "up_" + i.toString(16).padStart(24, "f");
        const claim = i.toString(16).padStart(24, "0");
        await deps.db.run(
          "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, 1, ?, ?, 10, ?, 'image/png', ?, ?)",
          ["put_" + claim, a.workspaceId, owner, claim, claimedStepKey(owner, 1, claim, "png"), "a".repeat(64), due - 180_000, due],
        );
      }
    }
    if (billing !== "none") {
      // A live subscription: confirmed lately ("fresh", the one read billing adds), or not confirmed for
      // too long ("stale"), so the create asks Stripe and writes the answer first (two calls more).
      const stripe = withBilling(deps);
      const periodEnd = billing === "fresh" ? deps.now() + 20 * 24 * HOUR : deps.now() - 4 * 24 * HOUR;
      await deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_W', stripe_subscription_id = 'sub_W', subscription_status = 'active', subscription_period_end = ?, billing_trial = 0 WHERE id = ?", [periodEnd, a.workspaceId]);
      stripe.subscription("sub_W", "cus_W", "active", { periodEnd: Math.floor(deps.now() / 1000) + 86_400 });
    }
    const refused = await call(deps, "POST", "/api/v1/uploads", jsonBody({ manifest: grown, target, sha256: hashes, logo_bytes: 1000 }));
    deps.db.batch = realBatch;
    expect(creates).toBe(2);
    expect([refused.status, refused.json.error, refused.json.needed_bytes], refused.text).toEqual([413, "storage_full", 380]);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM upload WHERE closing_at IS NULL"))!.n).toBe(0);
    return { calls: refused.calls, removed };
  }

  it("the worst refused create on a site whose files are on disk (no store to remove direct objects): a replace with hashes, five stale uploads to sweep, a second try, and still no room", async () => {
    // 2 authentication, the chapter, 17 for the sweep, 4 housekeeping, the pictures, and
    // twice: the batch, one look, the cap and the chapter, usage.
    expect((await worstRefusedCreate(false)).calls).toBe(33);
  }, 600_000);

  it("the true worst refused create, on a store that can remove direct objects (every Worker, Node on R2), with more of them due than a create cleans up", async () => {
    // The same 33, and the clean-up of the workspace's unused upload addresses: its read, its claim,
    // a removal for each of CREATE_SWEEP_PUTS of them (one), and its batch: 37, three under the budget.
    const r = await worstRefusedCreate(true);
    expect(r.calls).toBe(33 + 3 + CREATE_SWEEP_PUTS);
    expect(r.calls).toBe(37);
    expect(r.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 3);
    expect(r.removed).toHaveLength(CREATE_SWEEP_PUTS);
  }, 600_000);

  it("the true worst gated create: billing on, a store that can remove direct objects, upload addresses due; confirmed lately it sweeps them, not confirmed for too long it asks Stripe and leaves them", async () => {
    // Billing's one read more, and the clean-up: 38, two under the budget.
    const fresh = await worstRefusedCreate(true, "fresh");
    expect([fresh.calls, fresh.removed.length]).toEqual([38, CREATE_SWEEP_PUTS]);
    // Billing's read and its heal (four calls: Stripe and what it writes and reads back), and no
    // clean-up on this request: 38, two under the budget (it was 42 with the clean-up).
    const stale = await worstRefusedCreate(true, "stale");
    expect([stale.calls, stale.removed.length]).toEqual([38, 0]);
    expect(Math.max(fresh.calls, stale.calls)).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
  }, 900_000);

  it("the worst media create on a store that can remove direct objects: every sweep full, and more upload addresses due than a create cleans up", async () => {
    const ctx = await clocked();
    const { deps, a } = ctx;
    const removed: string[] = [];
    deps.directObjects = { inspect: async () => null, remove: async (key) => void removed.push(key) };
    const old = deps.now() - 2 * 86_400_000;
    const stmts: { sql: string; params: (string | number | null)[] }[] = [];
    // Five items left closing and two online items with a loose claim each, all old: the media sweep's most.
    for (let i = 1; i <= 7; i++) {
      const id = "med_" + i.toString(16).padStart(24, "a");
      const closing = i <= 5;
      stmts.push({ sql: `INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, state, created_at${closing ? "" : ", online_at"}) VALUES (?, ?, ?, 'image', 'image/png', 10, 1, 1, 1, ?, ?${closing ? "" : ", ?"})`, params: [id, a.workspaceId, String(i).repeat(20).slice(0, 20).replace(/[0-9]/g, (d) => "abcdefghij"[Number(d)]), closing ? "closing" : "online", old, ...(closing ? [] : [old])] });
      stmts.push({ sql: "INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, 10, ?, ?, ?)", params: [id, "1".repeat(24), old, old, closing ? 0 : 1] });
      if (!closing) stmts.push({ sql: "INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, 10, ?, ?, 0)", params: [id, "2".repeat(24), old, old] });
    }
    // Upload addresses past their late window, more than one create takes.
    const due = deps.now() - LATE_LANDING_MS - 3 * 60_000;
    for (let i = 1; i <= CREATE_SWEEP_PUTS + 3; i++) {
      const owner = "med_" + i.toString(16).padStart(24, "f");
      const claim = i.toString(16).padStart(24, "0");
      stmts.push({
        sql: "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'media', ?, 0, ?, ?, 10, ?, 'image/png', ?, ?)",
        params: ["put_" + claim, a.workspaceId, owner, claim, `m/${owner}/part-000.${claim}`, "a".repeat(64), due - 180_000, due],
      });
    }
    await deps.db.batch(stmts);
    const made = await call(deps, "POST", "/api/v1/media", { token: a.token, headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: 300, width: 8, height: 8 }) });
    expect(made.status, made.text).toBe(201);
    expect(removed).toHaveLength(CREATE_SWEEP_PUTS);
    // 2 authentication, the rate limit, 24 for the media sweep, 3 + CREATE_SWEEP_PUTS for the
    // upload addresses (the read, the claim, the removal, the batch), the insert: 32.
    expect(made.calls).toBe(MEDIA_WORST_CREATE);
    expect(made.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 5);
  });

  it("publish: every call of a 400-step tour of 20 notes per step, with plenty to sweep, then a re-publish and unpublish", async () => {
    const { deps, a, now, advance } = await clocked();
    const tourId = await tour400(deps, a.token);
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, now());
    // Every picture counted as changed (its hash no longer known), so every re-publish copies all of them, the most work it can do (src/publish.ts, migration 0040).
    await deps.db.run("UPDATE step SET sha256 = NULL WHERE tour_id = ?", [tourId]);
    const calls = await publishAll(deps, a.token, tourId);
    expect(calls.at(-1)!.status).toBe(200);
    expect(calls.at(-1)!.json.steps).toBe(400);
    expect(calls).toHaveLength(Math.ceil(401 / COPY_BATCH)); // 400 steps and the logo
    // The snapshot is near its cap, so the first call did about the most work it ever can.
    const size = (await deps.db.first<{ n: number }>("SELECT length(CAST(data AS BLOB)) AS n FROM snapshot WHERE tour_id = ?", [tourId]))!.n;
    expect(size).toBeGreaterThan(MAX_SNAPSHOT_BYTES * 0.85);
    expect(size).toBeLessThanOrEqual(MAX_SNAPSHOT_BYTES);
    // Publish again over the published tour: the old images are retired with grace.
    advance(1000);
    expect((await publishAll(deps, a.token, tourId)).at(-1)!.status).toBe(200);
    // Once more, so a third set is in its grace, then start a fourth and unpublish half-way:
    // unpublish has the live 401, two retired sets and the pending ones to remove.
    advance(1000);
    expect((await publishAll(deps, a.token, tourId)).at(-1)!.status).toBe(200);
    const half = await call(deps, "POST", publishPath(tourId), { token: a.token });
    for (let i = 0; i < 10; i++) await call(deps, "POST", publishPath(tourId), resumeOpts(a.token, half.json.publish_id));
    let u = await call(deps, "POST", `/api/v1/tours/${tourId}/unpublish`, { token: a.token });
    while (u.status === 202) u = await call(deps, "POST", `/api/v1/tours/${tourId}/unpublish`, { token: a.token });
    expect(u.status).toBe(204);
    expect((await call(deps, "POST", publishPath(tourId), resumeOpts(a.token, half.json.publish_id))).status).toBe(409);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM public_object WHERE tour_id = ?", [tourId]))!.n).toBe(0);
  }, 600_000);

  it("publish: the failure paths of a large publish stay in the budget", async () => {
    const { deps, a } = await clocked({ retiredGraceMs: 0 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tourId = await tour400(deps, a.token);
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, deps.now());
    // A copy that fails on the first call, after the start.
    const realGet = deps.drafts.get.bind(deps.drafts);
    let gets = 0;
    deps.drafts.get = async (k) => {
      if (++gets === COPY_BATCH) throw new Error("bucket unavailable");
      return realGet(k);
    };
    expect((await call(deps, "POST", publishPath(tourId), { token: a.token })).status).toBe(500);
    deps.drafts.get = realGet;
    // A commit batch that fails, with the store failing too, on the final call.
    let r = await call(deps, "POST", publishPath(tourId), { token: a.token });
    const id = r.json.publish_id as string;
    while (r.json.done + COPY_BATCH < r.json.total) r = await call(deps, "POST", publishPath(tourId), resumeOpts(a.token, id));
    const realBatch = deps.db.batch.bind(deps.db);
    deps.db.batch = async (stmts) => {
      if (stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) throw new Error("database unavailable");
      return realBatch(stmts);
    };
    expect((await call(deps, "POST", publishPath(tourId), resumeOpts(a.token, id))).status).toBe(500);
    deps.db.batch = realBatch;
    // A publish cancelled between its copies and its mark: the call finds out and cleans up.
    const c1 = await call(deps, "POST", publishPath(tourId), { token: a.token });
    const realPut = deps.pub.put.bind(deps.pub);
    let puts = 0;
    deps.pub.put = async (k, b, m) => {
      if (++puts === COPY_BATCH) await deps.db.run("UPDATE public_object SET state = 'retired', delete_after = 0 WHERE state = 'pending'");
      return realPut(k, b, m);
    };
    expect((await call(deps, "POST", publishPath(tourId), resumeOpts(a.token, c1.json.publish_id))).status).toBe(409);
    deps.pub.put = realPut;
    // Two calls of the same publish at once, to the end.
    const d1 = await call(deps, "POST", publishPath(tourId), { token: a.token });
    for (;;) {
      const rs = await Promise.all([0, 1].map(() => send(deps, "POST", publishPath(tourId), resumeOpts(a.token, d1.json.publish_id))));
      for (const x of rs) noted(x, at("POST", publishPath(tourId)));
      if (rs.every((x) => x.status === 200)) break;
    }
  }, 600_000);

  it("publish: a call that joins another start, then fails its commit, stays in the budget", async () => {
    const { deps, a } = await clocked({ retiredGraceMs: 0 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tourId = (await uploadTour(deps, a.token, heavyManifest(20, "Twenty"), { kind: "new" }, 1)).tour_id; // 21 images with the logo
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, deps.now());
    const realBatch = deps.db.batch.bind(deps.db);
    let raced = false;
    deps.db.batch = async (stmts) => {
      if (!raced && stmts[0].sql.startsWith("INSERT INTO publish_job")) {
        // Another start of the same tour lands first, so this one joins it.
        raced = true;
        expect((await send(deps, "POST", publishPath(tourId), { token: a.token })).status).toBe(202);
      }
      if (stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) throw new Error("database unavailable");
      return realBatch(stmts);
    };
    const r = await call(deps, "POST", publishPath(tourId), { token: a.token });
    deps.db.batch = realBatch;
    expect(raced).toBe(true);
    expect(r.status).toBe(500);
  }, 300_000);

  it("publish: start, unpublish, another start, then a joining call whose commit fails, stays in the budget", async () => {
    const { deps, a } = await clocked({ retiredGraceMs: 0 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tourId = (await uploadTour(deps, a.token, heavyManifest(20, "Twenty"), { kind: "new" }, 1)).tour_id;
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, deps.now());
    const realBatch = deps.db.batch.bind(deps.db);
    let raced = false;
    deps.db.batch = async (stmts) => {
      if (!raced && stmts[0].sql.startsWith("INSERT INTO publish_job")) {
        raced = true;
        await send(deps, "POST", publishPath(tourId), { token: a.token }); // start A
        await send(deps, "POST", `/api/v1/tours/${tourId}/unpublish`, { token: a.token }); // cancels A
        await send(deps, "POST", publishPath(tourId), { token: a.token }); // start C
      }
      if (stmts.some((x) => x.sql.includes("INSERT INTO snapshot "))) throw new Error("database unavailable");
      return realBatch(stmts);
    };
    const r = await call(deps, "POST", publishPath(tourId), { token: a.token });
    deps.db.batch = realBatch;
    expect(raced).toBe(true);
    expect([409, 500]).toContain(r.status);
  }, 300_000);

  it("publish: a fresh start that cancels a publish of an older draft stays in the budget", async () => {
    const { deps, a } = await clocked();
    // 399 steps, a publish started, then a 400th step in a new chapter: the next fresh start
    // stops the old publish and starts a new one, copies and answers, all in one request.
    const tourId = (await uploadTour(deps, a.token, heavyManifest(199, "Part 1", TOUR_PART_BYTES), { kind: "new" }, 0)).tour_id;
    await uploadTour(deps, a.token, heavyManifest(200, "Part 2", TOUR_PART_BYTES), { kind: "chapter", tour_id: tourId }, 1);
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, deps.now());
    const old = await call(deps, "POST", publishPath(tourId), { token: a.token });
    expect(old.status).toBe(202);
    await uploadTour(deps, a.token, heavyManifest(1, "One more", 20_000), { kind: "chapter", tour_id: tourId }, 7);
    const fresh = await call(deps, "POST", publishPath(tourId), { token: a.token });
    expect(fresh.status).toBe(202);
    expect(fresh.json.publish_id).not.toBe(old.json.publish_id);
    expect(fresh.json.total).toBe(401);
  }, 600_000);

  it("publish: a fresh start that cancels a publish of an older draft, then loses its own start to an upload and starts again, stays in the budget", async () => {
    const { deps, a } = await clocked();
    // 398 steps and a publish started; a 399th step makes that publish one of an older
    // draft. The next fresh start stops it, reads the draft, loses the job to a 400th step
    // that commits at that moment, reads the draft again, starts, copies and answers.
    const tourId = (await uploadTour(deps, a.token, heavyManifest(198, "Part 1", TOUR_PART_BYTES), { kind: "new" }, 0)).tour_id;
    await uploadTour(deps, a.token, heavyManifest(200, "Part 2", TOUR_PART_BYTES), { kind: "chapter", tour_id: tourId }, 1);
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, deps.now());
    const old = await call(deps, "POST", publishPath(tourId), { token: a.token });
    expect(old.status).toBe(202);
    await uploadTour(deps, a.token, heavyManifest(1, "One more", 20_000), { kind: "chapter", tour_id: tourId }, 7);
    const last = await sendAll(deps, a.token, heavyManifest(1, "And another", 20_000), { kind: "chapter", tour_id: tourId }, 8);
    const realBatch = deps.db.batch.bind(deps.db);
    let raced = 0;
    deps.db.batch = async (stmts) => {
      if (raced === 0 && stmts[0].sql.startsWith("INSERT INTO publish_job")) {
        raced++;
        expect((await commit(deps, a.token, last)).status).toBe(201);
      }
      return realBatch(stmts);
    };
    const fresh = await call(deps, "POST", publishPath(tourId), { token: a.token });
    deps.db.batch = realBatch;
    expect(raced).toBe(1);
    expect(fresh.status).toBe(202);
    expect(fresh.json.total).toBe(401);
    // 2 authentication, 5 housekeeping, the state, 4 to stop the old publish, 2 for the start
    // that lost, one look, 2 for the start that won, then copies sized from what is left
    // (each a read and a write) and the 2 that mark them.
    expect(fresh.calls).toBe(17 + 2 * fresh.json.done + 2);
    // One copy fewer than before card W5: housekeeping's batch of the kept versions due to go takes a call.
    expect(fresh.json.done).toBe(8);
    // Losing twice answers 409 after 2 + 5 + 1 + 2 + 1 + 2 + 1 calls and copies nothing.
    expect((await call(deps, "POST", `/api/v1/tours/${tourId}/unpublish`, { token: a.token })).status).toBeLessThan(300);
    let lost = 0;
    deps.db.batch = async (stmts) => {
      if (lost < 2 && stmts[0].sql.startsWith("INSERT INTO publish_job")) await deps.db.run("UPDATE tour SET draft_version = draft_version + 1 WHERE id = ?", [tourId]).then(() => lost++);
      return realBatch(stmts);
    };
    const twice = await call(deps, "POST", publishPath(tourId), { token: a.token });
    deps.db.batch = realBatch;
    expect(lost).toBe(2);
    expect([twice.status, twice.json.error]).toEqual([409, "publish_busy"]);
    // And one more since card W5: housekeeping's batch of the kept versions due to go.
    expect(twice.calls).toBe(14);
  }, 600_000);

  it("manage: rename with a publish in progress near the snapshot cap; delete of a 400-step tour published twice, with open uploads into it, an abandoned publish and plenty to sweep", async () => {
    const { deps, a, now, advance } = await clocked();
    const tourId = await tour400(deps, a.token);
    const tourPath = `/api/v1/tours/${tourId}`;
    // Every picture counted as changed (its hash no longer known), so every re-publish copies all of them, the most work it can do (src/publish.ts, migration 0040).
    await deps.db.run("UPDATE step SET sha256 = NULL WHERE tour_id = ?", [tourId]);
    expect((await publishAll(deps, a.token, tourId)).at(-1)!.status).toBe(200);
    advance(1000);
    expect((await publishAll(deps, a.token, tourId)).at(-1)!.status).toBe(200);
    advance(1000);
    // A third publish half-way: the rename rewrites the live snapshot and the job's, both near the cap.
    const half = await call(deps, "POST", publishPath(tourId), { token: a.token });
    expect(half.status).toBe(202);
    const renamed = await call(deps, "PATCH", tourPath, { token: a.token, body: JSON.stringify({ title: "é".repeat(LIMITS.title) }), headers: { "content-type": "application/json" } });
    expect(renamed.status).toBe(200);
    expect((await call(deps, "PATCH", tourPath, { token: a.token, body: "{}", headers: { "content-type": "application/json" } })).status).toBe(400);
    // Delete while that publish is in progress: refused, after the housekeeping it runs to make sure.
    expect((await call(deps, "DELETE", tourPath, { token: a.token })).status).toBe(409);
    // Two full uploads into the tour, every step sent, never committed.
    for (let i = 0; i < 2; i++) await sendAll(deps, a.token, heavyManifest(200, "More", TOUR_PART_BYTES), { kind: "chapter", tour_id: tourId }, 3 + i);
    // The publish is abandoned, and the workspace has plenty to sweep besides.
    advance(STALE_PUBLISH_MS + HOUR);
    await seedLeftovers(deps, a.workspaceId, tourId, 5, 1500, now());
    let d = await call(deps, "DELETE", tourPath, { token: a.token });
    let n = 1;
    for (; d.status === 202; n++) {
      expect(d.json.total).toBeGreaterThan(2000); // 401 draft files, 800 of the uploads, and the public ones
      d = await call(deps, "DELETE", tourPath, { token: a.token });
    }
    expect(d.status).toBe(200);
    expect(n).toBeGreaterThan(8);
    expect((await call(deps, "DELETE", tourPath, { token: a.token })).status).toBe(404);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM deleted_object"))!.n).toBe(0);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM step"))!.n).toBe(0);
  }, 600_000);

  it("rows written: a 400-step publish writes each image's row a bounded number of times", async () => {
    const { deps, a } = await clocked();
    const tourId = await tour400(deps, a.token);
    // Count rows changed by every statement, running a batch's statements one by one (this
    // test makes no concurrent calls, so their order is all that matters).
    const real = deps.db;
    let rows = 0;
    deps.db = {
      all: (s, p) => real.all(s, p),
      first: (s, p) => real.first(s, p),
      run: async (s, p) => {
        const r = await real.run(s, p);
        rows += r.changes;
        return r;
      },
      batch: async (stmts) => {
        for (const st of stmts) rows += (await real.run(st.sql, st.params)).changes;
      },
    };
    const perCall: number[] = [];
    let r = await send(deps, "POST", publishPath(tourId), { token: a.token });
    perCall.push(rows);
    while (r.status === 202) {
      const before = rows;
      r = await send(deps, "POST", publishPath(tourId), resumeOpts(a.token, r.json.publish_id));
      perCall.push(rows - before);
    }
    deps.db = real;
    expect(r.status).toBe(200);
    const total = perCall.reduce((x, y) => x + y, 0);
    console.log(`rows written for a 400-step publish: ${total} (first call ${perCall[0]}, middle calls ${perCall[1]}, final ${perCall.at(-1)})`);
    // Every middle call writes its token touch, its last-used touch, the job heartbeat and one row per image copied.
    for (const n of perCall.slice(1, -1)) expect(n).toBeLessThanOrEqual(COPY_BATCH + 3);
    expect(total).toBeLessThan(3000);
  }, 600_000);

  it("the page, the public images and a publish that is too large stay in the budget", async () => {
    const { deps, a } = await clocked();
    const tourId = await tour400(deps, a.token);
    await publishAll(deps, a.token, tourId);
    const slug = (await deps.db.first<{ slug: string }>("SELECT slug FROM tour WHERE id = ?", [tourId]))!.slug;
    expect((await call(deps, "GET", `/t/${slug}`)).status).toBe(200);
    const key = (await deps.db.first<{ image_key: string }>("SELECT image_key FROM snapshot_object"))!.image_key;
    expect((await call(deps, "GET", "/" + key)).status).toBe(200);
    expect((await call(deps, "GET", "/p/" + "0".repeat(32) + ".png")).status).toBe(404);
    // A 401st step: refused before anything is written.
    await uploadTour(deps, a.token, heavyManifest(1, "One more"), { kind: "chapter", tour_id: tourId }, 5);
    expect((await call(deps, "POST", publishPath(tourId), { token: a.token })).status).toBe(413);
  }, 600_000);

  it("the meter counts a batch and a delete of up to 1,000 keys as one call each", async () => {
    const { deps } = await makeDeps();
    const m = metered(deps);
    await m.deps.db.batch([{ sql: "SELECT 1" }, { sql: "SELECT 2" }, { sql: "SELECT 3" }]);
    expect(m.calls()).toBe(1);
    await m.deps.pub.delete(Array.from({ length: 1000 }, (_, i) => `p/${i}.png`));
    expect(m.calls()).toBe(2);
    await m.deps.pub.delete(Array.from({ length: 1001 }, (_, i) => `p/${i}.png`));
    expect(m.calls()).toBe(4);
    await m.deps.drafts.get("u/x/a.png");
    await m.deps.db.first("SELECT 1");
    expect(m.calls()).toBe(6);
  });

  it("a mail counts as one call against the budget", async () => {
    const { deps, mail, settle } = await makeDeps();
    const m = metered(deps);
    const letter = { to: "someone@example.com", subject: "A subject", text: "A text\n" };
    expect(m.calls()).toBe(0);
    await mailOf(m.deps).send(letter);
    expect(m.calls()).toBe(1);
    expect(mail.sent).toEqual([letter]);
    // A send that fails was still a call, as a subrequest that fails is.
    mail.failNext();
    await expect(mailOf(m.deps).send(letter)).rejects.toThrow();
    expect(m.calls()).toBe(2);
    // The mailer is looked up at call time, like the other ports.
    const other = new FakeMailer();
    deps.mail = other;
    await mailOf(m.deps).send(letter);
    expect(other.sent.length).toBe(1);
    expect(m.calls()).toBe(3);
    // A site whose mail is off is off through the meter too: nothing is sent, so nothing is counted.
    delete deps.mail;
    expect(m.deps.mail).toBeUndefined();
    expect(mailOf(m.deps)).toBe(NO_MAIL);
    await expect(mailOf(m.deps).send(letter)).rejects.toBeInstanceOf(MailOff);
    expect(m.calls()).toBe(3);
    await m.deps.db.first("SELECT 1");
    expect(m.calls()).toBe(4);
    // Deferred work goes to the same place through the meter, and is not a call itself;
    // what it does through the metered ports is counted like anything else.
    let done = false;
    deferOf(m.deps)(
      (async () => {
        await m.deps.db.first("SELECT 1");
        done = true;
      })(),
    );
    await settle();
    expect(done).toBe(true);
    expect(m.calls()).toBe(5);
  });

  it("billing: the gated worst create, the worst Subscribe, the state with a checkout, the portal, and the listener's heaviest notices stay in the budget", async () => {
    const { deps, a, advance } = await clocked({ maxOpenUploads: 5 });
    const stripe = withBilling(deps);
    await seedAccount(deps, { username: "siteadmin", admin: true });
    const owner = await deps.db.first<{ user_id: string }>("SELECT user_id FROM membership WHERE workspace_id = ?", [a.workspaceId]);
    // The worst create, as in the uploads case, now with billing's one read more.
    const big = heavyManifest(200);
    for (let i = 0; i < 5; i++) await sendAll(deps, a.token, big, { kind: "new" }, i);
    advance(UPLOAD_MAX_AGE_MS + HOUR);
    const anchor = "tour_" + "c".repeat(24);
    await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'Anchor', 'anchor3333', 'draft', 1, 1)", [anchor, a.workspaceId]);
    await seedLeftovers(deps, a.workspaceId, anchor, 5, 1500, deps.now());
    const created = await call(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: big, target: { kind: "new" } }), headers: { "content-type": "application/json" } });
    expect(created.status, created.text).toBe(201);
    const session = await sessionOf(deps, owner!.user_id);
    // Subscribe: a stored checkout to look at (expired), a new one, the store, and a lost race's expire.
    expect((await call(deps, "POST", "/api/v1/billing/checkout", { headers: { ...session.headers, "content-type": "application/json" }, body: checkoutBody("monthly") })).status).toBe(200);
    stripe.sessions.get(CS(1))!.status = "expired";
    const second = await call(deps, "POST", "/api/v1/billing/checkout", { headers: { ...session.headers, "content-type": "application/json" }, body: checkoutBody("monthly") });
    expect(second.status).toBe(200);
    expect((await call(deps, "GET", `/api/v1/billing?session_id=${CS(2)}`, { headers: session.headers })).json.checkout).toBe("open");
    // The listener: a completed checkout, a renewal that failed, and a dispute whose charge is read.
    stripe.subscription("sub_B", "cus_B", "active");
    const done = await notify(deps, eventOf("checkout.session.completed", { id: CS(2), client_reference_id: a.workspaceId, customer: "cus_B", subscription: "sub_B", payment_status: "paid" }));
    noted(done, "POST /api/v1/billing/webhook");
    stripe.subscription("sub_B", "cus_B", "past_due");
    noted(await notify(deps, eventOf("invoice.payment_failed", { id: "in_B", customer: "cus_B" })), "POST /api/v1/billing/webhook");
    stripe.charges.set("ch_B", { id: "ch_B", customer: "cus_B" });
    const dispute = noted(await notify(deps, eventOf("charge.dispute.created", { id: "dp_B", charge: "ch_B" })), "POST /api/v1/billing/webhook");
    expect(dispute.status).toBe(200);
    // A dispute's notice: seen?, the workspace, the charge, the subscription, the batch, and (Plan 14) the read of a plan
    // change in hand (settleAfterNotice), six with no change to settle. A notice that settles one (its clean-up, at most
    // CLEANUP_CALLS more) is metered in test/billing-plan-change.test.ts.
    expect(dispute.calls).toBeLessThanOrEqual(6);
    expect((await call(deps, "POST", "/api/v1/billing/portal", { headers: session.headers })).status).toBe(200);
    // A read-only workspace's refusal costs its one read.
    await deps.db.run("UPDATE workspace SET subscription_status = 'canceled', billing_trial = 1 WHERE id = ?", [a.workspaceId]);
    const refused = await call(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: big, target: { kind: "new" } }), headers: { "content-type": "application/json" } });
    expect(refused.status).toBe(402);
    expect(refused.calls).toBeLessThanOrEqual(3);
    // A live status not confirmed for too long: the worst create reads it back first (Stripe and one write more).
    await deps.db.run("UPDATE workspace SET subscription_status = 'active', subscription_period_end = ? WHERE id = ?", [deps.now() - 4 * 24 * HOUR, a.workspaceId]);
    stripe.subscription("sub_B", "cus_B", "active", { periodEnd: Math.floor(deps.now() / 1000) + 86_400 });
    const healed = await call(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: big, target: { kind: "new" } }), headers: { "content-type": "application/json" } });
    expect(healed.status, healed.text).toBe(201);
    // The rate-limited routes and the checkout's state.
    noted(await call(deps, "GET", `/api/v1/billing?session_id=${CS(2)}`, { headers: session.headers }), "GET /api/v1/billing");
    // Deleting the subscribed account: the cancel at Stripe comes first, then the delete's own work, within the budget.
    const adminRow = await deps.db.first<{ id: string }>("SELECT id FROM user WHERE is_admin = 1");
    const adminSession = await sessionOf(deps, adminRow!.id);
    const target = owner!.user_id;
    await call(deps, "POST", `/api/v1/admin/accounts/${target}/disable`, { headers: adminSession.headers });
    const name = (await deps.db.first<{ email: string; username: string | null }>("SELECT email, username FROM user WHERE id = ?", [target]))!;
    let removed = await call(deps, "DELETE", `/api/v1/admin/accounts/${target}`, { headers: { ...adminSession.headers, "content-type": "application/json" }, body: JSON.stringify({ username: name.username ?? name.email }) });
    for (let i = 0; i < 50 && removed.status === 202; i++) removed = await call(deps, "DELETE", `/api/v1/admin/accounts/${target}`, { headers: { ...adminSession.headers, "content-type": "application/json" }, body: JSON.stringify({ username: name.username ?? name.email }) });
    expect(removed.status, removed.text).toBe(200);
    expect(stripe.calls.some((c) => c.method === "DELETE" && c.path === "/v1/subscriptions/sub_B")).toBe(true);
    // Five 200-step uploads and a 1,500-row sweep: over 20 s on a busy machine, as the other heavy cases here.
  }, 120_000);

  it("links down (0.1.62): the public page, picture and shared item cost the same calls with billing off and with links up, and a link that is down costs what a link that never existed costs", async () => {
    const costs = async (billing: boolean) => {
      const { deps, advance } = await clocked();
      if (billing) withBilling(deps);
      const owner = await seedAccount(deps, { username: "owner" });
      const tour = await uploadTour(deps, owner.token, heavyManifest(2, "Cost"));
      await publishAll(deps, owner.token, tour.tour_id);
      const slug = (await deps.db.first<{ slug: string }>("SELECT slug FROM tour WHERE id = ?", [tour.tour_id]))!.slug;
      const key = (await deps.db.first<{ image_key: string }>("SELECT image_key FROM snapshot_object WHERE tour_id = ?", [tour.tour_id]))!.image_key;
      const made = await send(deps, "POST", "/api/v1/media", { token: owner.token, headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: 300, width: 8, height: 8 }) });
      await send(deps, "PUT", `/api/v1/media/${made.json.id}/parts/0`, { token: owner.token, body: png(8, 8, 300, 1) as NonNullable<RequestInit["body"]> });
      const item = (await send(deps, "POST", `/api/v1/media/${made.json.id}/commit`, { token: owner.token })).json.path as string;
      const letter = item.split("/")[1];
      const look = async (paths: string[]) => {
        const out: [number, number][] = [];
        for (const p of paths) {
          const r = await call(deps, "GET", p);
          out.push([r.status, r.calls]);
        }
        return out;
      };
      const real = [`/t/${slug}`, "/" + key, item, `${item}/download`];
      const never = [`/t/${"a".repeat(10)}`, `/p/${"0".repeat(32)}.png`, `/${letter}/${"a".repeat(20)}`, `/${letter}/${"a".repeat(20)}/download`];
      const up = await look(real);
      const unknown = await look(never);
      // Past the trial's 90 days: with billing the links are down.
      advance(91 * 24 * HOUR);
      return { up, unknown, later: await look(real) };
    };
    const off = await costs(false);
    const on = await costs(true);
    expect(off.up.map(([s]) => s)).toEqual([200, 200, 200, 200]);
    expect(off.later).toEqual(off.up);
    // With billing on and the links up: the very same calls, so no call is added on the hot paths.
    expect(on.up).toEqual(off.up);
    // Down: the status and the calls of a link that never existed.
    expect(on.later).toEqual(on.unknown);
    expect(on.unknown).toEqual(off.unknown);
  }, 120_000);

  it("the billing state (0.1.62) reads the removal's dates in one call more, only for a workspace on the clock", async () => {
    const { deps } = await clocked();
    withBilling(deps);
    await seedAccount(deps, { username: "siteadmin", admin: true });
    const trial = await seedAccount(deps, { username: "trial" });
    const exempt = await seedAccount(deps, { username: "exempt" });
    await deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [exempt.workspaceId]);
    // The state asks for the plans' prices (kept a short time): read once first, so both requests below find them kept.
    await pricesOf(deps);
    const onClock = await call(deps, "GET", "/api/v1/billing", { headers: (await sessionOf(deps, trial.userId)).headers });
    const plain = await call(deps, "GET", "/api/v1/billing", { headers: (await sessionOf(deps, exempt.userId)).headers });
    expect([onClock.status, plain.status]).toEqual([200, 200]);
    expect(onClock.calls - plain.calls).toBe(1);
  });

  it("Download all my data (0.1.60): the ask, the file of a workspace at the most files a download reads, and the refusal of one more file, each within the budget", async () => {
    const { deps } = await clocked();
    await seedAccount(deps, { admin: true });
    const owner = await seedAccount(deps);
    const session = await sessionOf(deps, owner.userId);
    // EXPORT_WORKER_FILES stored files: steps of two tours, a logo, and a shared clip of three parts.
    const tour = (n: number, title: string, logo: boolean) => {
      const m = clone(v3);
      m.title = title;
      if (!logo) m.cover = null;
      m.steps = Array.from({ length: n }, (_, i) => ({ ...clone(v3.steps[0]), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120 }));
      return m;
    };
    const big = await uploadTour(deps, owner.token, tour(EXPORT_WORKER_FILES - 4 - 10, "Big", true), { kind: "new" });
    await uploadTour(deps, owner.token, tour(10, "Small", false), { kind: "new" });
    const clip = await send(deps, "POST", "/api/v1/media", { token: owner.token, body: JSON.stringify({ kind: "clip", content_type: "video/mp4", bytes: PART_BYTES * 2 + 5, width: 64, height: 64, duration_ms: 1000, title: "Clip" }), headers: { "content-type": "application/json" } });
    const file = mp4(PART_BYTES * 2 + 5);
    for (let n = 0; n < 3; n++) await send(deps, "PUT", `/api/v1/media/${clip.json.id}/parts/${n}`, { token: owner.token, body: file.subarray(n * PART_BYTES, (n + 1) * PART_BYTES) as NonNullable<RequestInit["body"]> });
    expect((await send(deps, "POST", `/api/v1/media/${clip.json.id}/commit`, { token: owner.token })).status).toBe(200);
    const asked = await call(deps, "POST", EXPORT_PATH, { headers: session.headers });
    expect(asked.status, asked.text).toBe(200);
    const got = await call(deps, "GET", asked.json.url, { headers: { cookie: session.headers.cookie } });
    expect(got.status).toBe(200);
    // Every stored file is one call: the most a download makes.
    expect(got.calls).toBe(SUBREQUEST_BUDGET - 1);
    // One file more is refused on asking, before anything is read.
    await uploadTour(deps, owner.token, tour(1, "One more", false), { kind: "chapter", tour_id: big.tour_id });
    const refused = await call(deps, "POST", EXPORT_PATH, { headers: session.headers });
    expect([refused.status, refused.json.error]).toEqual([409, "too_large_to_export"]);
  });

  describe("a part sent straight to storage (src/media-direct.ts)", () => {
    /** A site that can sign, with DIRECT_UPLOADS on, at a fixed clock. Billing gates neither request, so none is set. */
    async function directSite() {
      const s = await makeDirectDeps();
      const a = await seedWorkspace(s.deps, "Workspace A");
      s.setNow(T0);
      return { ...s, a };
    }
    const jsonOf = (token: string, body: unknown) => ({ token, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    const startItem = async (deps: Deps, token: string, spec: Json) => (await send(deps, "POST", "/api/v1/media", jsonOf(token, spec))).json.id as string;
    /** A JPEG whose frame header is past the first 64 KiB, so part 0's check reads the whole part once more. */
    function longJpeg(width: number, height: number, total: number): Uint8Array {
      const be16 = (n: number) => [(n >>> 8) & 255, n & 255];
      const out = new Uint8Array(total);
      const segs: number[] = [0xff, 0xd8];
      for (let left = 70_000; left > 0; ) {
        const take = Math.min(65_000, left);
        segs.push(0xff, 0xfe, ...be16(take + 2), ...new Array(take).fill(0x20));
        left -= take;
      }
      segs.push(0xff, 0xc0, ...be16(17), 8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
      out.set(segs);
      return out;
    }

    it("the capability: authentication and its rate limit", async () => {
      const s = await directSite();
      const r = await call(s.deps, "GET", "/api/v1/uploads/direct", { token: s.a.token });
      expect(r.status).toBe(200);
      expect(r.calls).toBe(DIRECT_WORST.capability);
    });

    it("the worst address: an expired address of the part is cleared first, and the signing fails, so the new row is resolved again", async () => {
      const s = await directSite();
      const spec = { kind: "image", content_type: "image/png", bytes: 3000, width: 20, height: 10 };
      const file = png(20, 10, 3000);
      const declared = { bytes: 3000, sha256: await sha256Hex(file) };
      const id = await startItem(s.deps, s.a.token, spec);
      expect((await send(s.deps, "POST", `/api/v1/media/${id}/parts/0/address`, jsonOf(s.a.token, declared))).status).toBe(200);
      s.setNow(T0 + 4 * 60_000);
      const signer = s.deps.direct!;
      s.deps.direct = { ...signer, presignPut: async () => { throw new Error("signing failed"); }, inspect: (k, w) => signer.inspect(k, w), remove: (k) => signer.remove(k) };
      vi.spyOn(console, "error").mockImplementation(() => {});
      const worst = await call(s.deps, "POST", `/api/v1/media/${id}/parts/0/address`, jsonOf(s.a.token, declared));
      expect(worst.status).toBe(500);
      // 2 authentication, the item, where the part stands, the rate limit, recordPut's read, the old
      // row's claim, its removal and its mark, the insert, then the new row read back and resolved (its
      // claim, its removal, its mark).
      expect(worst.calls).toBe(DIRECT_WORST.address);
      expect(worst.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
      expect(await s.deps.db.all("SELECT id FROM direct_put WHERE removed_at IS NULL")).toEqual([]);
      // The same with the signing working: four fewer.
      s.deps.direct = signer;
      s.setNow(T0 + 8 * 60_000);
      const good = await call(s.deps, "POST", `/api/v1/media/${id}/parts/0/address`, jsonOf(s.a.token, declared));
      expect(good.status, good.text).toBe(200);
      expect(good.calls).toBeLessThanOrEqual(DIRECT_WORST.address - 4);
      // A refusal answered from where the part stands, before anything is charged: 4 calls.
      const busy = await call(s.deps, "POST", `/api/v1/media/${id}/parts/0/address`, jsonOf(s.a.token, declared));
      expect([busy.status, busy.calls]).toEqual([429, 4]);
    });

    it("the worst report: part 0 read whole, its adoption over the loose-claim bound, the loose claims removed and the part taken on a second try, then the replaced claim removed; and one not taken, the item closed in the batch", async () => {
      const s = await directSite();
      const spec = { kind: "image", content_type: "image/jpeg", bytes: 200_000, width: 300, height: 200 };
      const file = longJpeg(300, 200, 200_000);
      const declared = { bytes: file.byteLength, sha256: await sha256Hex(file) };
      const one = await startItem(s.deps, s.a.token, spec);
      const asked = await send(s.deps, "POST", `/api/v1/media/${one}/parts/0/address`, jsonOf(s.a.token, declared));
      expect(asked.status, asked.text).toBe(200);
      expect((await send(s.deps, "PUT", `/api/v1/media/${one}/parts/0`, { token: s.a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      for (let i = 0; i < MAX_LOOSE_CLAIMS; i++) {
        await s.deps.db.run("INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) VALUES (?, 0, ?, NULL, 10, ?, ?, 0)", [one, (i + 1).toString(16).padStart(24, "9"), T0, T0]);
      }
      expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
      const taken = await call(s.deps, "POST", `/api/v1/media/${one}/parts/0/landed`, jsonOf(s.a.token, { address_id: asked.json.address_id }));
      expect(taken.status, taken.text).toBe(204);
      // 2 authentication, the item, the rate limit, the row, the lease, the look (counted as two), the
      // whole part read, adopt's read and its batch (refused at the bound), the loose claims' removal
      // (their read, the files, the rows), adopt again (read, batch, read back), and the replaced
      // claim's removal (its read, the file, the row).
      expect(taken.calls).toBe(DIRECT_WORST.landedTaken);
      // Not taken: the item is deleted between the look and the batch, so the address is resolved and
      // what the item became is read.
      const two = await startItem(s.deps, s.a.token, spec);
      const again = await send(s.deps, "POST", `/api/v1/media/${two}/parts/0/address`, jsonOf(s.a.token, declared));
      expect((await s.sendPut(again.json.url, again.json.headers, file)).status).toBe(200);
      const realBatch = s.deps.db.batch.bind(s.deps.db);
      s.deps.db.batch = async (stmts) => {
        if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) await s.deps.db.run("UPDATE media SET state = 'closing' WHERE id = ?", [two]);
        await realBatch(stmts);
      };
      const lost = await call(s.deps, "POST", `/api/v1/media/${two}/parts/0/landed`, jsonOf(s.a.token, { address_id: again.json.address_id }));
      s.deps.db.batch = realBatch;
      expect([lost.status, lost.json.error]).toEqual([404, "not_found"]);
      // Up to adopt's read back (which finds no mark), the row read again, the address resolved (its
      // claim, its removal, its mark) and what the item became.
      expect(lost.calls).toBeLessThan(DIRECT_WORST.landed);
      expect(Math.max(taken.calls, lost.calls)).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);

      // The true worst: the first adoption hits the loose-claim bound, the loose claims are removed, and
      // the second adoption marks nothing because the item was deleted in between, so the address is
      // resolved and what the item became is read.
      const three = await startItem(s.deps, s.a.token, spec);
      const third = await send(s.deps, "POST", `/api/v1/media/${three}/parts/0/address`, jsonOf(s.a.token, declared));
      expect(third.status, third.text).toBe(200);
      expect((await send(s.deps, "PUT", `/api/v1/media/${three}/parts/0`, { token: s.a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      for (let i = 0; i < MAX_LOOSE_CLAIMS; i++) {
        await s.deps.db.run("INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) VALUES (?, 0, ?, NULL, 10, ?, ?, 0)", [three, (i + 1).toString(16).padStart(24, "8"), T0, T0]);
      }
      expect((await s.sendPut(third.json.url, third.json.headers, file)).status).toBe(200);
      let adopts = 0;
      s.deps.db.batch = async (stmts) => {
        if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at")) && ++adopts === 2) await s.deps.db.run("UPDATE media SET state = 'closing' WHERE id = ?", [three]);
        await realBatch(stmts);
      };
      const worst = await call(s.deps, "POST", `/api/v1/media/${three}/parts/0/landed`, jsonOf(s.a.token, { address_id: third.json.address_id }));
      s.deps.db.batch = realBatch;
      expect(adopts).toBe(2);
      expect([worst.status, worst.json.error]).toEqual([404, "not_found"]);
      // 2 authentication, the item, the rate limit, the row, the lease, the look (counted as two), the
      // whole part read, adopt's read and its batch (refused at the bound), the loose claims' removal
      // (their read, the files, the rows), adopt again (read, batch, read back: no mark), the row read
      // again, the address resolved (its claim, its removal, its mark) and what the item became.
      expect(worst.calls).toBe(DIRECT_WORST.landed);
      expect(worst.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
    });

    it(`the worst delete of an item: ${FORGET_LIMIT} of its addresses and more to clear; and a classic-only delete on the same site`, async () => {
      const s = await directSite();
      const parts = FORGET_LIMIT + 4;
      const id = await startItem(s.deps, s.a.token, { kind: "clip", content_type: "video/mp4", bytes: parts * PART_BYTES, width: 10, height: 10, duration_ms: 1000 });
      // More addresses than one delete removes, as rows: removing a file that is not there is not an error.
      for (let n = 0; n < parts; n++) {
        const claim = (n + 1).toString(16).padStart(24, "0");
        await s.deps.db.run(
          "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'media', ?, ?, ?, ?, ?, ?, 'video/mp4', ?, ?)",
          ["put_" + claim, s.a.workspaceId, id, n, claim, `m/${id}/part-${String(n).padStart(3, "0")}.${claim}`, PART_BYTES, "a".repeat(64), T0, T0 + 180_000],
        );
      }
      const r = await call(s.deps, "DELETE", `/api/v1/media/${id}`, { token: s.a.token });
      expect(r.status).toBe(204);
      // 2 authentication, the item, closing it, the addresses' claim, their read, FORGET_LIMIT removals
      // and their batch, then the item's own removal (its read, the files, the batch). Still uploading, so
      // its cancel is no deletion the deletion notice counts (src/deletion-notice.ts), and makes no call for it.
      expect(r.calls).toBe(DIRECT_WORST.deleteItem);
      expect(r.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
      // An item sent only the classic way, deleted on a site that can remove direct objects: the delete
      // of a site whose files are on disk, and forget's look for addresses (its claim and its read): 2 more.
      const classicDelete = async (deps: Deps, token: string) => {
        const plain = await startItem(deps, token, { kind: "image", content_type: "image/png", bytes: 3000, width: 20, height: 10 });
        expect((await send(deps, "PUT", `/api/v1/media/${plain}/parts/0`, { token, body: png(20, 10, 3000) as NonNullable<RequestInit["body"]> })).status).toBe(204);
        const r = await call(deps, "DELETE", `/api/v1/media/${plain}`, { token });
        expect(r.status).toBe(204);
        return r.calls;
      };
      // The same delete with no store that can remove direct objects (a site whose files are on disk), then with one.
      const signer = s.deps.direct;
      s.deps.direct = undefined;
      const before = await classicDelete(s.deps, s.a.token);
      s.deps.direct = signer;
      const withDirect = await classicDelete(s.deps, s.a.token);
      expect(withDirect).toBe(DIRECT_WORST.classicDelete);
      expect(withDirect - before).toBe(2);
    });
  });

  describe("a step picture sent straight to storage (src/steps-direct.ts)", () => {
    async function directSite() {
      const s = await makeDirectDeps();
      const a = await seedWorkspace(s.deps, "Workspace A");
      s.setNow(T0);
      return { ...s, a };
    }
    const jsonOf = (token: string, body: unknown) => ({ token, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    /** One step whose JPEG frame header is past the first 64 KiB, so the picture check reads the whole picture once more. */
    function longJpegManifest(): { manifest: Json; file: Uint8Array } {
      const manifest = clone(v3);
      manifest.steps[0] = { ...manifest.steps[0], image: "step-001.jpg", width: 300, height: 200, bytes: 200_000 };
      const be16 = (n: number) => [(n >>> 8) & 255, n & 255];
      const file = new Uint8Array(200_000);
      const segs: number[] = [0xff, 0xd8];
      for (let left = 70_000; left > 0; ) {
        const take = Math.min(65_000, left);
        segs.push(0xff, 0xfe, ...be16(take + 2), ...new Array(take).fill(0x20));
        left -= take;
      }
      segs.push(0xff, 0xc0, ...be16(17), 8, ...be16(200), ...be16(300), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
      file.set(segs);
      return { manifest, file };
    }
    const ADDRESS = "POST /api/v1/uploads/:id/steps/:n/address";
    const LANDED = "POST /api/v1/uploads/:id/steps/:n/landed";

    /** A classic send of step n that died after its claim, claimed at `at` (src/uploads.ts writes such a row first). */
    const deadClaim = (deps: Deps, id: string, n: number, at: number) =>
      deps.db.run("INSERT INTO upload_step (upload_id, n, image_key, bytes, claim, claimed_at) VALUES (?, ?, ?, 1, ?, ?)", [id, n, `u/${id}/step-${String(n).padStart(3, "0")}.png`, "d".repeat(24), at]);

    /**
     * Two requests releasing one stale claim at once, at its worst for the one measured: its release finds
     * the row changed (another request's claim stood there for that moment), it reads the step again,
     * finds a stale claim once more, and releases that. Installed for the next release only.
     */
    function releaseRace(deps: Deps, id: string, staleAt: number) {
      const realRun = deps.db.run.bind(deps.db);
      let fired = false;
      deps.db.run = async (sql, params) => {
        if (!fired && sql.startsWith("DELETE FROM upload_step WHERE upload_id = ? AND n = ? AND stored_at IS NULL AND (claimed_at IS NULL OR claimed_at <=")) {
          fired = true;
          await realRun("UPDATE upload_step SET claimed_at = ? WHERE upload_id = ?", [deps.now(), id]);
          const r = await realRun(sql, params);
          await realRun("UPDATE upload_step SET claimed_at = ? WHERE upload_id = ?", [staleAt, id]);
          deps.db.run = realRun;
          return r;
        }
        return realRun(sql, params);
      };
      return { fired: () => fired };
    }

    it("the worst address: a dead classic claim of the step released (its first release racing another), an expired address of the step cleared, and the signing fails, so the new row is resolved again", async () => {
      const s = await directSite();
      const file = stepImage(v3.steps[0], 3);
      const declared = { bytes: file.byteLength, sha256: await sha256Hex(file) };
      const id = (await createUpload(s.deps, s.a.token, v3)).json.upload_id as string;
      expect((await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/address`, jsonOf(s.a.token, declared))).status).toBe(200);
      await deadClaim(s.deps, id, 1, T0);
      s.setNow(T0 + 4 * 60_000);
      const signer = s.deps.direct!;
      s.deps.direct = { ...signer, presignPut: async () => { throw new Error("signing failed"); }, inspect: (k, w) => signer.inspect(k, w), remove: (k) => signer.remove(k) };
      vi.spyOn(console, "error").mockImplementation(() => {});
      const race = releaseRace(s.deps, id, T0);
      const worst = noted(await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/address`, jsonOf(s.a.token, declared)), ADDRESS);
      expect(race.fired()).toBe(true);
      expect(worst.status).toBe(500);
      // 2 authentication, the upload, the dead claim's release (refused: changed), the step read again and
      // released, where the step stands, the rate limit,
      // recordPut's read, the old row's claim, its removal and its mark, the insert, then the new row
      // read back and resolved (its claim, its removal, its mark).
      expect(worst.calls).toBe(STEPS_WORST.address);
      expect(worst.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
      s.deps.direct = signer;
      s.setNow(T0 + 8 * 60_000);
      const good = noted(await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/address`, jsonOf(s.a.token, declared)), ADDRESS);
      expect(good.status, good.text).toBe(200);
      expect(good.calls).toBeLessThanOrEqual(STEPS_WORST.address - 4);
      // A refusal answered from where the step stands, before anything is charged: 4 calls.
      const busy = noted(await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/address`, jsonOf(s.a.token, declared)), ADDRESS);
      expect([busy.status, busy.calls]).toEqual([429, 4]);
    });

    it("the worst report: the picture read whole, then the upload aborted or closed between the look and the batch; and the first adopt refused because the step came the classic way meanwhile", async () => {
      const s = await directSite();
      const { manifest, file } = longJpegManifest();
      const declared = { bytes: file.byteLength, sha256: await sha256Hex(file) };
      const realBatch = s.deps.db.batch.bind(s.deps.db);
      // Taken: the look, the whole read and the adoption.
      const one = (await createUpload(s.deps, s.a.token, manifest)).json.upload_id as string;
      const asked = await send(s.deps, "POST", `/api/v1/uploads/${one}/steps/1/address`, jsonOf(s.a.token, declared));
      expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
      const taken = noted(await send(s.deps, "POST", `/api/v1/uploads/${one}/steps/1/landed`, jsonOf(s.a.token, { address_id: asked.json.address_id })), LANDED);
      expect(taken.status, taken.text).toBe(204);
      // 2 authentication, the upload, the rate limit, the row, the lease, the look (counted as two), the
      // whole picture read, and adopt (its read, its batch, its read back).
      expect(taken.calls).toBe(STEPS_WORST.landedTaken);

      // The first adopt refused: the step was sent the classic way between the look and the batch, so
      // the batch fails on its row, the address is resolved (its claim, its removal, its mark).
      const two = (await createUpload(s.deps, s.a.token, manifest)).json.upload_id as string;
      const again = await send(s.deps, "POST", `/api/v1/uploads/${two}/steps/1/address`, jsonOf(s.a.token, declared));
      expect((await s.sendPut(again.json.url, again.json.headers, file)).status).toBe(200);
      s.deps.db.batch = async (stmts) => {
        if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) {
          s.deps.db.batch = realBatch;
          expect((await putStep(s.deps, s.a.token, two, 1, file)).status).toBe(204);
        }
        return realBatch(stmts);
      };
      const lost = noted(await send(s.deps, "POST", `/api/v1/uploads/${two}/steps/1/landed`, jsonOf(s.a.token, { address_id: again.json.address_id })), LANDED);
      s.deps.db.batch = realBatch;
      expect([lost.status, lost.json.error]).toEqual([409, "part_held"]);
      // Up to the batch as taken, then what the step became (stored) and the address resolved.
      expect(lost.calls).toBe(STEPS_WORST.landedRefused);

      // The true worst: the upload aborted (and committed or swept alike: it is gone or closing) between
      // the look and the batch, so adopt marks nothing.
      for (const meanwhile of ["aborted", "closed"] as const) {
        const three = (await createUpload(s.deps, s.a.token, manifest)).json.upload_id as string;
        const third = await send(s.deps, "POST", `/api/v1/uploads/${three}/steps/1/address`, jsonOf(s.a.token, declared));
        expect((await s.sendPut(third.json.url, third.json.headers, file)).status).toBe(200);
        // A classic send of the step died after its claim, long enough ago to be released.
        await deadClaim(s.deps, three, 1, s.deps.now() - 60_000);
        const race = releaseRace(s.deps, three, s.deps.now() - 60_000);
        s.deps.db.batch = async (stmts) => {
          if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) {
            s.deps.db.batch = realBatch;
            if (meanwhile === "aborted") expect((await send(s.deps, "DELETE", `/api/v1/uploads/${three}`, { token: s.a.token })).status).toBe(204);
            else await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [s.deps.now(), three]);
          }
          return realBatch(stmts);
        };
        const worst = noted(await send(s.deps, "POST", `/api/v1/uploads/${three}/steps/1/landed`, jsonOf(s.a.token, { address_id: third.json.address_id })), LANDED);
        s.deps.db.batch = realBatch;
        expect(race.fired(), meanwhile).toBe(true);
        expect([worst.status, worst.json.error], meanwhile).toEqual([404, "not_found"]);
        // The dead claim's release racing another (refused, the step read again, released), then up to adopt's read back (which finds no mark), the row read again, the address resolved (its
        // claim, its removal, its mark: the claim finds it claimed already after an abort, so no removal
        // and no mark then) and what the upload became.
        expect(worst.calls, meanwhile).toBeLessThanOrEqual(STEPS_WORST.landed);
        if (meanwhile === "closed") expect(worst.calls).toBe(STEPS_WORST.landed);
        expect(worst.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
      }
    });

    it(`the worst abort: ${FORGET_LIMIT} of its addresses and more to clear; and a classic-only abort and an unknown id on the same site`, async () => {
      const s = await directSite();
      const m = clone(v3);
      const base = m.steps[0];
      m.steps = Array.from({ length: FORGET_LIMIT + 4 }, (_, i) => ({ ...clone(base), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120, card: null, notes: [] }));
      const id = (await createUpload(s.deps, s.a.token, m)).json.upload_id as string;
      // Every step sent the classic way, and more addresses than one abort removes, as rows.
      for (let n = 1; n <= m.steps.length; n++) expect((await putStep(s.deps, s.a.token, id, n, stepImage(m.steps[n - 1], n))).status).toBe(204);
      for (let n = 1; n <= m.steps.length; n++) {
        const claim = (n + 1).toString(16).padStart(24, "0");
        await s.deps.db.run(
          "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, ?, ?, ?, 120, ?, 'image/png', ?, ?)",
          ["put_" + claim, s.a.workspaceId, id, n, claim, claimedStepKey(id, n, claim, "png"), "a".repeat(64), T0, T0 + 180_000],
        );
      }
      const r = await call(s.deps, "DELETE", `/api/v1/uploads/${id}`, { token: s.a.token });
      expect(r.status).toBe(204);
      // 2 authentication, the upload, closing it, its removal (the keys, the files, the batch that claims
      // the addresses), then forget: its claim, its read, FORGET_LIMIT removals and its batch.
      expect(r.calls).toBe(STEPS_WORST.abort);
      expect(r.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
      expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put WHERE deleted_at IS NULL"))!.n).toBe(0);
      expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put WHERE removed_at IS NOT NULL"))!.n).toBe(FORGET_LIMIT);
      // A classic-only abort and an unknown id: forget's claim and read, two more than on a site whose files are on disk.
      const classicAbort = async () => {
        const plain = (await createUpload(s.deps, s.a.token, v3)).json.upload_id as string;
        expect((await putStep(s.deps, s.a.token, plain, 1, stepImage(v3.steps[0]))).status).toBe(204);
        return (await call(s.deps, "DELETE", `/api/v1/uploads/${plain}`, { token: s.a.token })).calls;
      };
      const signer = s.deps.direct;
      s.deps.direct = undefined;
      const before = await classicAbort();
      const unknownBefore = (await call(s.deps, "DELETE", `/api/v1/uploads/up_${"0".repeat(24)}`, { token: s.a.token })).calls;
      s.deps.direct = signer;
      expect((await classicAbort()) - before).toBe(2);
      expect((await call(s.deps, "DELETE", `/api/v1/uploads/up_${"0".repeat(24)}`, { token: s.a.token })).calls - unknownBefore).toBe(2);
    });

    it("expiry: five stale uploads, each holding the most open addresses, swept by a create in the same calls as without them (the claim rides in each removal's own batch)", async () => {
      const big = heavyManifest(200);
      const sweepOf = async (withAddresses: boolean) => {
        const s = await directSite();
        const ids: string[] = [];
        for (let i = 0; i < 5; i++) ids.push(await sendAll(s.deps, s.a.token, big, { kind: "new" }, i));
        const sweepAt = T0 + UPLOAD_MAX_AGE_MS + HOUR;
        if (withAddresses) {
          // The most open addresses an upload may hold (MAX_OPEN_PUTS), handed out in the last minutes of its
          // life, so none is due for the clean-up yet: what is measured is the removal of the uploads alone.
          for (const [i, id] of ids.entries()) {
            for (let n = 1; n <= MAX_OPEN_PUTS; n++) {
              const claim = (i * 16 + n).toString(16).padStart(24, "0");
              await s.deps.db.run(
                "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, ?, ?, ?, 120, ?, 'image/png', ?, ?)",
                ["put_" + claim, s.a.workspaceId, id, n, claim, claimedStepKey(id, n, claim, "png"), "a".repeat(64), sweepAt - 120_000, sweepAt + 60_000],
              );
            }
          }
        }
        s.setNow(sweepAt);
        const created = await call(s.deps, "POST", "/api/v1/uploads", jsonOf(s.a.token, { manifest: big, target: { kind: "new" } }));
        expect(created.status, created.text).toBe(201);
        if (withAddresses) {
          // Every address claimed in its upload's removal: none can land from then on, and each counts until the clean-up removes it.
          expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put WHERE deleted_at IS NULL"))!.n).toBe(0);
          expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put"))!.n).toBe(5 * MAX_OPEN_PUTS);
        }
        return created.calls;
      };
      const withAddresses = await sweepOf(true);
      expect(withAddresses).toBe(await sweepOf(false));
      expect(withAddresses).toBe(STEPS_WORST.expiryCreate);
      expect(withAddresses).toBeLessThanOrEqual(SUBREQUEST_BUDGET - 2);
    }, 600_000);
  });

  it("reports the highest count seen per route (run with --silent=false to see it)", () => {
    const rows = [...highest.entries()].sort().map(([route, n]) => `${String(n).padStart(3)}  ${route}`);
    console.log(`calls per request, highest seen (budget ${SUBREQUEST_BUDGET}):\n` + rows.join("\n"));
    expect(Math.max(...highest.values())).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });
});

describe("the budget and work that goes on after the answer", () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const line = (n: number) => `budget: a POST request made ${n} storage and database calls, over the budget of ${SUBREQUEST_BUDGET}`;
  /** Defers work that makes `n` calls through these deps, after the handler has returned. */
  const later = (d: Deps, n: number, fail = false) =>
    deferOf(d)(
      (async () => {
        await tick();
        for (let i = 0; i < n; i++) await d.db.first("SELECT 1");
        if (fail) throw new Error("made-up-secret");
      })(),
    );

  it("a handler that defers work making more calls than the budget is reported", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, settle } = await makeDeps();
    // Under the budget when it answers, over it once its deferred work has run.
    const res = await withBudget(deps, "POST", async (d) => {
      await d.db.first("SELECT 1");
      later(d, SUBREQUEST_BUDGET);
      return new Response("ok");
    });
    expect(await res.text()).toBe("ok");
    expect(errors).not.toHaveBeenCalled();
    await settle();
    await tick();
    expect(errors.mock.calls).toEqual([[line(SUBREQUEST_BUDGET + 1)]]);
  });

  it("an over-budget request is reported once, never twice", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, settle } = await makeDeps();
    // Already over when it answers: said then, and not again when its deferred work ends.
    await withBudget(deps, "POST", async (d) => {
      for (let i = 0; i <= SUBREQUEST_BUDGET; i++) await d.db.first("SELECT 1");
      later(d, 5);
      later(d, 5);
      return new Response("ok");
    });
    expect(errors.mock.calls).toEqual([[line(SUBREQUEST_BUDGET + 1)]]);
    await settle();
    await tick();
    expect(errors.mock.calls).toEqual([[line(SUBREQUEST_BUDGET + 1)]]);

    // Over only after two pieces of work, one of which defers a third: one line, with the whole count.
    errors.mockClear();
    await withBudget(deps, "POST", async (d) => {
      later(d, 30);
      deferOf(d)(
        (async () => {
          await tick();
          later(d, 30);
        })(),
      );
      return new Response("ok");
    });
    await settle();
    await tick();
    await settle();
    await tick();
    expect(errors.mock.calls).toEqual([[line(60)]]);
  });

  it("deferred work within the budget says nothing, and work that fails is still counted", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, settle } = await makeDeps();
    await withBudget(deps, "POST", async (d) => {
      later(d, SUBREQUEST_BUDGET);
      return new Response("ok");
    });
    await settle();
    await tick();
    expect(errors).not.toHaveBeenCalled();
    // The work fails after going over: the target says its fixed line, the budget its own.
    await withBudget(deps, "POST", async (d) => {
      later(d, SUBREQUEST_BUDGET + 2, true);
      return new Response("ok");
    });
    await settle();
    await tick();
    expect(errors.mock.calls.map((c) => c[0]).sort()).toEqual([DEFER_FAILED, line(SUBREQUEST_BUDGET + 2)].sort());
    expect(JSON.stringify(errors.mock.calls)).not.toContain("made-up");
  });

  it("a handler that throws is still held to the budget, with its deferred work", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deps, settle } = await makeDeps();
    await expect(
      withBudget(deps, "POST", async (d) => {
        later(d, SUBREQUEST_BUDGET + 3);
        throw new Error("the handler failed");
      }),
    ).rejects.toThrow("the handler failed");
    await settle();
    await tick();
    expect(errors.mock.calls).toEqual([[line(SUBREQUEST_BUDGET + 3)]]);
  });

  it("the meter knows when the work deferred through it has ended", async () => {
    const { deps } = await makeDeps();
    const m = metered(deps);
    expect(m.open()).toBe(0);
    await m.idle();
    let release: () => void = () => {};
    deferOf(m.deps)(new Promise<void>((resolve) => (release = resolve)));
    deferOf(m.deps)(Promise.reject(new Error("made-up")).catch(() => {}));
    expect(m.open()).toBe(2);
    let idle = false;
    const waiting = m.idle().then(() => void (idle = true));
    await tick();
    expect(idle).toBe(false);
    expect(m.open()).toBe(1);
    release();
    await waiting;
    expect(m.open()).toBe(0);
  });

  it("send reads the count after the deferred work has ended, unless told not to wait", async () => {
    const { deps, settle } = await makeDeps();
    /** A stand-in app whose one route answers at once and defers work that makes `n` calls a little later. */
    const app = (n: number) => (d: Deps) => ({
      fetch: () => {
        deferOf(d)(
          (async () => {
            await new Promise((resolve) => setTimeout(resolve, 30));
            for (let i = 0; i < n; i++) await d.db.first("SELECT 1");
          })(),
        );
        return new Response("ok");
      },
    });
    // The default: the calls made after the answer are in the count.
    const waited = await send(deps, "GET", "/healthz", { app: app(3) });
    expect([waited.status, waited.text, waited.calls]).toEqual([200, "ok", 3]);
    // And they are held to the budget: a request that goes over it after its answer fails the test that sent it.
    await expect(send(deps, "GET", "/healthz", { app: app(SUBREQUEST_BUDGET + 1) })).rejects.toThrow(`over the call budget: GET /healthz made ${SUBREQUEST_BUDGET + 1} calls`);
    // Told not to wait, it counts what was made by the time the answer was read. The work is still tracked by the harness.
    const quick = await send(deps, "GET", "/healthz", { app: app(3), settle: false });
    expect(quick.calls).toBe(0);
    await settle();
  });
});
