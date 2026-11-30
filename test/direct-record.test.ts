// The record of handed-out upload addresses (Plan 7a, card U3, migration 0034, src/direct-record.ts)
// on both configurations: writing a row before an address (recordPut) with its per-owner cap, the
// usage rule in SQL and in TS, adopt and forget, the two-pass clean-up in its three places (each
// create's sweep, the Worker's scheduled run, and the pure step the Node command uses), a
// workspace's removal, and workspace B untouched by anything A does. The store is a fake DirectStore
// that only notes what it is asked to remove: no network, no real storage. No route hands out an
// address yet, so the rows here are written by the module's own functions.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount, seedWorkspace } from "#harness";
import { newId } from "../src/auth.ts";
import { SUBREQUEST_BUDGET, metered } from "../src/budget.ts";
import { DIRECT_LIFETIME_SECONDS } from "../src/direct.ts";
import {
  ADOPT_MARGIN_MS,
  CREATE_SWEEP_PUTS,
  DIRECT_UPLOAD_BYTES_SQL,
  LATE_LANDING_MS,
  MAX_OPEN_PUTS,
  SIGN_MARGIN_MS,
  adopt,
  directCountedBytes,
  directMediaBytesSql,
  dueDirect,
  forget,
  landedGuard,
  openPuts,
  recordPut,
  removeWorkspacePuts,
  sweepDirect,
  sweepDirectAll,
  sweepDirectWithin,
  type DirectOwner,
} from "../src/direct-record.ts";
import { claimedStepKey, partKey, type DirectKey } from "../src/object-keys.ts";
import type { Deps, DirectStore } from "../src/ports.ts";
import { DIRECT_SWEEP_PER_RUN, scheduledParts } from "../src/scheduled.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { usageOf } from "../src/usage.ts";
import { ORIGIN, createUpload, fixtures, send, uploadTour, type Json } from "./bundle.ts";

const SLOW = { timeout: 300_000 };
const T0 = Date.UTC(2027, 0, 4, 12, 0);
const SHA = "ab".repeat(32);
const LIFE = DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS;
const JSON_HEADERS = { "content-type": "application/json" };

/** A DirectStore that notes every key it is asked to remove, and fails for the keys in `failing`. */
function fakeDirect() {
  const removed: string[] = [];
  const failing = new Set<string>();
  const store: DirectStore = {
    presignPut: async () => {
      throw new Error("not used here");
    },
    inspect: async () => null,
    remove: async (key: DirectKey) => {
      if (failing.has(key)) throw new Error("the store refused");
      removed.push(key);
    },
  };
  return { store, removed, failing };
}

async function site(opts: { direct?: boolean } = {}) {
  const ctx = await makeDeps();
  let now = T0;
  ctx.deps.now = () => now;
  const fake = fakeDirect();
  if (opts.direct !== false) ctx.deps.direct = fake.store;
  const a = await seedWorkspace(ctx.deps, "A");
  const b = await seedWorkspace(ctx.deps, "B");
  return { ...ctx, a, b, fake, advance: (ms: number) => (now += ms), setNow: (ms: number) => (now = ms) };
}

const claim = () => newId("med").slice(4);

async function openUpload(deps: Deps, token: string): Promise<DirectOwner> {
  const r = await createUpload(deps, token, fixtures.v3);
  expect(r.status, r.text).toBe(201);
  return { kind: "upload", id: r.json.upload_id as string };
}

async function openItem(deps: Deps, token: string, kind: "image" | "clip" = "image"): Promise<DirectOwner> {
  const body = kind === "image" ? { kind, content_type: "image/png", bytes: 3_000_000, width: 100, height: 100 } : { kind, content_type: "image/gif", bytes: 3_000_000, width: 100, height: 100, duration_ms: 1000 };
  const r = await send(deps, "POST", "/api/v1/media", { token, body: JSON.stringify(body), headers: JSON_HEADERS });
  expect(r.status, r.text).toBe(201);
  return { kind: "media", id: r.json.id as string };
}

/** One address's row for this owner, as a route would write it. */
function put(deps: Deps, workspaceId: string, owner: DirectOwner, n: number, bytes = 1000, type?: string) {
  const contentType = type ?? (owner.kind === "upload" ? "image/png" : "image/png");
  return recordPut(deps, { workspaceId, owner, n, claim: claim(), bytes, sha256: SHA, contentType });
}

const rowsOfWs = (deps: Deps, ws: string) => deps.db.all<Json>("SELECT * FROM direct_put WHERE workspace_id = ? ORDER BY created_at, owner_kind DESC, n, id", [ws]);

describe("recordPut: the row before the address", () => {
  it("writes the row of the caller's own open owner with the key its own fields make, and answers that key", async () => {
    const s = await site();
    const up = await openUpload(s.deps, s.a.token);
    const item = await openItem(s.deps, s.a.token);
    const step = await recordPut(s.deps, { workspaceId: s.a.workspaceId, owner: up, n: 3, claim: "0123456789abcdef01234567", bytes: 402_117, sha256: SHA.toUpperCase(), contentType: "image/jpeg" });
    expect(step).toEqual({ id: expect.stringMatching(/^dp_[0-9a-f]{24}$/), key: claimedStepKey(up.id, 3, "0123456789abcdef01234567", "jpg"), expiresAt: T0 + LIFE });
    const part = await recordPut(s.deps, { workspaceId: s.a.workspaceId, owner: item, n: 1, claim: "89abcdef0123456789abcdef", bytes: 1_000_000, sha256: SHA, contentType: "image/png" });
    expect(part?.key).toBe(partKey(item.id, 1, "89abcdef0123456789abcdef"));
    const rows = await rowsOfWs(s.deps, s.a.workspaceId);
    expect(rows.map((r) => [r.owner_kind, r.owner_id, r.n, r.key, r.bytes, r.sha256, r.content_type, r.created_at, r.expires_at, r.landed_at, r.deleted_at])).toEqual([
      ["upload", up.id, 3, step!.key, 402_117, SHA, "image/jpeg", T0, T0 + LIFE, null, null],
      ["media", item.id, 1, part!.key, 1_000_000, SHA, "image/png", T0, T0 + LIFE, null, null],
    ]);
    // The address a route signs right after lives DIRECT_LIFETIME_SECONDS from then: within the row's time.
    expect(T0 + SIGN_MARGIN_MS + DIRECT_LIFETIME_SECONDS * 1000).toBeLessThanOrEqual(step!.expiresAt);
  });

  it("refuses another workspace's owner, a closing upload, a finished item and an owner that does not exist, writing nothing", async () => {
    const s = await site();
    const up = await openUpload(s.deps, s.a.token);
    const item = await openItem(s.deps, s.a.token);
    // B names A's owners: refused, whatever B claims.
    expect(await put(s.deps, s.b.workspaceId, up, 1)).toBeNull();
    expect(await put(s.deps, s.b.workspaceId, item, 0)).toBeNull();
    expect(await put(s.deps, s.a.workspaceId, { kind: "upload", id: newId("up") }, 1)).toBeNull();
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, up.id]);
    await s.deps.db.run("UPDATE media SET state = 'online' WHERE id = ?", [item.id]);
    expect(await put(s.deps, s.a.workspaceId, up, 1)).toBeNull();
    expect(await put(s.deps, s.a.workspaceId, item, 0)).toBeNull();
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put"))!.n).toBe(0);
  });

  it("holds an owner to MAX_OPEN_PUTS addresses that are neither used, cleaned, nor past their time; another owner has its own", async () => {
    const s = await site();
    const up = await openUpload(s.deps, s.a.token);
    const other = await openUpload(s.deps, s.a.token);
    const made = [];
    for (let i = 0; i < MAX_OPEN_PUTS; i++) made.push(await put(s.deps, s.a.workspaceId, up, 1 + (i % 3)));
    expect(made.every((m) => m !== null)).toBe(true);
    expect(await put(s.deps, s.a.workspaceId, up, 1)).toBeNull();
    expect(await put(s.deps, s.a.workspaceId, other, 1)).not.toBeNull();
    // One used (landed) and one cleaned: two places again.
    await adopt(s.deps, s.a.workspaceId, up, [made[0]!.id]);
    await s.deps.db.run("UPDATE direct_put SET deleted_at = ? WHERE id = ?", [T0, made[1]!.id]);
    expect(await put(s.deps, s.a.workspaceId, up, 2)).not.toBeNull();
    expect(await put(s.deps, s.a.workspaceId, up, 2)).not.toBeNull();
    expect(await put(s.deps, s.a.workspaceId, up, 2)).toBeNull();
    // Past their time, the open ones no longer hold a place (their bytes still count until cleaned).
    s.advance(LIFE + 1);
    for (let i = 0; i < MAX_OPEN_PUTS; i++) expect(await put(s.deps, s.a.workspaceId, up, 3)).not.toBeNull();
    expect(await put(s.deps, s.a.workspaceId, up, 3)).toBeNull();
  });

  it("takes the route's own condition, and refuses a declaration that makes no row before any call", async () => {
    const s = await site();
    const item = await openItem(s.deps, s.a.token);
    const ws = s.a.workspaceId;
    expect(await recordPut(s.deps, { workspaceId: ws, owner: item, n: 0, claim: claim(), bytes: 10, sha256: SHA, contentType: "image/png", where: { sql: "? = 1", params: [0] } })).toBeNull();
    expect(await recordPut(s.deps, { workspaceId: ws, owner: item, n: 0, claim: claim(), bytes: 10, sha256: SHA, contentType: "image/png", where: { sql: "? = 1", params: [1] } })).not.toBeNull();
    const m = metered(s.deps);
    const bad = [
      { bytes: 0 },
      { bytes: 2_000_001 },
      { sha256: "zz".repeat(32) },
      { contentType: "text/html" },
      { claim: "not-a-claim" },
      { n: 1000 },
      { workspaceId: "ws_bad" },
    ];
    for (const b of bad) await expect(recordPut(m.deps, { workspaceId: ws, owner: item, n: 0, claim: claim(), bytes: 10, sha256: SHA, contentType: "image/png", ...b }), JSON.stringify(b)).rejects.toThrow("direct: bad put");
    const up = await openUpload(s.deps, s.a.token);
    for (const b of [{ n: 0 }, { contentType: "image/gif" }, { contentType: "video/mp4" }]) {
      await expect(recordPut(m.deps, { workspaceId: ws, owner: up, n: 1, claim: claim(), bytes: 10, sha256: SHA, contentType: "image/png", ...b }), JSON.stringify(b)).rejects.toThrow("direct: bad put");
    }
    expect(m.calls()).toBe(0);
  });
});

describe("the usage rule", () => {
  it("adds nothing for a workspace with no rows, and counts each case once and never twice", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const base = await usageOf(s.deps, ws);
    // An open upload: its reservation holds its declared bytes, so its rows add nothing.
    const up = await openUpload(s.deps, s.a.token);
    const open = await usageOf(s.deps, ws);
    const p1 = await put(s.deps, ws, up, 1, 48_213);
    await put(s.deps, ws, up, 2, 51_022);
    expect(await usageOf(s.deps, ws)).toEqual(open);
    // Aborted (closing): the reservation stops counting and the rows count in its place.
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, up.id]);
    const closing = await usageOf(s.deps, ws);
    expect(closing.uploads).toBe(48_213 + 51_022);
    expect(closing.used).toBe(base.used + 48_213 + 51_022);
    // Gone (removed or committed): still counted, until adopted or cleaned.
    await s.deps.db.batch([{ sql: "DELETE FROM upload WHERE id = ?", params: [up.id] }]);
    expect((await usageOf(s.deps, ws)).uploads).toBe(48_213 + 51_022);
    // One adopted (its object is the route's own row's from then on), one cleaned: nothing left.
    await s.deps.db.run("UPDATE direct_put SET landed_at = ? WHERE id = ?", [T0, p1!.id]);
    expect((await usageOf(s.deps, ws)).uploads).toBe(51_022);
    await s.deps.db.run("UPDATE direct_put SET deleted_at = ? WHERE owner_id = ? AND landed_at IS NULL", [T0, up.id]);
    expect(await usageOf(s.deps, ws)).toEqual(base);

    // A committed upload: its steps count, and a row it never adopted (a step sent twice) counts beside them.
    const tour = await uploadTour(s.deps, s.a.token, fixtures.v3);
    const committed = await usageOf(s.deps, ws);
    expect(tour.steps).toBe(3);
    await s.deps.db.run(
      "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, 1, ?, ?, 777, ?, 'image/png', ?, ?)",
      ["dp_" + "1".repeat(24), ws, "up_" + "2".repeat(24), "3".repeat(24), claimedStepKey("up_" + "2".repeat(24), 1, "3".repeat(24), "png"), SHA, T0, T0 + LIFE],
    );
    expect((await usageOf(s.deps, ws)).used).toBe(committed.used + 777);
    await s.deps.db.run("DELETE FROM direct_put WHERE id = ?", ["dp_" + "1".repeat(24)]);

    // An item's rows always count, in its kind's part; past their time too, until the clean-up's first pass.
    const before = await usageOf(s.deps, ws);
    const img = await openItem(s.deps, s.a.token, "image");
    const clip = await openItem(s.deps, s.a.token, "clip");
    const withItems = await usageOf(s.deps, ws);
    await put(s.deps, ws, img, 0, 2_000);
    await put(s.deps, ws, clip, 0, 3_000, "image/gif");
    const counted = await usageOf(s.deps, ws);
    expect([counted.imageBytes - withItems.imageBytes, counted.gifBytes - withItems.gifBytes, counted.uploads - withItems.uploads, counted.used - withItems.used]).toEqual([2_000, 3_000, 0, 5_000]);
    s.advance(LIFE + LATE_LANDING_MS - 1);
    expect(await usageOf(s.deps, ws)).toEqual(counted);
    // Swept (the first pass): no longer counted. The item's own row gone: its rows still counted in its kind's part until then.
    s.advance(2);
    await s.deps.db.run("DELETE FROM media WHERE id = ?", [clip.id]);
    expect((await usageOf(s.deps, ws)).gifBytes - (withItems.gifBytes - 3_000_000)).toBe(3_000);
    await sweepDirect(s.deps, { workspaceId: ws, limit: 10 });
    const swept = await usageOf(s.deps, ws);
    expect([swept.imageBytes, swept.gifBytes]).toEqual([withItems.imageBytes, withItems.gifBytes - 3_000_000]);
    expect(before.used + 3_000_000).toBe(swept.used);
    // B never counted anything of A's.
    expect((await usageOf(s.deps, s.b.workspaceId)).used).toBe(0);
  });

  it("the SQL and the TS rule agree on every kind of row", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const owners: { owner: DirectOwner; open: boolean }[] = [];
    const upOpen = await openUpload(s.deps, s.a.token);
    owners.push({ owner: upOpen, open: true });
    const upClosing = await openUpload(s.deps, s.a.token);
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, upClosing.id]);
    owners.push({ owner: upClosing, open: false });
    owners.push({ owner: { kind: "upload", id: "up_" + "9".repeat(24) }, open: false }); // gone
    // B's open upload of the same id as nothing of A's: a row of A never looks at B's uploads.
    const upOfB = await openUpload(s.deps, s.b.token);
    owners.push({ owner: upOfB, open: false });
    owners.push({ owner: { kind: "media", id: "med_" + "8".repeat(24) }, open: false });
    const states: [number | null, number | null][] = [[null, null], [T0, null], [null, T0]];
    let n = 0;
    let want = 0;
    let wantImage = 0;
    let wantClip = 0;
    for (const o of owners) {
      for (const [landed, deleted] of states) {
        for (const type of o.owner.kind === "upload" ? ["image/png", "image/jpeg"] : ["image/png", "image/jpeg", "image/gif", "video/mp4"]) {
          n += 1;
          const bytes = 100 + n;
          const c = n.toString(16).padStart(24, "0");
          const key = o.owner.kind === "upload" ? claimedStepKey(o.owner.id, n, c, type === "image/png" ? "png" : "jpg") : partKey(o.owner.id, n, c);
          await s.deps.db.run(
            "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at, landed_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ["dp_" + c, ws, o.owner.kind, o.owner.id, n, c, key, bytes, SHA, type, T0, T0 + LIFE, landed, deleted],
          );
          const counted = directCountedBytes({ ownerKind: o.owner.kind, landedAt: landed, deletedAt: deleted, bytes }, o.open);
          want += counted;
          if (o.owner.kind === "media") {
            if (type === "image/gif" || type === "video/mp4") wantClip += counted;
            else wantImage += counted;
          }
        }
      }
    }
    const sql = `SELECT ${DIRECT_UPLOAD_BYTES_SQL} AS up, ${directMediaBytesSql()} AS media, ${directMediaBytesSql("image")} AS image, ${directMediaBytesSql("clip")} AS clip FROM (SELECT ? AS ws) p`;
    const got = (await s.deps.db.first<{ up: number; media: number; image: number; clip: number }>(sql, [ws]))!;
    expect(got.up + got.media).toBe(want);
    expect([got.image, got.clip, got.image + got.clip]).toEqual([wantImage, wantClip, got.media]);
    expect(want).toBeGreaterThan(0);
    // The TS rule's own cases.
    expect(directCountedBytes({ ownerKind: "upload", landedAt: null, deletedAt: null, bytes: 5 }, true)).toBe(0);
    expect(directCountedBytes({ ownerKind: "upload", landedAt: null, deletedAt: null, bytes: 5 }, false)).toBe(5);
    expect(directCountedBytes({ ownerKind: "media", landedAt: null, deletedAt: null, bytes: 5 }, true)).toBe(5);
    expect(directCountedBytes({ ownerKind: "media", landedAt: 1, deletedAt: null, bytes: 5 }, false)).toBe(0);
    expect(directCountedBytes({ ownerKind: "upload", landedAt: null, deletedAt: 1, bytes: 5 }, false)).toBe(0);
  });
});

describe("adopt and forget", () => {
  it("adopt marks only the caller's rows of that owner, in one batch with the route's own statements", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const item = await openItem(s.deps, s.a.token);
    const p0 = (await put(s.deps, ws, item, 0))!;
    const p1 = (await put(s.deps, ws, item, 1))!;
    const itemB = await openItem(s.deps, s.b.token);
    const pB = (await put(s.deps, s.b.workspaceId, itemB, 0))!;
    const open = await openPuts(s.deps, ws, item);
    expect(open.map((r) => [r.n, r.key])).toEqual([[0, p0.key], [1, p1.key]]);
    expect((await openPuts(s.deps, ws, item, 1)).map((r) => r.id)).toEqual([p1.id]);
    // B's row and A's other owner are never taken, whatever ids are named.
    const m = metered(s.deps);
    const got = await adopt(m.deps, ws, item, [p0.id, pB.id], (rows, at) =>
      rows.map((r) => ({ sql: `UPDATE media SET title = 'landed ' || ? WHERE id = ? AND ${landedGuard(r.id, ws, at).sql}`, params: [String(r.n), item.id, ...landedGuard(r.id, ws, at).params] })),
    );
    expect(m.calls()).toBe(2);
    expect(got.map((r) => [r.id, r.landedAt])).toEqual([[p0.id, T0]]);
    expect((await s.deps.db.first<{ title: string }>("SELECT title FROM media WHERE id = ?", [item.id]))!.title).toBe("landed 0");
    expect((await s.deps.db.first<{ landed_at: number | null }>("SELECT landed_at FROM direct_put WHERE id = ?", [pB.id]))!.landed_at).toBeNull();
    expect(await adopt(s.deps, s.b.workspaceId, item, [p1.id])).toEqual([]);
    expect(await adopt(s.deps, ws, item, [p0.id])).toEqual([]); // already landed
    // Too close to the clean-up's first pass: never adopted.
    s.advance(LIFE + LATE_LANDING_MS - ADOPT_MARGIN_MS + 1);
    expect(await adopt(s.deps, ws, item, [p1.id])).toEqual([]);
  });

  it("forget removes the owner's unused objects of the caller's workspace, marks them cleaned, and leaves a failed one as it was", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const p1 = (await put(s.deps, ws, up, 1))!;
    const p2 = (await put(s.deps, ws, up, 2))!;
    const p3 = (await put(s.deps, ws, up, 3))!;
    await adopt(s.deps, ws, up, [p3.id]);
    const upB = await openUpload(s.deps, s.b.token);
    const pB = (await put(s.deps, s.b.workspaceId, upB, 1))!;
    s.fake.failing.add(p2.key);
    // B forgetting A's upload finds nothing of it.
    expect(await forget(s.deps, s.b.workspaceId, up)).toEqual({ keys: [], removed: 0 });
    const out = await forget(s.deps, ws, up);
    expect(out).toEqual({ keys: [p1.key, p2.key], removed: 1 });
    expect(s.fake.removed).toEqual([p1.key]);
    const rows = await rowsOfWs(s.deps, ws);
    expect(rows.map((r) => [r.id, r.deleted_at, r.landed_at])).toEqual([[p1.id, T0, null], [p2.id, null, null]]);
    expect((await rowsOfWs(s.deps, s.b.workspaceId)).map((r) => [r.id, r.deleted_at])).toEqual([[pB.id, null]]);
  });

  it("without a DirectStore, forget and the clean-up make no call", async () => {
    const s = await site({ direct: false });
    const m = metered(s.deps);
    const owner: DirectOwner = { kind: "upload", id: newId("up") };
    expect(await forget(m.deps, s.a.workspaceId, owner)).toEqual({ keys: [], removed: 0 });
    expect(await sweepDirect(m.deps, { limit: 10 })).toEqual({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0 });
    expect(await sweepDirectAll(m.deps)).toEqual({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0 });
    expect(await dueDirect(m.deps)).toEqual({ firstPass: 0, secondPass: 0, landed: 0 });
    expect(await removeWorkspacePuts(m.deps, s.a.workspaceId, () => true)).toBe("done");
    expect(await scheduledParts(m.deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, () => {}, () => {}).direct()).toBeUndefined();
    expect(m.calls()).toBe(0);
  });
});

describe("the clean-up", () => {
  it("removes in two passes, an hour apart past the address's time, the oldest first, and never touches a landed row's object", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const old = (await put(s.deps, ws, up, 1))!;
    s.advance(1000);
    const landed = (await put(s.deps, ws, up, 2))!;
    await adopt(s.deps, ws, up, [landed.id]);
    s.advance(1000);
    const young = (await put(s.deps, ws, up, 3))!;
    // Not due before its late window is over.
    s.setNow(T0 + LIFE + LATE_LANDING_MS);
    expect(await sweepDirect(s.deps, { limit: 10 })).toEqual({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0 });
    s.advance(1);
    expect(await dueDirect(s.deps)).toEqual({ firstPass: 1, secondPass: 0, landed: 0 });
    const m = metered(s.deps);
    expect(await sweepDirect(m.deps, { limit: 10 })).toEqual({ looked: 1, firstPass: 1, secondPass: 0, landed: 0, failed: 0 });
    expect(m.calls()).toBe(3);
    expect(s.fake.removed).toEqual([old.key]);
    s.advance(2000);
    // The second row (landed) goes without a removal; the young one gets its first pass.
    expect(await sweepDirect(s.deps, { limit: 10 })).toEqual({ looked: 2, firstPass: 1, secondPass: 0, landed: 1, failed: 0 });
    expect(s.fake.removed).toEqual([old.key, young.key]);
    // The second pass: once its cleaning is as old as the window too.
    s.advance(LATE_LANDING_MS - 2000);
    expect(await sweepDirect(s.deps, { limit: 10 })).toEqual({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0 });
    s.advance(1);
    expect(await sweepDirect(s.deps, { limit: 10 })).toEqual({ looked: 1, firstPass: 0, secondPass: 1, landed: 0, failed: 0 });
    expect(s.fake.removed).toEqual([old.key, young.key, old.key]);
    s.advance(2000);
    expect(await sweepDirect(s.deps, { limit: 10 })).toEqual({ looked: 1, firstPass: 0, secondPass: 1, landed: 0, failed: 0 });
    expect(await rowsOfWs(s.deps, ws)).toEqual([]);
    expect(s.fake.removed.includes(landed.key)).toBe(false);
  });

  it("a removal that fails leaves its row for the next run; the limit bounds a run, and a later run goes on where it stopped", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const made = [];
    for (let i = 0; i < 5; i++) {
      made.push((await put(s.deps, ws, up, 1 + (i % 3)))!);
      s.advance(10);
    }
    s.fake.failing.add(made[0].key);
    s.advance(LIFE + LATE_LANDING_MS);
    const m = metered(s.deps);
    expect(await sweepDirect(m.deps, { limit: 3 })).toEqual({ looked: 3, firstPass: 2, secondPass: 0, landed: 0, failed: 1 });
    expect(m.calls()).toBeLessThanOrEqual(2 + 3);
    expect(await sweepDirect(s.deps, { limit: 3 })).toEqual({ looked: 3, firstPass: 2, secondPass: 0, landed: 0, failed: 1 });
    expect(s.fake.removed).toEqual(made.slice(1).map((p) => p.key));
    s.fake.failing.clear();
    expect(await sweepDirect(s.deps, { limit: 3 })).toEqual({ looked: 1, firstPass: 1, secondPass: 0, landed: 0, failed: 0 });
    expect((await rowsOfWs(s.deps, ws)).every((r) => r.deleted_at !== null)).toBe(true);
  });

  it("each create's sweep cleans at most CREATE_SWEEP_PUTS rows of the caller's own workspace, and none of another", SLOW, async () => {
    const s = await site();
    const upA = await openUpload(s.deps, s.a.token);
    const upB = await openUpload(s.deps, s.b.token);
    for (let i = 0; i < 4; i++) {
      await put(s.deps, s.a.workspaceId, upA, 1);
      await put(s.deps, s.b.workspaceId, upB, 1);
    }
    s.advance(LIFE + LATE_LANDING_MS + 1);
    const bKeys = (await rowsOfWs(s.deps, s.b.workspaceId)).map((r) => r.key);
    await openUpload(s.deps, s.a.token);
    expect(s.fake.removed).toHaveLength(CREATE_SWEEP_PUTS);
    await openItem(s.deps, s.a.token);
    expect(s.fake.removed).toHaveLength(2 * CREATE_SWEEP_PUTS);
    expect(s.fake.removed.some((k) => bKeys.includes(k))).toBe(false);
    expect((await rowsOfWs(s.deps, s.b.workspaceId)).map((r) => [r.key, r.deleted_at])).toEqual(bKeys.map((k) => [k, null]));
    // A store that fails never fails the create.
    for (const r of await rowsOfWs(s.deps, s.a.workspaceId)) s.fake.failing.add(r.key);
    s.advance(LATE_LANDING_MS + 1);
    await openItem(s.deps, s.a.token);
  });

  it("is a step of the Worker's scheduled run, within the shared budget, noted in job_run; at most DIRECT_SWEEP_PER_RUN rows", async () => {
    const s = await site();
    // Two uploads, as one owner holds at most MAX_OPEN_PUTS open addresses.
    const ups = [await openUpload(s.deps, s.a.token), await openUpload(s.deps, s.a.token)];
    for (let i = 0; i < DIRECT_SWEEP_PER_RUN + 3; i++) expect(await put(s.deps, s.a.workspaceId, ups[i % 2], 1 + (i % 3))).not.toBeNull();
    const upB = await openUpload(s.deps, s.b.token);
    await put(s.deps, s.b.workspaceId, upB, 1);
    s.advance(LIFE + LATE_LANDING_MS + 1);
    const lines: string[] = [];
    const parts = scheduledParts(s.deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, (l) => lines.push(l), (l) => lines.push(l));
    await parts.direct();
    expect(s.fake.removed).toHaveLength(DIRECT_SWEEP_PER_RUN);
    expect(parts.calls()).toBe(DIRECT_SWEEP_PER_RUN + 4);
    expect(parts.calls()).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(lines.some((l) => l.startsWith("Unused upload addresses cleaned up:"))).toBe(true);
    const job = await s.deps.db.first<{ last_ran_at: number; last_ended_at: number }>("SELECT last_ran_at, last_ended_at FROM job_run WHERE job = 'direct-sweep'");
    expect(job).toEqual({ last_ran_at: s.deps.now(), last_ended_at: s.deps.now() });
  });

  it("with little of a run's budget left, the step takes only the rows that fit, or nothing", async () => {
    const s = await site();
    const up = await openUpload(s.deps, s.a.token);
    for (let i = 0; i < 8; i++) await put(s.deps, s.a.workspaceId, up, 1 + (i % 3));
    s.advance(LIFE + LATE_LANDING_MS + 1);
    // Room for 6 calls: the read, the batch and four rows.
    let m = metered(s.deps);
    let r = await sweepDirectWithin(m.deps, (cost) => cost <= 6, 10);
    expect([r.firstPass, r.stoppedEarly, m.calls()]).toEqual([4, true, 6]);
    // Room for 2 calls only: nothing at all.
    m = metered(s.deps);
    r = await sweepDirectWithin(m.deps, (cost) => cost <= 2, 10);
    expect([r.looked, r.stoppedEarly, m.calls()]).toEqual([0, true, 0]);
    // Plenty of room: the rest, and it says it did not stop early.
    m = metered(s.deps);
    r = await sweepDirectWithin(m.deps, () => true, 10);
    expect([r.firstPass, r.stoppedEarly, m.calls()]).toEqual([4, false, 6]);
  });
});

/** A new session of the account, as completing a sign-in makes one. */
async function signInAs(deps: Deps, userId: string): Promise<{ cookie: string; csrf: string }> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, csrf: await csrfFor(made.secret) };
}

describe("a workspace's removal", () => {
  it("removes each named object first, then its row, waits out the late window, and leaves another workspace's rows and objects alone", SLOW, async () => {
    const ctx = await makeDeps();
    let now = T0;
    ctx.deps.now = () => now;
    const fake = fakeDirect();
    ctx.deps.direct = fake.store;
    const admin = await seedAccount(ctx.deps, { admin: true });
    const a = await seedAccount(ctx.deps, { username: "rook" });
    const b = await seedAccount(ctx.deps, { username: "tess" });
    const session = await signInAs(ctx.deps, admin.userId);
    const asAdmin = (method: string, path: string, json?: unknown) =>
      send(ctx.deps, method, path, { headers: { cookie: session.cookie, "x-csrf-token": session.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin", ...(json === undefined ? {} : JSON_HEADERS) }, body: json === undefined ? undefined : JSON.stringify(json) });
    const upA = await openUpload(ctx.deps, a.token);
    const itemA = await openItem(ctx.deps, a.token);
    const upB = await openUpload(ctx.deps, b.token);
    const a1 = (await put(ctx.deps, a.workspaceId, upA, 1))!;
    const a2 = (await put(ctx.deps, a.workspaceId, itemA, 0))!;
    const a3 = (await put(ctx.deps, a.workspaceId, itemA, 1))!;
    await adopt(ctx.deps, a.workspaceId, itemA, [a3.id]);
    const b1 = (await put(ctx.deps, b.workspaceId, upB, 1))!;
    fake.failing.add(a2.key);

    expect((await asAdmin("POST", `/api/v1/admin/accounts/${a.userId}/disable`)).status).toBe(204);
    // A removal that fails: the request answers cleanup_pending, the row still names its object and still counts.
    const failed = await asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([failed.status, failed.json?.error]).toEqual([500, "cleanup_pending"]);
    expect((await ctx.deps.db.first<{ deleted_at: number | null }>("SELECT deleted_at FROM direct_put WHERE id = ?", [a2.id]))!.deleted_at).toBeNull();
    fake.failing.clear();
    // Every object of A removed, its rows cleaned and kept through the late window: the account stays until then.
    const waiting = await asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect(waiting.status, waiting.text).toBe(202);
    expect(fake.removed.sort()).toEqual([a1.key, a2.key].sort());
    expect((await rowsOfWs(ctx.deps, a.workspaceId)).map((r) => [r.id, r.deleted_at !== null])).toEqual([[a1.id, true], [a2.id, true]]);
    now += LATE_LANDING_MS + LIFE + 1;
    const done = await asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([done.status, done.json], done.text).toEqual([200, { deleted: true }]);
    expect(fake.removed.filter((k) => k === a1.key || k === a2.key)).toHaveLength(4);
    expect(await rowsOfWs(ctx.deps, a.workspaceId)).toEqual([]);
    // B: its row as it was, and its object never asked about.
    expect((await rowsOfWs(ctx.deps, b.workspaceId)).map((r) => [r.id, r.key, r.landed_at, r.deleted_at])).toEqual([[b1.id, b1.key, null, null]]);
    expect(fake.removed.includes(b1.key)).toBe(false);
    expect(fake.removed.includes(a3.key)).toBe(false);
  });

  it("without a DirectStore the last batch takes the rows with the workspace and no object is asked about", SLOW, async () => {
    const ctx = await makeDeps();
    const admin = await seedAccount(ctx.deps, { admin: true });
    const a = await seedAccount(ctx.deps, { username: "rook" });
    const b = await seedAccount(ctx.deps, { username: "tess" });
    const session = await signInAs(ctx.deps, admin.userId);
    const asAdmin = (method: string, path: string, json?: unknown) =>
      send(ctx.deps, method, path, { headers: { cookie: session.cookie, "x-csrf-token": session.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin", ...(json === undefined ? {} : JSON_HEADERS) }, body: json === undefined ? undefined : JSON.stringify(json) });
    const upA = await openUpload(ctx.deps, a.token);
    const upB = await openUpload(ctx.deps, b.token);
    await put(ctx.deps, a.workspaceId, upA, 1);
    const b1 = (await put(ctx.deps, b.workspaceId, upB, 1))!;
    expect((await asAdmin("POST", `/api/v1/admin/accounts/${a.userId}/disable`)).status).toBe(204);
    const done = await asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([done.status, done.json], done.text).toEqual([200, { deleted: true }]);
    expect(await rowsOfWs(ctx.deps, a.workspaceId)).toEqual([]);
    expect((await rowsOfWs(ctx.deps, b.workspaceId)).map((r) => r.id)).toEqual([b1.id]);
  });
});

describe("a database migration 0034 has not reached yet", () => {
  it("every existing flow works as before, the module finds nothing and writes nothing, and the migration then adds the table", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0034");
    const { deps } = before;
    deps.direct = fakeDirect().store;
    const a = await seedAccount(deps, { username: "rook" });
    const tour = await uploadTour(deps, a.token, fixtures.v3);
    expect(tour.steps).toBe(3);
    const up = await openUpload(deps, a.token);
    const item = await openItem(deps, a.token);
    const u = await usageOf(deps, a.workspaceId);
    expect(u.used).toBeGreaterThan(3_000_000);
    expect(await put(deps, a.workspaceId, up, 1)).toBeNull();
    expect(await openPuts(deps, a.workspaceId, item)).toEqual([]);
    expect(await adopt(deps, a.workspaceId, item, ["dp_" + "0".repeat(24)])).toEqual([]);
    expect(await forget(deps, a.workspaceId, item)).toEqual({ keys: [], removed: 0 });
    expect(await sweepDirect(deps, { limit: 5 })).toEqual({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0 });
    expect(await dueDirect(deps)).toEqual({ firstPass: 0, secondPass: 0, landed: 0 });
    expect(await removeWorkspacePuts(deps, a.workspaceId, () => true)).toBe("done");
    const usage = await send(deps, "GET", "/api/v1/usage", { token: a.token });
    expect(usage.status).toBe(200);
    expect(usage.json.used_bytes).toBe(u.used);
    expect(await before.migrate()).toEqual(["0034_direct_put.sql"]);
    expect((await usageOf(deps, a.workspaceId)).used).toBe(u.used);
    expect(await put(deps, a.workspaceId, up, 1)).not.toBeNull();
  });
});
