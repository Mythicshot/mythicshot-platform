// A plan given for free (migration 0050) on the PUBLIC pages, on both targets: a workspace's tour page,
// image page and clip page, and what /api/v1/me tells the app about stamping uploads. While the plan
// lasts the pages are those of a subscriber of that plan: Essentials has no trial stamp, may switch the
// credit line off, shows its own logo and its own stamp; Personal has no stamp, always the credit line,
// no own brand. The moment its end passes, with no write, the next view follows the rules of what the
// workspace is then: its trial while the trial has days left, else a cancelled subscription (no stamp,
// the credit line always, no own brand, its links up 30 days and then down). A real subscription under a
// free plan wins. The pages' clock is the request's: nothing is stored when the plan ends.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { newId, newLinkId } from "../src/auth.ts";
import { DAY } from "../src/billing-rules.ts";
import { CREDIT_LINE, PAGE_CACHE, STAMPED_PAGE_CACHE, type PageData } from "../src/page.ts";
import type { Deps } from "../src/ports.ts";
import { stampHtml } from "../src/stamp.ts";
import { BRAND_LOGO_PATH, BRAND_PATH, BRAND_STAMP_PATH } from "../src/workspace-brand.ts";
import { fixtures, gif, png, send, uploadTour, type Call, type Json } from "./bundle.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";

const SLOW = { timeout: 600_000 };
const T0 = Date.UTC(2027, 1, 1, 12);
const DATA_BLOCK = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/;
const LINK = "https://www.example.com/start";
const FOOT_TEXT = `${CREDIT_LINE.before}`;

type Session = { headers: Record<string, string> };

/** A site with billing (every plan on sale), one account on its trial, with a published tour, an image and a clip, and a clock set by the test. */
async function site() {
  const { deps } = await makeDeps();
  let now = T0;
  deps.now = () => now;
  withBilling(deps, BILLING_ALL);
  await seedAccount(deps, { admin: true });
  const a = await seedAccount(deps);
  // A trial, as billing stores it, with 20 days left.
  await deps.db.run("UPDATE workspace SET billing_trial = 1, storage_allowance_bytes = NULL, stripe_subscription_id = NULL, subscription_status = NULL, trial_ends_at = ? WHERE id = ?", [T0 + 20 * DAY, a.workspaceId]);
  const t = await uploadTour(deps, a.token, fixtures.v2 as Json);
  const pub = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/publish`, { token: a.token });
  if (pub.status !== 200) throw new Error(`publish: ${pub.status} ${pub.text}`);
  const image = await itemOf(deps, a.workspaceId, "image");
  const clip = await itemOf(deps, a.workspaceId, "clip");
  return { deps, a, sa: await sessionOf(deps, a.userId), slug: pub.json.slug as string, image: `/i/${image}`, clip: `/r/${clip}`, at: (ms: number) => (now = ms) };
}
type Site = Awaited<ReturnType<typeof site>>;

async function itemOf(deps: Deps, workspaceId: string, kind: "image" | "clip"): Promise<string> {
  const id = newId("med");
  const link = newLinkId();
  const file = kind === "image" ? png(400, 250, 3000, 7) : gif(400, 250, 3000, 7);
  const type = kind === "image" ? "image/png" : "image/gif";
  const claim = newId("med").slice(4);
  await deps.db.run(
    "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, ?, ?, ?, 1, 400, 250, ?, 'Granted', 'online', ?, ?)",
    [id, workspaceId, link, kind, type, file.length, kind === "clip" ? 2000 : null, T0 - 2, T0 - 1],
  );
  await deps.db.run("INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, ?, ?, ?, 1)", [id, claim, file.length, T0 - 2, T0 - 2]);
  await deps.drafts.put(`m/${id}/part-000.${claim}`, file, { contentType: type, cacheControl: "no-store" });
  return link;
}

const json = (s: Session) => ({ ...s.headers, "content-type": "application/json" });
const grant = (s: Site, plan: "essentials" | "personal" | null, until: number | null) =>
  s.deps.db.run("UPDATE workspace SET granted_plan = ?, granted_until = ?, granted_at = ? WHERE id = ?", [plan, plan === null ? null : until, plan === null ? null : T0 - DAY, s.a.workspaceId]);

/** The workspace's brand as a workspace with a brand sets it: a logo with a link, the own stamp on, and the credit line switched off. */
async function brandUp(s: Site) {
  expect((await send(s.deps, "PUT", BRAND_LOGO_PATH, { headers: { ...s.sa.headers, "content-type": "application/octet-stream" }, body: png(300, 60, 3000) })).status).toBe(200);
  expect((await send(s.deps, "PUT", BRAND_PATH, { headers: json(s.sa), body: JSON.stringify({ link: LINK, colour_mode: "own", colour: null }) })).status).toBe(200);
  expect((await send(s.deps, "PUT", BRAND_STAMP_PATH, { headers: json(s.sa), body: JSON.stringify({ stamp: true, corner: "bl" }) })).status).toBe(200);
  await s.deps.db.run("UPDATE workspace SET credit_line_off = 1 WHERE id = ?", [s.a.workspaceId]);
}

/** What one view of each page shows: the trial stamp, the own stamp, the own logo, the credit line; and the tour page's cache rule. */
type Seen = { stamp: boolean; own: boolean; logo: boolean; line: boolean };
async function tourSeen(s: Site): Promise<Seen & { status: number; cache: string | null }> {
  const r = await send(s.deps, "GET", `/t/${s.slug}`);
  if (r.status !== 200) return { status: r.status, cache: r.headers.get("cache-control"), stamp: false, own: false, logo: false, line: false };
  const data = JSON.parse(DATA_BLOCK.exec(r.text)![1]!) as PageData;
  return { status: r.status, cache: r.headers.get("cache-control"), stamp: data.stamp === true, own: data.own !== undefined, logo: data.brand !== undefined, line: r.text.includes(FOOT_TEXT) };
}
async function itemSeen(s: Site, path: string): Promise<Seen & { status: number }> {
  const r: Call = await send(s.deps, "GET", path);
  if (r.status !== 200) return { status: r.status, stamp: false, own: false, logo: false, line: false };
  return { status: r.status, stamp: r.text.includes(stampHtml()), own: r.text.includes("ms-own"), logo: /<span class="brand"><img|class="brand"[^>]*><img/.test(r.text) || r.text.includes("/s/logo/"), line: r.text.includes('class="foot"') };
}
async function stampUploads(s: Site): Promise<unknown> {
  return (await send(s.deps, "GET", "/api/v1/me", { token: s.a.token })).json.stamp_uploads;
}

const ESSENTIALS: Seen = { stamp: false, own: true, logo: true, line: false };
const PERSONAL: Seen = { stamp: false, own: false, logo: false, line: true };
const TRIAL: Seen = { stamp: true, own: false, logo: false, line: true };
const LAPSED: Seen = { stamp: false, own: false, logo: false, line: true };

describe("a plan given for free on the public pages", () => {
  it("Essentials: no trial stamp, the line switched off, its own logo and stamp on the tour, image and clip pages; at its end, with trial days left, the trial's pages at once", SLOW, async () => {
    const s = await site();
    const end = T0 + 10 * DAY;
    await grant(s, "essentials", end);
    await brandUp(s);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...ESSENTIALS });
    for (const path of [s.image, s.clip]) expect(await itemSeen(s, path), path).toEqual({ status: 200, ...ESSENTIALS, logo: true });
    expect(await stampUploads(s)).toBe(false);
    // A moment before its end: the same.
    s.at(end - 1);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...ESSENTIALS });
    // At its end: the trial (10 days left), with no write in between.
    s.at(end);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: STAMPED_PAGE_CACHE, ...TRIAL });
    for (const path of [s.image, s.clip]) expect(await itemSeen(s, path), path).toEqual({ status: 200, ...TRIAL });
    expect(await stampUploads(s)).toBe(true);
  });

  it("Essentials ending after the trial ended: the cancelled subscription's pages at once, links up 30 days, then down", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET trial_ends_at = ? WHERE id = ?", [T0 - 5 * DAY, s.a.workspaceId]);
    const end = T0 + 10 * DAY;
    await grant(s, "essentials", end);
    await brandUp(s);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...ESSENTIALS });
    s.at(end);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...LAPSED });
    for (const path of [s.image, s.clip]) expect(await itemSeen(s, path), path).toEqual({ status: 200, ...LAPSED });
    expect(await stampUploads(s)).toBe(false);
    // Links up 30 days after the end, then down: each page answers as for nothing.
    s.at(end + 30 * DAY - 1);
    expect((await tourSeen(s)).status).toBe(200);
    s.at(end + 30 * DAY + 1);
    expect((await tourSeen(s)).status).toBe(404);
    for (const path of [s.image, s.clip]) expect((await itemSeen(s, path)).status, path).toBe(404);
  });

  it("Personal: no stamp, the credit line always, no own brand, even with them stored; at its end the trial's", SLOW, async () => {
    const s = await site();
    // The brand stored while it could show (Essentials), then Personal given in its place.
    await grant(s, "essentials", null);
    await brandUp(s);
    const end = T0 + 10 * DAY;
    await grant(s, "personal", end);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...PERSONAL });
    for (const path of [s.image, s.clip]) expect(await itemSeen(s, path), path).toEqual({ status: 200, ...PERSONAL });
    expect(await stampUploads(s)).toBe(false);
    s.at(end);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: STAMPED_PAGE_CACHE, ...TRIAL });
  });

  it("with no end date it lasts; a real subscription under a free plan wins, whichever plan each is", SLOW, async () => {
    const s = await site();
    await grant(s, "essentials", null);
    await brandUp(s);
    s.at(T0 + 4000 * DAY);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...ESSENTIALS });
    s.at(T0);
    // Personal paid for, Essentials given: Personal's pages.
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_X', stripe_subscription_id = 'sub_X', subscription_status = 'active', subscription_period_end = ?, subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", [T0 + 30 * DAY, s.a.workspaceId]);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...PERSONAL });
    expect(await itemSeen(s, s.image)).toEqual({ status: 200, ...PERSONAL });
    // Essentials paid for, Personal given: Essentials' pages.
    await grant(s, "personal", null);
    await s.deps.db.run("UPDATE workspace SET subscription_plan = 'monthly', subscription_plan_personal = NULL WHERE id = ?", [s.a.workspaceId]);
    expect(await tourSeen(s)).toEqual({ status: 200, cache: PAGE_CACHE, ...ESSENTIALS });
    expect(await itemSeen(s, s.clip)).toEqual({ status: 200, ...ESSENTIALS });
  });
});
