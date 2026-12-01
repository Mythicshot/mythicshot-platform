// Uploads that already carry the Mythicshot stamp (Plan 7d, P1), on both targets: GET /api/v1/me
// says whether this workspace's uploads are to be stamped (`stamp_uploads`, the pages' own rule,
// src/credit.ts); a create of an image, a clip or a tour (new, chapter, replace) may say
// `stamped: true`, strictly a boolean; the item's details show it; and a page draws no second
// Mythicshot stamp over an item that carries one, while a workspace's own stamp and every page of
// an item without the flag stay as they were, byte for byte. One workspace never reads or sets
// another's flag. And a database migration 0038 has not reached. The migration itself is in
// test/node-migration-0038.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { CREDIT_LINE_SETTING, creditFor, creditOf } from "../src/credit.ts";
import { STAMPED_COLUMNS, isBeforeStamped } from "../src/stamped.ts";
import { sharePageHtml } from "../src/media-page.ts";
import { onlineItemFiles } from "../src/media.ts";
import { mediaOrigin } from "../src/hosts.ts";
import { PAGE_CACHE, STAMPED_PAGE_CACHE, contentSecurityPolicy, pageHtml, pageTour, snapshotStamped, tourFrameAncestors, type PageData } from "../src/page.ts";
import { hashToken, newId } from "../src/auth.ts";
import { VIEWER_CODE_MS } from "../src/viewers.ts";
import type { Deps } from "../src/ports.ts";
import { brandOf } from "../src/workspace-brand.ts";
import { restrictedSnapshot, type ServableTour } from "../src/restricted.ts";
import { stampHtml } from "../src/stamp.ts";
import { ORIGIN, fixtures, gif, jpeg, logoPng, png, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, withBilling } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 600_000 };
const T0 = Date.UTC(2026, 10, 30, 12);
const DAY = 86_400_000;
const DATA_BLOCK = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/;
const JSON_HEADERS = { "content-type": "application/json" };

/** The billing rows, as billing stores them. */
const TRIAL = "UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL, stripe_subscription_id = NULL, subscription_status = NULL WHERE id = ?";
const MONTHLY = "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly', subscription_plan_personal = NULL WHERE id = ?";
const PERSONAL = "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_P', stripe_subscription_id = 'sub_P', subscription_status = 'active', subscription_period_end = ?, subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?";
const LAPSED = "UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_L', stripe_subscription_id = 'sub_L', subscription_status = 'canceled', subscription_period_end = ?, subscription_ended_at = ?, subscription_plan = 'monthly' WHERE id = ?";
const EXEMPT = "UPDATE workspace SET billing_trial = 0 WHERE id = ?";

type Account = { workspaceId: string; userId: string; token: string };

async function site(opts: { billing?: boolean; creditLineOff?: boolean } = {}) {
  const { deps } = await makeDeps(opts.creditLineOff === true ? { creditLine: false } : undefined);
  deps.now = () => T0;
  if (opts.billing !== false) withBilling(deps, BILLING_ALL);
  await seedAccount(deps, { admin: true });
  const a = await seedAccount(deps);
  const b = await seedAccount(deps);
  if (opts.billing !== false) for (const w of [a, b]) await deps.db.run(TRIAL, [w.workspaceId]);
  return { deps, a, b };
}

const me = (deps: Deps, token: string) => send(deps, "GET", "/api/v1/me", { token });
const createMedia = (deps: Deps, token: string, body: unknown) => send(deps, "POST", "/api/v1/media", { token, body: JSON.stringify(body), headers: JSON_HEADERS });
const getMedia = (deps: Deps, token: string, id: string) => send(deps, "GET", `/api/v1/media/${id}`, { token });
const listMedia = (deps: Deps, token: string, kind: string) => send(deps, "GET", `/api/v1/media?kind=${kind}`, { token });
const tours = (deps: Deps, token: string) => send(deps, "GET", "/api/v1/tours", { token });
const chapters = (deps: Deps, token: string, tourId: string) => send(deps, "GET", `/api/v1/tours/${tourId}/chapters`, { token });
const publish = (deps: Deps, token: string, tourId: string) => send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token });
const pageOf = (deps: Deps, slug: string) => send(deps, "GET", `/t/${slug}`);
const dataOf = (r: Call): PageData => JSON.parse(DATA_BLOCK.exec(r.text)![1]);
/** The origin a shared item's page writes, from configuration only, as src/media-page.ts takes it. */
const originOf = (deps: Deps) => mediaOrigin({ hosts: deps.config.hosts ?? null, ...(typeof deps.config.siteHost === "string" ? { siteHost: deps.config.siteHost } : {}) });

const IMAGE = { kind: "image", content_type: "image/png", bytes: 3000, width: 400, height: 250 };
const CLIP = { kind: "clip", content_type: "image/gif", bytes: 3000, width: 400, height: 250, duration_ms: 2000 };

/** Creates, sends and commits an image or a clip with `extra` in the create's body; the create's answer, the item's id and its link id. */
async function shareWith(deps: Deps, token: string, spec: Json, extra: Json = {}): Promise<{ created: Call; id: string; link: string }> {
  const created = await createMedia(deps, token, { ...spec, ...extra });
  if (created.status !== 201) throw new Error(`create: ${created.status} ${created.text}`);
  const id = created.json.id as string;
  const file = spec.content_type === "image/png" ? png(spec.width, spec.height, spec.bytes, 3) : gif(spec.width, spec.height, spec.bytes, 3);
  const part = await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token, body: file as NonNullable<RequestInit["body"]> });
  if (part.status !== 204) throw new Error(`part: ${part.status} ${part.text}`);
  const done = await send(deps, "POST", `/api/v1/media/${id}/commit`, { token });
  if (done.status !== 200) throw new Error(`commit: ${done.status} ${done.text}`);
  return { created, id, link: done.json.link_id as string };
}

/** Creates an upload with `extra` in its body, sends every step (and the logo where one is taken), and commits; the create's and the commit's answers. */
async function uploadWith(deps: Deps, token: string, manifest: Json, target: Json, extra: Json = {}, fill = 0): Promise<{ created: Call; committed: Call }> {
  const created = await send(deps, "POST", "/api/v1/uploads", { token, body: JSON.stringify({ manifest, target, ...extra }), headers: JSON_HEADERS });
  if (created.status !== 201) throw new Error(`create: ${created.status} ${created.text}`);
  const id = created.json.upload_id as string;
  for (let i = 0; i < manifest.steps.length; i++) {
    const r = await send(deps, "PUT", `/api/v1/uploads/${id}/steps/${i + 1}`, { token, body: stepImage(manifest.steps[i], fill) as NonNullable<RequestInit["body"]> });
    if (r.status !== 204) throw new Error(`step ${i + 1}: ${r.status} ${r.text}`);
  }
  const logo = manifest.cover?.logo;
  if (logo && (target.kind === "new" || created.json.settings === true)) {
    const r = await send(deps, "PUT", `/api/v1/uploads/${id}/logo`, { token, body: (logo.endsWith(".png") ? logoPng() : jpeg(64, 64, 1000)) as NonNullable<RequestInit["body"]> });
    if (r.status !== 204) throw new Error(`logo: ${r.status} ${r.text}`);
  }
  const committed = await send(deps, "POST", `/api/v1/uploads/${id}/commit`, { token });
  if (committed.status !== 201) throw new Error(`commit: ${committed.status} ${committed.text}`);
  return { created, committed };
}

async function publishedSlug(deps: Deps, token: string, tourId: string): Promise<string> {
  const r = await publish(deps, token, tourId);
  if (r.status !== 200) throw new Error(`publish: ${r.status} ${r.text}`);
  return r.json.slug as string;
}

const tourRow = async (deps: Deps, token: string, tourId: string) => ((await tours(deps, token)).json.tours as Json[]).find((t) => t.id === tourId)!;

/** The workspace's own stamp, top right, as the Settings page stores it (its logo's row only: the pages never read the file). */
async function withOwnStamp(deps: Deps, workspaceId: string): Promise<void> {
  const hash = "ab".repeat(16);
  await deps.db.run(
    "UPDATE workspace SET brand_logo_key = ?, brand_logo_type = 'png', brand_logo_bytes = 100, brand_logo_width = 40, brand_logo_height = 20, brand_logo_hash = ?, brand_stamp = 1, brand_stamp_corner = 'tr' WHERE id = ?",
    [`brand/${workspaceId.toLowerCase()}/${hash}.png`, hash, workspaceId],
  );
}

const VIEWER = "ana@example.com";
const FIREFOX = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => x.toString(16).padStart(2, "0")).join("");
const viewerPost = (deps: Deps, path: string, code: string) =>
  send(deps, "POST", path, { origin: ORIGIN, headers: { ...JSON_HEADERS, origin: ORIGIN, "sec-fetch-site": "same-origin", "user-agent": FIREFOX }, body: JSON.stringify({ code }) });

/** A media viewer session for `email`, through the real completion; its Cookie header. */
async function mediaViewerFor(deps: Deps, email: string, path: string): Promise<string> {
  const code = "dpi_" + hex(20);
  await deps.db.run("INSERT INTO media_viewer_code (id, email, path, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", ["vcm_" + hex(12), email, path, await hashToken(code), deps.now(), deps.now() + VIEWER_CODE_MS]);
  const r = await viewerPost(deps, "/api/v1/media-view/complete", code);
  expect(r.status, r.text).toBe(200);
  return r.headers.getSetCookie()[0].split(";")[0];
}

/** A tours viewer session for `email`, through the real completion; its Cookie header. */
async function tourViewerFor(deps: Deps, email: string, slug: string): Promise<string> {
  const code = "dpv_" + hex(20);
  await deps.db.run("INSERT INTO viewer_code (id, email, slug, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", [newId("vco"), email, slug, await hashToken(code), deps.now(), deps.now() + VIEWER_CODE_MS]);
  const r = await viewerPost(deps, "/api/v1/view/complete", code);
  expect(r.status, r.text).toBe(200);
  return r.headers.getSetCookie()[0].split(";")[0];
}

/** Starts a replace of the chapter with one SHA-256 per step of `fill`'s pictures and `extra`; its answer. The upload is cancelled again. */
async function replaceAsk(deps: Deps, token: string, at: { tour_id: string; chapter_id: string }, fill: number, extra: Json): Promise<Call> {
  const m = fixtures.v2 as Json;
  const sha256 = await Promise.all((m.steps as Json[]).map((st) => sha256Hex(stepImage(st, fill))));
  const r = await send(deps, "POST", "/api/v1/uploads", { token, body: JSON.stringify({ manifest: m, target: { kind: "replace", ...at }, sha256, ...extra }), headers: JSON_HEADERS });
  expect(r.status, r.text).toBe(201);
  expect((await send(deps, "DELETE", `/api/v1/uploads/${r.json.upload_id}`, { token })).status).toBe(204);
  return r;
}

describe("GET /api/v1/me: stamp_uploads", () => {
  it("is true exactly when the workspace's pages show the Mythicshot stamp: a trial, never a subscriber, an exempt or a lapsed workspace", SLOW, async () => {
    const { deps, a } = await site();
    const image = await shareWith(deps, a.token, IMAGE);
    for (const [what, sql, params] of [
      ["trial", TRIAL, [a.workspaceId]],
      ["monthly", MONTHLY, [T0 + 30 * DAY, a.workspaceId]],
      ["personal", PERSONAL, [T0 + 30 * DAY, a.workspaceId]],
      ["lapsed", LAPSED, [T0 - DAY, T0 - DAY, a.workspaceId]],
      ["exempt", EXEMPT, [a.workspaceId]],
    ] as const) {
      // Each row from a clean trial, then the change.
      await deps.db.run("UPDATE workspace SET created_at = ?, billing_trial = 1, stripe_customer_id = NULL, stripe_subscription_id = NULL, subscription_status = NULL, subscription_period_end = NULL, subscription_ended_at = NULL, subscription_plan = NULL, subscription_plan_personal = NULL WHERE id = ?", [T0, a.workspaceId]);
      await deps.db.run(sql, [...params]);
      const answer = await me(deps, a.token);
      const page = await send(deps, "GET", `/i/${image.link}`);
      expect([answer.status, page.status], what).toEqual([200, 200]);
      // The one rule: the answer is what the image's page draws today.
      expect(answer.json.stamp_uploads, what).toBe(page.text.includes(stampHtml()));
      expect(answer.json.stamp_uploads, what).toBe(what === "trial");
    }
  });

  it("answers the rest as before, and a site without billing answers what the rule gives (no stamp); the site's credit-line setting changes nothing", SLOW, async () => {
    const plain = await site({ billing: false });
    const r = await me(plain.deps, plain.a.token);
    expect(r.json).toEqual({ workspace: expect.any(String), workspace_id: plain.a.workspaceId, account_id: plain.a.userId, version: expect.any(String), stamp_uploads: false });
    expect(r.json.stamp_uploads).toBe(creditOf(plain.deps.config, 1).stamp);
    const off = await site({ creditLineOff: true });
    expect(CREDIT_LINE_SETTING).toBe("CREDIT_LINE");
    expect((await me(off.deps, off.a.token)).json.stamp_uploads).toBe(true);
  });

  it("is the caller's own workspace's alone", SLOW, async () => {
    const { deps, a, b } = await site();
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, b.workspaceId]);
    expect([(await me(deps, a.token)).json.stamp_uploads, (await me(deps, b.token)).json.stamp_uploads]).toEqual([true, false]);
    await deps.db.run(TRIAL, [b.workspaceId]);
    await deps.db.run("UPDATE workspace SET stripe_customer_id = NULL WHERE id = ?", [b.workspaceId]);
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    expect([(await me(deps, a.token)).json.stamp_uploads, (await me(deps, b.token)).json.stamp_uploads]).toEqual([false, true]);
  });
});

describe("creditFor", () => {
  it("leaves the credit as it is for an item without the flag, and takes only the trial stamp away for one with it", () => {
    for (const line of [false, true])
      for (const stamp of [false, true]) {
        const c = { line, stamp };
        expect(creditFor(c, false)).toBe(c);
        expect(creditFor(c, true)).toEqual({ line, stamp: false });
      }
  });

  it("reads the flag off a snapshot only when it is exactly true", () => {
    expect(snapshotStamped({ stamped: true })).toBe(true);
    for (const v of [{}, { stamped: false }, { stamped: 1 }, { stamped: "true" }, null, [], "x", { chapters: [{ stamped: true }] }]) expect(snapshotStamped(v), JSON.stringify(v)).toBe(false);
    expect(STAMPED_COLUMNS).toEqual(["stamped"]);
    for (const m of ["no such column: m.stamped", "no such column: stamped", "D1_ERROR: no such column: c.stamped at offset 40: SQLITE_ERROR", "table media has no column named stamped", "D1_ERROR: table upload has no column named stamped: SQLITE_ERROR"]) expect(isBeforeStamped(new Error(m)), m).toBe(true);
    for (const m of ["no such column: unstamped", "no such column: m.stamped_at", "no such table: media", "table media has no column named stampedx"]) expect(isBeforeStamped(new Error(m)), m).toBe(false);
  });
});

describe("images and clips", () => {
  it("take stamped: true or false on create, default false, show it in their details and the list, and echo it only when it was sent", SLOW, async () => {
    const { deps, a } = await site();
    const plain = await shareWith(deps, a.token, IMAGE);
    const marked = await shareWith(deps, a.token, IMAGE, { stamped: true });
    const clean = await shareWith(deps, a.token, CLIP, { stamped: false });
    const clip = await shareWith(deps, a.token, CLIP, { stamped: true });
    expect(Object.keys(plain.created.json)).toEqual(["id", "parts", "part_bytes"]);
    expect(marked.created.json).toEqual({ id: marked.id, parts: 1, part_bytes: expect.any(Number), stamped: true });
    expect(clean.created.json).toEqual({ id: clean.id, parts: 1, part_bytes: expect.any(Number), stamped: false });
    for (const [item, want] of [[plain, false], [marked, true], [clean, false], [clip, true]] as const) {
      const got = await getMedia(deps, a.token, item.id);
      expect([got.status, got.json.stamped], item.id).toEqual([200, want]);
    }
    const images = (await listMedia(deps, a.token, "image")).json.items as Json[];
    expect(Object.fromEntries(images.map((i) => [i.id, i.stamped]))).toEqual({ [plain.id]: false, [marked.id]: true });
    const clips = (await listMedia(deps, a.token, "clip")).json.items as Json[];
    expect(Object.fromEntries(clips.map((i) => [i.id, i.stamped]))).toEqual({ [clean.id]: false, [clip.id]: true });
  });

  it("refuse anything but a real boolean, and nothing is made", SLOW, async () => {
    const { deps, a } = await site();
    for (const v of [null, 1, 0, "true", "false", [], {}, [true]]) {
      const r = await createMedia(deps, a.token, { ...IMAGE, stamped: v });
      expect([r.status, r.json.error, r.json.detail], JSON.stringify(v)).toEqual([400, "bad_request", "stamped must be true or false"]);
    }
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))!.n).toBe(0);
  });

  it("a trial's page draws no second stamp over an item that carries one; every other page is the page of before, byte for byte", SLOW, async () => {
    const { deps, a } = await site();
    const plain = await shareWith(deps, a.token, IMAGE);
    const marked = await shareWith(deps, a.token, IMAGE, { stamped: true });
    const clip = await shareWith(deps, a.token, CLIP, { stamped: true });
    const before = async (link: string) => {
      const item = (await onlineItemFiles(deps, link))!;
      return sharePageHtml({ ...item, link }, originOf(deps), undefined, creditOf(deps.config, item.credit), brandOf(item.brand));
    };
    const plainPage = await send(deps, "GET", `/i/${plain.link}`);
    // Without the flag: the stamp, and exactly the page the rule drew before.
    expect(plainPage.text).toContain(stampHtml());
    expect(plainPage.text).toBe(await before(plain.link));
    for (const [letter, item] of [["i", marked], ["r", clip]] as const) {
      const page = await send(deps, "GET", `/${letter}/${item.link}`);
      expect(page.status).toBe(200);
      expect(page.text).not.toContain('class="ms-trial"');
      expect(page.text).not.toContain("/s/stamp.css");
      // The credit line stays: only the stamp goes.
      expect(page.text).toContain('<footer class="foot">');
      const files = (await onlineItemFiles(deps, item.link))!;
      expect(page.text).toBe(sharePageHtml({ ...files, link: item.link }, originOf(deps), undefined, { line: true, stamp: false }, brandOf(files.brand)));
    }
    // A subscriber's pages draw no trial stamp, flag or not, and are as before.
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    for (const item of [plain, marked]) expect((await send(deps, "GET", `/i/${item.link}`)).text).toBe(await before(item.link));
  });

  it("after an upgrade, an item that carries the flag gets no stamp at all, not even the workspace's own; a clean item has its own stamp as before", SLOW, async () => {
    const { deps, a } = await site();
    // Made on the trial: the flag is stored.
    const marked = await shareWith(deps, a.token, IMAGE, { stamped: true });
    const clean = await shareWith(deps, a.token, IMAGE);
    const markedTour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    const cleanTour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, {}, 1);
    const markedSlug = await publishedSlug(deps, a.token, markedTour.committed.json.tour_id);
    const cleanSlug = await publishedSlug(deps, a.token, cleanTour.committed.json.tour_id);
    // Then the workspace subscribes and shows its own stamp.
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    await withOwnStamp(deps, a.workspaceId);
    expect((await getMedia(deps, a.token, marked.id)).json.stamped).toBe(true);
    const cleanPage = await send(deps, "GET", `/i/${clean.link}`);
    expect(cleanPage.text).toContain("ms-own ms-tr");
    const files = (await onlineItemFiles(deps, clean.link))!;
    expect(cleanPage.text).toBe(sharePageHtml({ ...files, link: clean.link }, originOf(deps), undefined, creditOf(deps.config, files.credit), brandOf(files.brand)));
    const markedPage = await send(deps, "GET", `/i/${marked.link}`);
    expect(markedPage.text).not.toContain('class="ms-trial"');
    expect(markedPage.text).not.toContain("/s/stamp.css");
    expect(markedPage.text).not.toContain("/s/stamp.js");
    // Everything else as before: the brand's logo in the header and the credit line.
    const markedFiles = (await onlineItemFiles(deps, marked.link))!;
    const brand = brandOf(markedFiles.brand)!;
    expect(brand.stamp).toBe("tr");
    expect(markedPage.text).toBe(sharePageHtml({ ...markedFiles, link: marked.link }, originOf(deps), undefined, creditOf(deps.config, markedFiles.credit), { ...brand, stamp: null }));
    // The tours: the own stamp over the clean one only; the logo stays on both.
    expect(dataOf(await pageOf(deps, cleanSlug)).own).toMatchObject({ corner: "tr" });
    const tourPage = dataOf(await pageOf(deps, markedSlug));
    expect([tourPage.own, tourPage.stamp]).toEqual([undefined, undefined]);
    expect(tourPage.brand).toBeDefined();
  });

  it("is stored only while the workspace's pages show the trial stamp, and the answer says what was stored; each workspace by its own plan", SLOW, async () => {
    const { deps, a, b } = await site();
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, b.workspaceId]);
    const onTrial = await shareWith(deps, a.token, IMAGE, { stamped: true });
    const subscribed = await shareWith(deps, b.token, IMAGE, { stamped: true });
    expect([onTrial.created.json.stamped, subscribed.created.json.stamped]).toEqual([true, false]);
    expect([(await getMedia(deps, a.token, onTrial.id)).json.stamped, (await getMedia(deps, b.token, subscribed.id)).json.stamped]).toEqual([true, false]);
    const trialTour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    const paidTour = await uploadWith(deps, b.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true }, 1);
    expect([trialTour.created.json.stamped, paidTour.created.json.stamped]).toEqual([true, false]);
    expect([(await tourRow(deps, a.token, trialTour.committed.json.tour_id)).stamped, (await tourRow(deps, b.token, paidTour.committed.json.tour_id)).stamped]).toEqual([true, false]);
    // The same the other way round: the check reads the creating workspace's own plan, never another's.
    await deps.db.run(TRIAL, [b.workspaceId]);
    await deps.db.run("UPDATE workspace SET stripe_customer_id = NULL WHERE id = ?", [b.workspaceId]);
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, a.workspaceId]);
    expect([(await shareWith(deps, a.token, IMAGE, { stamped: true })).created.json.stamped, (await shareWith(deps, b.token, IMAGE, { stamped: true })).created.json.stamped]).toEqual([false, true]);
    // Stated with who may view it (the batch path) too.
    const withAccess = await createMedia(deps, b.token, { ...IMAGE, stamped: true, access: "me" });
    expect(withAccess.json).toMatchObject({ access: "me", stamped: true });
    const paidAccess = await createMedia(deps, a.token, { ...IMAGE, stamped: true, access: "me" });
    expect(paidAccess.json).toMatchObject({ access: "me", stamped: false });
    // A site without billing never stores it.
    const plain = await site({ billing: false });
    const free = await shareWith(plain.deps, plain.a.token, IMAGE, { stamped: true });
    expect([free.created.json.stamped, (await getMedia(plain.deps, plain.a.token, free.id)).json.stamped]).toEqual([false, false]);
  });

  it("a flagged trial page has the cache and the policy of a page without a stamp", SLOW, async () => {
    const { deps, a, b } = await site();
    await deps.db.run(MONTHLY, [T0 + 30 * DAY, b.workspaceId]);
    const marked = await shareWith(deps, a.token, IMAGE, { stamped: true });
    const paid = await shareWith(deps, b.token, IMAGE);
    const clean = await shareWith(deps, a.token, IMAGE);
    const head = (r: Call) => [r.headers.get("cache-control"), r.headers.get("content-security-policy")];
    const m = await send(deps, "GET", `/i/${marked.link}`);
    expect(m.status).toBe(200);
    expect(head(m)).toEqual(head(await send(deps, "GET", `/i/${paid.link}`)));
    expect(head(m)).toEqual(head(await send(deps, "GET", `/i/${clean.link}`)));
    const markedTour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    const cleanTour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, {}, 1);
    const t = await pageOf(deps, await publishedSlug(deps, a.token, markedTour.committed.json.tour_id));
    const c = await pageOf(deps, await publishedSlug(deps, a.token, cleanTour.committed.json.tour_id));
    expect(head(t)).toEqual([PAGE_CACHE, contentSecurityPolicy(deps.config.publicImageBase, false, tourFrameAncestors(deps.config))]);
    expect(head(c)).toEqual([STAMPED_PAGE_CACHE, contentSecurityPolicy(deps.config.publicImageBase, true, tourFrameAncestors(deps.config))]);
  });

  it("a restricted item through its page: no stamp over a flagged one, the trial stamp over a clean one", SLOW, async () => {
    const { deps, a } = await site();
    const marked = await createMedia(deps, a.token, { ...IMAGE, stamped: true, access: "people", viewers: [VIEWER] });
    const clean = await createMedia(deps, a.token, { ...IMAGE, access: "people", viewers: [VIEWER] });
    const links: string[] = [];
    for (const made of [marked, clean]) {
      expect(made.status, made.text).toBe(201);
      expect((await send(deps, "PUT", `/api/v1/media/${made.json.id}/parts/0`, { token: a.token, body: png(400, 250, 3000, 3) as NonNullable<RequestInit["body"]> })).status).toBe(204);
      links.push((await send(deps, "POST", `/api/v1/media/${made.json.id}/commit`, { token: a.token })).json.link_id);
    }
    const cookie = await mediaViewerFor(deps, VIEWER, `/i/${links[0]}`);
    const m = await send(deps, "GET", `/i/${links[0]}`, { headers: { cookie } });
    const c = await send(deps, "GET", `/i/${links[1]}`, { headers: { cookie } });
    expect([m.status, c.status], m.text.slice(0, 200)).toEqual([200, 200]);
    expect(m.text).not.toContain('class="ms-trial"');
    expect(c.text).toContain(stampHtml());
  });
});

describe("tours", () => {
  it("a new tour takes stamped on its create; its chapters, the list and the live page follow it; only a real boolean", SLOW, async () => {
    const { deps, a } = await site();
    const marked = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    const plain = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, {}, 1);
    expect(marked.created.json).toEqual({ upload_id: expect.any(String), steps: 3, stamped: true });
    expect(Object.keys(plain.created.json)).toEqual(["upload_id", "steps"]);
    const mt = marked.committed.json.tour_id as string;
    const pt = plain.committed.json.tour_id as string;
    expect([(await tourRow(deps, a.token, mt)).stamped, (await tourRow(deps, a.token, pt)).stamped]).toEqual([true, false]);
    expect(((await chapters(deps, a.token, mt)).json.chapters as Json[]).map((c) => c.stamped)).toEqual([true]);
    expect(((await chapters(deps, a.token, pt)).json.chapters as Json[]).map((c) => c.stamped)).toEqual([false]);

    const markedPage = await pageOf(deps, await publishedSlug(deps, a.token, mt));
    const plainPage = await pageOf(deps, await publishedSlug(deps, a.token, pt));
    expect(dataOf(plainPage).stamp).toBe(true);
    expect(dataOf(markedPage).stamp).toBeUndefined();
    // The page of a tour without the flag is the page the rule drew before, byte for byte.
    const row = (await deps.db.first<{ data: string; credit: number }>("SELECT s.data, 1 AS credit FROM snapshot s WHERE s.tour_id = ?", [pt]))!;
    expect(plainPage.text).toBe(pageHtml(pageTour(JSON.parse(row.data)), deps.config.publicImageBase, {}, { line: true, stamp: true }, null));
    // The flagged tour's page: the same, without the trial stamp; the snapshot's flag never reaches the page.
    const flagged = (await deps.db.first<{ data: string }>("SELECT data FROM snapshot WHERE tour_id = ?", [mt]))!;
    expect(JSON.parse(flagged.data).stamped).toBe(true);
    expect(JSON.parse(row.data)).not.toHaveProperty("stamped");
    expect(markedPage.text).toBe(pageHtml(pageTour(JSON.parse(flagged.data)), deps.config.publicImageBase, {}, { line: true, stamp: false }, null));
    expect(markedPage.text).not.toContain('"stamped"');

    for (const v of [null, 1, "true", {}]) {
      const r = await send(deps, "POST", "/api/v1/uploads", { token: a.token, body: JSON.stringify({ manifest: fixtures.v2, target: { kind: "new" }, stamped: v }), headers: JSON_HEADERS });
      expect([r.status, r.json.error, r.json.detail], JSON.stringify(v)).toEqual([400, "bad_request", "stamped must be true or false"]);
    }
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM upload"))!.n).toBe(0);
  });

  it("a replace sets the chapter's flag to what it sends (absent is false), and the live page changes only at the next publish", SLOW, async () => {
    const { deps, a } = await site();
    const made = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    const tourId = made.committed.json.tour_id as string;
    const chapterId = made.committed.json.chapter_id as string;
    const slug = await publishedSlug(deps, a.token, tourId);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBeUndefined();

    // Clean pictures over the stamped ones: the flag is cleared.
    await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "replace", tour_id: tourId, chapter_id: chapterId }, {}, 2);
    expect((await tourRow(deps, a.token, tourId)).stamped).toBe(false);
    expect(((await chapters(deps, a.token, tourId)).json.chapters as Json[]).map((c) => c.stamped)).toEqual([false]);
    // Still the stamped pictures live: no second stamp until the clean ones are published.
    expect(dataOf(await pageOf(deps, slug)).stamp).toBeUndefined();
    await publishedSlug(deps, a.token, tourId);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBe(true);

    // Stamped pictures again, said so: set, and live at the publish.
    const back = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "replace", tour_id: tourId, chapter_id: chapterId }, { stamped: true }, 3);
    expect(back.created.json.stamped).toBe(true);
    expect((await tourRow(deps, a.token, tourId)).stamped).toBe(true);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBe(true);
    await publishedSlug(deps, a.token, tourId);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBeUndefined();

    // And stamped: false said outright clears it too.
    await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "replace", tour_id: tourId, chapter_id: chapterId }, { stamped: false }, 4);
    expect((await tourRow(deps, a.token, tourId)).stamped).toBe(false);
  });

  it("a tour is stamped only while every chapter is: a clean chapter added to a stamped tour brings the stamp back", SLOW, async () => {
    const { deps, a } = await site();
    const made = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    const tourId = made.committed.json.tour_id as string;
    await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "chapter", tour_id: tourId }, { stamped: true }, 1);
    expect((await tourRow(deps, a.token, tourId)).stamped).toBe(true);
    await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "chapter", tour_id: tourId }, {}, 2);
    expect((await tourRow(deps, a.token, tourId)).stamped).toBe(false);
    expect(((await chapters(deps, a.token, tourId)).json.chapters as Json[]).map((c) => c.stamped)).toEqual([true, true, false]);
    const slug = await publishedSlug(deps, a.token, tourId);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBe(true);
  });
});

describe("a replace reuses no picture across the flag", () => {
  it("a replace whose flag differs from the chapter's reuses none of its pictures, in both directions; one with the same flag reuses them", SLOW, async () => {
    const { deps, a } = await site();
    const marked = (await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true }, 5)).committed.json;
    const clean = (await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, {}, 6)).committed.json;
    const all = (fixtures.v2 as Json).steps.map((_: unknown, i: number) => i + 1);
    // Stamped chapter: a clean replace of the very same bytes reuses nothing; a stamped one reuses them all.
    expect((await replaceAsk(deps, a.token, marked, 5, {})).json.have).toEqual([]);
    expect((await replaceAsk(deps, a.token, marked, 5, { stamped: false })).json.have).toEqual([]);
    expect((await replaceAsk(deps, a.token, marked, 5, { stamped: true })).json.have).toEqual(all);
    // Clean chapter: a stamped replace reuses nothing; a clean one reuses them all.
    expect((await replaceAsk(deps, a.token, clean, 6, { stamped: true })).json.have).toEqual([]);
    expect((await replaceAsk(deps, a.token, clean, 6, {})).json.have).toEqual(all);
  });
});

describe("chapters removed", () => {
  it("removing the clean chapter of a mixed tour, then publishing, draws no stamp", SLOW, async () => {
    const { deps, a } = await site();
    const first = (await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true })).committed.json;
    const second = (await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "chapter", tour_id: first.tour_id }, {}, 1)).committed.json;
    const slug = await publishedSlug(deps, a.token, first.tour_id);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBe(true);
    const list = (await chapters(deps, a.token, first.tour_id)).json;
    const changed = await send(deps, "PUT", `/api/v1/tours/${first.tour_id}/chapters`, { token: a.token, headers: JSON_HEADERS, body: JSON.stringify({ revision: list.revision, chapters: [first.chapter_id] }) });
    expect(changed.status, changed.text).toBe(200);
    expect(changed.json.chapters.map((c: Json) => c.id)).toEqual([first.chapter_id]);
    expect(second.chapter_id).not.toBe(first.chapter_id);
    expect((await tourRow(deps, a.token, first.tour_id)).stamped).toBe(true);
    // Live only at the publish.
    expect(dataOf(await pageOf(deps, slug)).stamp).toBe(true);
    await publishedSlug(deps, a.token, first.tour_id);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBeUndefined();
  });
});

describe("a restricted tour through its page", () => {
  it("draws no stamp over a flagged tour and the trial stamp over a clean one", SLOW, async () => {
    const { deps, a } = await site();
    const slugs: string[] = [];
    for (const [extra, fill] of [[{ stamped: true }, 0], [{}, 1]] as const) {
      const t = (await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, extra, fill)).committed.json;
      const r = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/publish`, { token: a.token, headers: JSON_HEADERS, body: JSON.stringify({ access: "people", viewers: [VIEWER], pad: "x".repeat(1100) }) });
      expect(r.status, r.text).toBe(200);
      slugs.push(r.json.slug);
    }
    // Not public: the page without a viewer's cookie shows no tour.
    expect(DATA_BLOCK.test((await pageOf(deps, slugs[0])).text)).toBe(false);
    const cookie = await tourViewerFor(deps, VIEWER, slugs[0]);
    const m = await send(deps, "GET", `/t/${slugs[0]}`, { headers: { cookie } });
    const c = await send(deps, "GET", `/t/${slugs[1]}`, { headers: { cookie } });
    expect([m.status, c.status], m.text.slice(0, 300)).toEqual([200, 200]);
    expect(dataOf(m).stamp).toBeUndefined();
    expect(dataOf(c).stamp).toBe(true);
  });
});

describe("a restricted tour's page", () => {
  it("reads the flag from the same snapshot text as its page, so it draws no second stamp over stamped pictures", SLOW, async () => {
    const { deps, a } = await site();
    for (const [extra, want] of [[{ stamped: true }, true], [{}, false]] as const) {
      const made = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, extra);
      await publishedSlug(deps, a.token, made.committed.json.tour_id);
      // The live text as a restricted tour holds it: the same snapshot, its pictures under v/ names.
      const snap = JSON.parse((await deps.db.first<{ data: string }>("SELECT data FROM snapshot WHERE tour_id = ?", [made.committed.json.tour_id]))!.data);
      const pictures = new Map<string, { key: string; contentType: "image/png" }>();
      for (const ch of snap.chapters) for (const st of ch.steps) {
        const name = (st.image as string).slice(2);
        st.image = `v/${name}`;
        pictures.set(name, { key: `v/${name}`, contentType: "image/png" });
      }
      const tour = { data: JSON.stringify(snap), pictures } as unknown as ServableTour;
      const { page, stamped } = restrictedSnapshot(tour);
      expect(stamped).toBe(want);
      expect(page).toEqual(pageTour(snap));
      expect(JSON.stringify(page)).not.toContain("stamped");
    }
  });
});

describe("one workspace never reads or sets another's flag", () => {
  it("a replace, a read and a list of another workspace's items find nothing and change nothing", SLOW, async () => {
    const { deps, a, b } = await site();
    const tour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" });
    const tourId = tour.committed.json.tour_id as string;
    const chapterId = tour.committed.json.chapter_id as string;
    const image = await shareWith(deps, a.token, IMAGE);
    const stampedImage = await shareWith(deps, a.token, IMAGE, { stamped: true });

    // B tries to set A's tour's flag with a replace naming it: no such tour, and nothing written.
    const r = await send(deps, "POST", "/api/v1/uploads", { token: b.token, body: JSON.stringify({ manifest: fixtures.v2, target: { kind: "replace", tour_id: tourId, chapter_id: chapterId }, stamped: true }), headers: JSON_HEADERS });
    expect([r.status, r.json.error]).toEqual([404, "not_found"]);
    const c = await send(deps, "POST", "/api/v1/uploads", { token: b.token, body: JSON.stringify({ manifest: fixtures.v2, target: { kind: "chapter", tour_id: tourId }, stamped: true }), headers: JSON_HEADERS });
    expect([c.status, c.json.error]).toEqual([404, "not_found"]);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM upload"))!.n).toBe(0);
    expect(await deps.db.all("SELECT id, stamped FROM chapter WHERE tour_id = ?", [tourId])).toEqual([{ id: chapterId, stamped: 0 }]);
    expect((await chapters(deps, b.token, tourId)).status).toBe(404);
    expect(((await tours(deps, b.token)).json.tours as Json[]).length).toBe(0);

    // B reads neither of A's items, and its list holds only its own, whose flag is its own.
    for (const item of [image, stampedImage]) expect((await getMedia(deps, b.token, item.id)).status).toBe(404);
    const own = await shareWith(deps, b.token, IMAGE, { stamped: true });
    expect(((await listMedia(deps, b.token, "image")).json.items as Json[]).map((i) => [i.id, i.stamped])).toEqual([[own.id, true]]);
    // B's flagged item changes nothing of A's: A's unflagged image still has its stamp drawn.
    expect((await send(deps, "GET", `/i/${image.link}`)).text).toContain(stampHtml());
    expect((await getMedia(deps, a.token, image.id)).json.stamped).toBe(false);
    expect(await deps.db.all("SELECT workspace_id, stamped FROM media ORDER BY stamped, workspace_id")).toEqual(
      [{ workspace_id: a.workspaceId, stamped: 0 }, ...[a.workspaceId, b.workspaceId].sort().map((w) => ({ workspace_id: w, stamped: 1 }))],
    );
  });
});

describe("a database migration 0038 has not reached", () => {
  it("takes the field and stores nothing of it, answers false everywhere, draws the stamp as before, and goes on after the migration", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0038");
    const { deps } = before;
    deps.now = () => T0;
    withBilling(deps, BILLING_ALL);
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    await deps.db.run(TRIAL, [a.workspaceId]);
    expect((await me(deps, a.token)).json.stamp_uploads).toBe(true);
    const image = await shareWith(deps, a.token, IMAGE, { stamped: true });
    expect(image.created.json.stamped).toBe(false);
    expect((await getMedia(deps, a.token, image.id)).json.stamped).toBe(false);
    expect((await send(deps, "GET", `/i/${image.link}`)).text).toContain(stampHtml());
    const tour = await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "new" }, { stamped: true });
    expect(tour.created.json.stamped).toBe(false);
    const tourId = tour.committed.json.tour_id as string;
    expect((await tourRow(deps, a.token, tourId)).stamped).toBe(false);
    expect(((await chapters(deps, a.token, tourId)).json.chapters as Json[]).map((c) => c.stamped)).toEqual([false]);
    const slug = await publishedSlug(deps, a.token, tourId);
    expect(dataOf(await pageOf(deps, slug)).stamp).toBe(true);
    await uploadWith(deps, a.token, fixtures.v2 as Json, { kind: "replace", tour_id: tourId, chapter_id: tour.committed.json.chapter_id }, { stamped: true }, 1);

    expect(await before.migrate()).toEqual(["0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    const after = await shareWith(deps, a.token, IMAGE, { stamped: true });
    expect((await getMedia(deps, a.token, after.id)).json.stamped).toBe(true);
    expect((await getMedia(deps, a.token, image.id)).json.stamped).toBe(false);
    expect((await send(deps, "GET", `/i/${after.link}`)).text).not.toContain('class="ms-trial"');
  });
});
