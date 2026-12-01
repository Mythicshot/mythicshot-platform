// The record of handed-out upload addresses (Plan 7a, card U3, migration 0034, src/direct-record.ts)
// on both configurations: writing a row before an address (recordPut) with its server-minted claim,
// one live address per step or part and the owner's cap; the usage rule in SQL and in TS, with the
// hostile sequence of fresh addresses for one step; adopt, its one-batch mark and its exclusion from
// every removal; the two-pass clean-up in its three places; unreadable rows; a workspace's removal
// with a remover that needs no signing; and workspace B untouched by anything A does. The store is a
// fake that only notes what it is asked to remove: no network, no real storage. No route hands out
// an address yet, so the rows here are written by the module's own functions.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount, seedWorkspace } from "#harness";
import { newId } from "../src/auth.ts";
import { metered } from "../src/budget.ts";
import { DIRECT_LIFETIME_SECONDS } from "../src/direct.ts";
import {
  ADOPT_MARGIN_MS,
  MAX_PUTS_PER_NUMBER,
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
  type RecordedPut,
} from "../src/direct-record.ts";
import { CLAIMED_STEP_KEY, PART_KEY, claimedStepKey, partKey, type DirectKey } from "../src/object-keys.ts";
import type { Deps, DirectObjects, DirectStore } from "../src/ports.ts";
import { DIRECT_SWEEP_PER_RUN, scheduledParts } from "../src/scheduled.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { usageOf } from "../src/usage.ts";
import { ORIGIN, createUpload, fixtures, send, uploadTour, type Json } from "./bundle.ts";
import { AFTER_0043 } from "./migration-names.ts";

const SLOW = { timeout: 300_000 };
const T0 = Date.UTC(2027, 0, 4, 12, 0);
const SHA = "ab".repeat(32);
const LIFE = DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS;
const JSON_HEADERS = { "content-type": "application/json" };
const STEP_BYTES = fixtures.v3.steps.map((s) => s.bytes);
const NO_OPTS = { removalSetting: undefined, operatorTo: null, billingSweep: false };

afterEach(() => vi.restoreAllMocks());

/** A remover that notes every key it is asked to remove, and fails for the keys in `failing`. */
function fakeObjects() {
  const removed: string[] = [];
  const failing = new Set<string>();
  /** What the store holds, by key: its size. A write lands with `land`. */
  const held = new Map<string, number>();
  const store: DirectObjects = {
    inspect: async () => null,
    remove: async (key: DirectKey) => {
      if (failing.has(key)) throw new Error("the store refused");
      removed.push(key);
      held.delete(key);
    },
  };
  return { store, removed, failing, held, land: (key: string, bytes: number) => void held.set(key, bytes), stored: () => [...held.values()].reduce((a, b) => a + b, 0) };
}

/** A signer that signs nothing here (no route hands out an address yet). */
const fakeSigner = (objects: DirectObjects): DirectStore => ({
  ...objects,
  presignPut: async () => {
    throw new Error("not used here");
  },
});

async function site(opts: { objects?: boolean } = {}) {
  const ctx = await makeDeps();
  let now = T0;
  ctx.deps.now = () => now;
  const fake = fakeObjects();
  if (opts.objects !== false) ctx.deps.directObjects = fake.store;
  const a = await seedWorkspace(ctx.deps, "A");
  const b = await seedWorkspace(ctx.deps, "B");
  return { ...ctx, a, b, fake, advance: (ms: number) => (now += ms), setNow: (ms: number) => (now = ms), now: () => now };
}

async function openUpload(deps: Deps, token: string): Promise<DirectOwner> {
  const r = await createUpload(deps, token, fixtures.v3);
  expect(r.status, r.text).toBe(201);
  return { kind: "upload", id: r.json.upload_id as string };
}

async function openItem(deps: Deps, token: string, kind: "image" | "clip" = "image", bytes = 3_000_000): Promise<DirectOwner> {
  const body = kind === "image" ? { kind, content_type: "image/png", bytes, width: 100, height: 100 } : { kind, content_type: "image/gif", bytes, width: 100, height: 100, duration_ms: 1000 };
  const r = await send(deps, "POST", "/api/v1/media", { token, body: JSON.stringify(body), headers: JSON_HEADERS });
  expect(r.status, r.text).toBe(201);
  return { kind: "media", id: r.json.id as string };
}

const put = (deps: Deps, workspaceId: string, owner: DirectOwner, n: number) => recordPut(deps, { workspaceId, owner, n, sha256: SHA });

function ok(r: RecordedPut) {
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r;
}

const rowsOfWs = (deps: Deps, ws: string) => deps.db.all<Json>("SELECT * FROM direct_put WHERE workspace_id = ? ORDER BY created_at, owner_kind DESC, n, id", [ws]);
const rowOf = async (deps: Deps, id: string) => (await deps.db.first<Json>("SELECT * FROM direct_put WHERE id = ?", [id]))!;

/** Fixes the random bytes of the next 12-byte draws (a claim, an id): each fills with the next value of `fills`, then 0x11. */
function fixRandom(fills: number[]) {
  const real = crypto.getRandomValues.bind(crypto);
  let i = 0;
  return vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: Uint8Array) => {
    if (a instanceof Uint8Array && a.length === 12) {
      a.fill(fills[i] ?? 0x11);
      i += 1;
      return a;
    }
    return real(a);
  }) as typeof crypto.getRandomValues);
}

/** Writes a row whose stored key is not the one its fields make (none can be written by recordPut). */
async function unreadableRows(deps: Deps, ws: string, owner: DirectOwner, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 1; i <= count; i++) {
    const c = i.toString(16).padStart(24, "0");
    ids.push("put_" + c);
    await deps.db.run(
      "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'media', ?, ?, ?, ?, 10, ?, 'image/gif', 1, 2)",
      ["put_" + c, ws, owner.id, 100 + i, c, partKey(owner.id, 100 + i, "e".repeat(24)), SHA],
    );
  }
  return ids;
}

describe("recordPut: the row before the address", () => {
  it("mints its own claim, and takes the bytes and the type from the owner's own rows", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const step3 = ok(await put(s.deps, ws, up, 3));
    expect(step3.key).toMatch(CLAIMED_STEP_KEY);
    expect(step3.key.startsWith(`u/${up.id}/step-003.`) && step3.key.endsWith(".jpg")).toBe(true);
    expect([step3.bytes, step3.contentType, step3.expiresAt]).toEqual([STEP_BYTES[2], "image/jpeg", T0 + LIFE]);
    const step1 = ok(await put(s.deps, ws, up, 1));
    expect([step1.bytes, step1.contentType]).toEqual([STEP_BYTES[0], "image/png"]);
    const item = await openItem(s.deps, s.a.token);
    const p0 = ok(await put(s.deps, ws, item, 0));
    const p1 = ok(await put(s.deps, ws, item, 1));
    expect(p0.key).toMatch(PART_KEY);
    expect([p0.bytes, p0.contentType, p1.bytes]).toEqual([2_000_000, "image/png", 1_000_000]);
    const clip = await openItem(s.deps, s.a.token, "clip");
    expect(ok(await put(s.deps, ws, clip, 0)).contentType).toBe("image/gif");
    const rows = await rowsOfWs(s.deps, ws);
    expect(new Set(rows.map((r) => r.claim)).size).toBe(rows.length);
    expect(rows.map((r) => [r.n, r.key, r.bytes, r.sha256, r.content_type, r.landed_at, r.landed_by, r.deleted_at, r.removed_at])).toEqual(
      expect.arrayContaining([[3, step3.key, STEP_BYTES[2], SHA, "image/jpeg", null, null, null, null], [1, p1.key, 1_000_000, SHA, "image/png", null, null, null, null]]),
    );
  });

  it("refuses another workspace's owner, a closing upload, a finished item, an unknown owner and a number the owner has not", async () => {
    const s = await site();
    const up = await openUpload(s.deps, s.a.token);
    const item = await openItem(s.deps, s.a.token);
    expect(await put(s.deps, s.b.workspaceId, up, 1)).toEqual({ ok: false, reason: "owner" });
    expect(await put(s.deps, s.b.workspaceId, item, 0)).toEqual({ ok: false, reason: "owner" });
    expect(await put(s.deps, s.a.workspaceId, { kind: "upload", id: newId("up") }, 1)).toEqual({ ok: false, reason: "owner" });
    expect(await put(s.deps, s.a.workspaceId, up, 4)).toEqual({ ok: false, reason: "owner" });
    expect(await put(s.deps, s.a.workspaceId, item, 2)).toEqual({ ok: false, reason: "owner" });
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, up.id]);
    await s.deps.db.run("UPDATE media SET state = 'online' WHERE id = ?", [item.id]);
    expect(await put(s.deps, s.a.workspaceId, up, 1)).toEqual({ ok: false, reason: "owner" });
    expect(await put(s.deps, s.a.workspaceId, item, 0)).toEqual({ ok: false, reason: "owner" });
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put"))!.n).toBe(0);
  });

  it("one live address per step: refused while it lives; once expired, recordPut claims it and removes its object before the next, and refuses while that fails", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const first = ok(await put(s.deps, ws, up, 1));
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "busy" });
    s.advance(LIFE + 1);
    s.fake.failing.add(first.key);
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "store" });
    // Claimed (it can never land now), not removed: still named and still blocking its step.
    expect(await rowOf(s.deps, first.id)).toMatchObject({ deleted_at: s.now(), removed_at: null, landed_at: null });
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "store" });
    s.fake.failing.clear();
    const second = ok(await put(s.deps, ws, up, 1));
    expect(s.fake.removed).toEqual([first.key]);
    expect(await rowOf(s.deps, first.id)).toMatchObject({ removed_at: s.now() });
    expect(second.key).not.toBe(first.key);
    // Without a remover an expired address can never be cleared, so no new one is handed out.
    s.advance(LIFE + 1);
    expect(await put({ ...s.deps, directObjects: undefined }, ws, up, 1)).toEqual({ ok: false, reason: "store" });
  });

  it("a step that landed takes no new address; an item's part may be sent again", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const step = ok(await put(s.deps, ws, up, 1));
    expect(await adopt(s.deps, ws, up, [step.id])).toHaveLength(1);
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "busy" });
    s.advance(LIFE + 1);
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "busy" });
    const item = await openItem(s.deps, s.a.token);
    const part = ok(await put(s.deps, ws, item, 0));
    expect(await adopt(s.deps, ws, item, [part.id])).toHaveLength(1);
    expect((await put(s.deps, ws, item, 0)).ok).toBe(true);
  });

  it("a step the server already holds a file or a claim for, sent the classic way or reused by a replace, takes no direct address", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    // Step 1 sent the classic way (its claim row, stored); step 2 reused from the chapter a replace changes.
    await s.deps.db.run("INSERT INTO upload_step (upload_id, n, image_key, bytes, stored_at, claim, claimed_at) VALUES (?, 1, ?, ?, ?, ?, ?)", [up.id, `u/${up.id}/step-001.png`, STEP_BYTES[0], T0, "c".repeat(24), T0]);
    await s.deps.db.run("INSERT INTO upload_step (upload_id, n, image_key, bytes, stored_at, claim, claimed_at, reused) VALUES (?, 2, ?, ?, ?, ?, ?, 1)", [up.id, `u/up_${"d".repeat(24)}/step-002.png`, STEP_BYTES[1], T0, "d".repeat(24), T0]);
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "busy" });
    expect(await put(s.deps, ws, up, 2)).toEqual({ ok: false, reason: "busy" });
    expect((await put(s.deps, ws, up, 3)).ok).toBe(true);
  });

  it("holds an owner to MAX_OPEN_PUTS numbers with an address that is neither landed nor removed", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const clip = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    for (let n = 0; n < MAX_OPEN_PUTS; n++) ok(await put(s.deps, ws, clip, n));
    expect(await put(s.deps, ws, clip, MAX_OPEN_PUTS)).toEqual({ ok: false, reason: "refused" });
    // Past their time they still hold their places until removed.
    s.advance(LIFE + 1);
    expect(await put(s.deps, ws, clip, MAX_OPEN_PUTS)).toEqual({ ok: false, reason: "refused" });
    // A new address for one of them clears the old one first: still MAX_OPEN_PUTS.
    ok(await put(s.deps, ws, clip, 0));
    expect(await put(s.deps, ws, clip, MAX_OPEN_PUTS)).toEqual({ ok: false, reason: "refused" });
    const other = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    expect((await put(s.deps, ws, other, 0)).ok).toBe(true);
  });

  it("never makes a key a stored file already has, and a duplicate key is an answer, never a thrown error", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const claim = "ab".repeat(12);
    await s.deps.db.run("INSERT INTO upload_step (upload_id, n, image_key, bytes, claim, claimed_at) VALUES (?, 2, ?, 10, ?, ?)", [up.id, claimedStepKey(up.id, 1, claim, "png"), "c".repeat(24), T0]);
    fixRandom([0xab, 0x01]);
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "refused" });
    vi.restoreAllMocks();
    const item = await openItem(s.deps, s.a.token);
    await s.deps.db.run("INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, current) VALUES (?, ?, 0, NULL, 10, ?, 0)", [item.id, claim, T0]);
    fixRandom([0xab, 0x02]);
    expect(await put(s.deps, ws, item, 0)).toEqual({ ok: false, reason: "refused" });
    // The same key as a landed row of this table: the unique key refuses, and the answer says so.
    fixRandom([0xcd, 0x03, 0x05, 0xcd, 0x04]);
    const first = ok(await put(s.deps, ws, item, 1));
    expect(first.key).toBe(partKey(item.id, 1, "cd".repeat(12)));
    expect(await adopt(s.deps, ws, item, [first.id])).toHaveLength(1);
    expect(await put(s.deps, ws, item, 1)).toEqual({ ok: false, reason: "refused" });
  });

  it("refuses a request that makes no row, before any call", async () => {
    const s = await site();
    const owner: DirectOwner = { kind: "media", id: newId("med") };
    const m = metered(s.deps);
    for (const [what, req] of [
      ["a SHA-256 of another shape", { sha256: "zz".repeat(32) }],
      ["a number past 999", { n: 1000 }],
      ["a number below 0", { n: -1 }],
      ["a workspace id of another shape", { workspaceId: "ws_bad" }],
      ["an owner id of another shape", { owner: { kind: "media", id: "med_1" } }],
      ["step 0 of an upload", { owner: { kind: "upload", id: newId("up") }, n: 0 }],
    ] as [string, object][]) {
      await expect(recordPut(m.deps, { workspaceId: s.a.workspaceId, owner, n: 0, sha256: SHA, ...req }), what).rejects.toThrow("direct: bad put");
    }
    expect(m.calls()).toBe(0);
  });
});

describe("the usage rule", () => {
  it("adds nothing for a workspace with no rows, and counts each state once", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const base = await usageOf(s.deps, ws);
    const up = await openUpload(s.deps, s.a.token);
    const open = await usageOf(s.deps, ws);
    const p1 = ok(await put(s.deps, ws, up, 1));
    const p2 = ok(await put(s.deps, ws, up, 2));
    expect(await usageOf(s.deps, ws)).toEqual(open);
    // Aborted (closing): the reservation stops counting and the rows count in its place.
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, up.id]);
    expect((await usageOf(s.deps, ws)).uploads).toBe(STEP_BYTES[0] + STEP_BYTES[1]);
    // Gone: still counted; claimed but not removed: still counted; removed before its window ended:
    // still counted (a slow write may still land); removed once its window ended: not.
    await s.deps.db.batch([{ sql: "DELETE FROM upload WHERE id = ?", params: [up.id] }]);
    await s.deps.db.run("UPDATE direct_put SET deleted_at = ? WHERE id = ?", [T0, p1.id]);
    expect((await usageOf(s.deps, ws)).uploads).toBe(STEP_BYTES[0] + STEP_BYTES[1]);
    await s.deps.db.run("UPDATE direct_put SET removed_at = ? WHERE id = ?", [T0, p1.id]);
    expect((await usageOf(s.deps, ws)).uploads).toBe(STEP_BYTES[0] + STEP_BYTES[1]);
    await s.deps.db.run("UPDATE direct_put SET removed_at = expires_at + ? WHERE id = ?", [LATE_LANDING_MS, p1.id]);
    expect((await usageOf(s.deps, ws)).uploads).toBe(STEP_BYTES[1]);
    await s.deps.db.run("UPDATE direct_put SET landed_at = ?, landed_by = ? WHERE id = ?", [T0, "e".repeat(24), p2.id]);
    expect(await usageOf(s.deps, ws)).toEqual(base);

    // A committed upload: its steps count, and a row it never adopted counts beside them.
    await uploadTour(s.deps, s.a.token, fixtures.v3);
    const committed = await usageOf(s.deps, ws);
    const ghost = "up_" + "2".repeat(24);
    await s.deps.db.run(
      "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, 1, ?, ?, 777, ?, 'image/png', ?, ?)",
      ["put_" + "1".repeat(24), ws, ghost, "3".repeat(24), claimedStepKey(ghost, 1, "3".repeat(24), "png"), SHA, T0, T0 + LIFE],
    );
    expect((await usageOf(s.deps, ws)).used).toBe(committed.used + 777);
    await s.deps.db.run("DELETE FROM direct_put WHERE id = ?", ["put_" + "1".repeat(24)]);

    // An item's rows always count, in its kind's part; past their time too, until the first pass removes them.
    const img = await openItem(s.deps, s.a.token, "image");
    const clip = await openItem(s.deps, s.a.token, "clip");
    const withItems = await usageOf(s.deps, ws);
    ok(await put(s.deps, ws, img, 1));
    ok(await put(s.deps, ws, clip, 1));
    const counted = await usageOf(s.deps, ws);
    expect([counted.imageBytes - withItems.imageBytes, counted.gifBytes - withItems.gifBytes, counted.uploads - withItems.uploads]).toEqual([1_000_000, 1_000_000, 0]);
    s.advance(LIFE + LATE_LANDING_MS + 1);
    expect(await usageOf(s.deps, ws)).toEqual(counted);
    await sweepDirect(s.deps, { workspaceId: ws, limit: 10 });
    expect(await usageOf(s.deps, ws)).toEqual(withItems);
    expect((await usageOf(s.deps, s.b.workspaceId)).used).toBe(0);
  });

  /** The SQL and the TS rule over every row of the workspace, held equal; answers the bytes they count. */
  async function counted(deps: Deps, ws: string): Promise<number> {
    const rows = await deps.db.all<Json>(
      `SELECT d.*, EXISTS (SELECT 1 FROM upload u WHERE u.id = d.owner_id AND u.workspace_id = d.workspace_id AND u.closing_at IS NULL) AS open,
              NOT EXISTS (SELECT 1 FROM direct_put dn WHERE dn.workspace_id = d.workspace_id AND dn.owner_kind = d.owner_kind AND dn.owner_id = d.owner_id AND dn.n = d.n AND (dn.created_at > d.created_at OR (dn.created_at = d.created_at AND dn.id > d.id))) AS newest,
              EXISTS (SELECT 1 FROM upload_step us WHERE us.upload_id = d.owner_id AND us.n = d.n) AS held
         FROM direct_put d WHERE d.workspace_id = ?`,
      [ws],
    );
    let up = 0;
    let image = 0;
    let clip = 0;
    for (const r of rows) {
      const c = directCountedBytes({ ownerKind: r.owner_kind, landedAt: r.landed_at, removedAt: r.removed_at, expiresAt: r.expires_at, bytes: r.bytes }, { uploadOpen: r.open === 1, newest: r.newest === 1, stepHeld: r.held === 1 });
      if (r.owner_kind === "upload") up += c;
      else if (r.content_type === "image/gif" || r.content_type === "video/mp4") clip += c;
      else image += c;
    }
    const sql = `SELECT ${DIRECT_UPLOAD_BYTES_SQL} AS up, ${directMediaBytesSql()} AS media, ${directMediaBytesSql("image")} AS image, ${directMediaBytesSql("clip")} AS clip FROM (SELECT ? AS ws) p`;
    const got = (await deps.db.first<{ up: number; media: number; image: number; clip: number }>(sql, [ws]))!;
    expect([got.up, got.image, got.clip, got.media]).toEqual([up, image, clip, image + clip]);
    return up + image + clip;
  }

  it("a slow write that lands after recordPut removed it early is counted until the second pass removes it: no moment leaves stored bytes uncounted", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const open = await usageOf(s.deps, ws);
    // What step 1 holds in the store is never more than its share of the reservation plus what its rows count.
    const holds = async () => {
      const extra = (await usageOf(s.deps, ws)).uploads - open.uploads;
      expect(extra).toBe(await counted(s.deps, ws));
      expect(s.fake.stored()).toBeLessThanOrEqual(STEP_BYTES[0] + extra);
      return extra;
    };
    const first = ok(await put(s.deps, ws, up, 1));
    s.fake.land(first.key, STEP_BYTES[0]);
    expect(await holds()).toBe(0);
    s.advance(LIFE + 1);
    // A retry: the old object is removed at once, so the client need not wait an hour.
    const second = ok(await put(s.deps, ws, up, 1));
    expect(s.fake.held.has(first.key)).toBe(false);
    expect(await holds()).toBe(STEP_BYTES[0]);
    // The slow write under the first address lands now, after its removal; then the second lands too.
    s.fake.land(first.key, STEP_BYTES[0]);
    expect(await holds()).toBe(STEP_BYTES[0]);
    s.fake.land(second.key, STEP_BYTES[0]);
    expect(await holds()).toBe(STEP_BYTES[0]);
    // Past the first's late window it still counts, until the second pass removes it again and forgets it.
    s.setNow(first.expiresAt + LATE_LANDING_MS + 1);
    expect(await holds()).toBe(STEP_BYTES[0]);
    expect(await dueDirect(s.deps)).toEqual({ firstPass: 0, secondPass: 1, landed: 0 });
    expect(await sweepDirect(s.deps, { workspaceId: ws, limit: 5 })).toMatchObject({ secondPass: 1 });
    expect(s.fake.held.has(first.key)).toBe(false);
    expect(await holds()).toBe(0);
    expect(await rowsOfWs(s.deps, ws)).toHaveLength(1);
  });

  it("three addresses for one step at once, the fourth within the hour busy; each retry counts exactly one step more, until its window ends and the second pass runs", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const open = await usageOf(s.deps, ws);
    const extra = async () => (await usageOf(s.deps, ws)).uploads - open.uploads;
    const made = [];
    for (let i = 0; i < MAX_PUTS_PER_NUMBER; i++) {
      made.push(ok(await put(s.deps, ws, up, 1)));
      expect(await extra()).toBe(i * STEP_BYTES[0]);
      expect(await extra()).toBe(await counted(s.deps, ws));
      s.advance(LIFE + 1);
    }
    expect(await put(s.deps, ws, up, 1)).toEqual({ ok: false, reason: "busy" });
    // Another step is not held back by it.
    expect((await put(s.deps, ws, up, 2)).ok).toBe(true);
    // The first two windows end: the second pass removes their objects again and forgets them; the count falls back.
    s.setNow(made[1].expiresAt + LATE_LANDING_MS + 1);
    await sweepDirect(s.deps, { workspaceId: ws, limit: 10 });
    expect(await extra()).toBe(0);
    // A full hour after the first, a fourth address may be given.
    s.setNow(T0 + LATE_LANDING_MS + 1);
    expect((await put(s.deps, ws, up, 1)).ok).toBe(true);
  });

  it("the SQL and the TS rule agree in every state of every kind of owner", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const closing = await openUpload(s.deps, s.a.token);
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, closing.id]);
    const upB = await openUpload(s.deps, s.b.token);
    const owners: DirectOwner[] = [up, closing, { kind: "upload", id: "up_" + "9".repeat(24) }, upB, { kind: "media", id: "med_" + "8".repeat(24) }];
    const states: [number | null, string | null, number | null, number | null][] = [
      [null, null, null, null],
      [T0, "e".repeat(24), null, null],
      [null, null, T0, null],
      [null, null, T0, T0],
      [null, null, T0, T0 + LIFE + LATE_LANDING_MS],
    ];
    let n = 100;
    for (const o of owners)
      for (const [landed, by, deleted, removed] of states)
        for (const type of o.kind === "upload" ? ["image/png", "image/jpeg"] : ["image/png", "image/jpeg", "image/gif", "video/mp4"])
          for (const age of [0, 1]) {
            // Two rows of one number, an older and a newer, so "newest" means something.
            n += age === 0 ? 1 : 0;
            const c = (n * 2 + age).toString(16).padStart(24, "0");
            const key = o.kind === "upload" ? claimedStepKey(o.id, n, c, type === "image/png" ? "png" : "jpg") : partKey(o.id, n, c);
            await s.deps.db.run(
              "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at, landed_at, landed_by, deleted_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
              // The older row of each pair was cleared early by a retry (claimed and removed at once).
              ["put_" + c, ws, o.kind, o.id, n, c, key, n, SHA, type, T0 + age, T0 + age + LIFE, age === 0 ? null : landed, age === 0 ? null : by, age === 0 ? T0 : deleted, age === 0 ? T0 : removed],
            );
          }
    const without = await counted(s.deps, ws);
    expect(without).toBeGreaterThan(0);
    // Steps the open upload holds already (sent the classic way, or reused): their newest rows count too (card U5).
    const rowsOfUp = await s.deps.db.all<{ n: number }>("SELECT DISTINCT n FROM direct_put WHERE owner_id = ? ORDER BY n", [up.id]);
    for (const r of rowsOfUp.filter((_, i) => i % 2 === 0)) {
      await s.deps.db.run("INSERT INTO upload_step (upload_id, n, image_key, bytes, stored_at) VALUES (?, ?, ?, 1, ?)", [up.id, r.n, `u/${up.id}/step-${String(r.n).padStart(3, "0")}.png`, T0]);
    }
    expect(await counted(s.deps, ws)).toBeGreaterThan(without);
    const rule = directCountedBytes;
    const row = { ownerKind: "upload" as const, landedAt: null, removedAt: null, expiresAt: T0, bytes: 5 };
    const plain = { stepHeld: false };
    expect(rule(row, { uploadOpen: true, newest: true, ...plain })).toBe(0);
    expect(rule(row, { uploadOpen: true, newest: true, stepHeld: true })).toBe(5);
    expect(rule(row, { uploadOpen: true, newest: false, ...plain })).toBe(5);
    expect(rule(row, { uploadOpen: false, newest: true, ...plain })).toBe(5);
    expect(rule({ ...row, ownerKind: "media" }, { uploadOpen: true, newest: true, ...plain })).toBe(5);
    expect(rule({ ...row, landedAt: 1 }, { uploadOpen: false, newest: false, stepHeld: true })).toBe(0);
    expect(rule({ ...row, removedAt: T0 + LATE_LANDING_MS - 1 }, { uploadOpen: false, newest: false, ...plain })).toBe(5);
    expect(rule({ ...row, removedAt: T0 + LATE_LANDING_MS }, { uploadOpen: false, newest: false, ...plain })).toBe(0);
  });
});

describe("adopt", () => {
  it("two adopts of the same row at the same moment: exactly one marks it, applies its statements and reports it", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const item = await openItem(s.deps, s.a.token);
    const p = ok(await put(s.deps, ws, item, 0));
    const stmts = (rows: { id: string }[], _at: number, by: string) =>
      rows.map((r) => ({ sql: `UPDATE media SET title = coalesce(title, '') || 'x' WHERE id = ? AND ${landedGuard(r.id, ws, by).sql}`, params: [item.id, ...landedGuard(r.id, ws, by).params] }));
    const [one, two] = await Promise.all([adopt(s.deps, ws, item, [p.id], stmts), adopt(s.deps, ws, item, [p.id], stmts)]);
    expect(one.length + two.length).toBe(1);
    expect((await s.deps.db.first<{ title: string }>("SELECT title FROM media WHERE id = ?", [item.id]))!.title).toBe("x");
    const row = await rowOf(s.deps, p.id);
    expect([row.landed_at, row.landed_by]).toEqual([T0, (one[0] ?? two[0]).landedBy]);
  });

  it("takes only the caller's rows of that owner, never a row too close to the clean-up, and costs three calls", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const item = await openItem(s.deps, s.a.token);
    const p0 = ok(await put(s.deps, ws, item, 0));
    const p1 = ok(await put(s.deps, ws, item, 1));
    const itemB = await openItem(s.deps, s.b.token);
    const pB = ok(await put(s.deps, s.b.workspaceId, itemB, 0));
    expect((await openPuts(s.deps, ws, item)).map((r) => [r.n, r.key])).toEqual([[0, p0.key], [1, p1.key]]);
    const m = metered(s.deps);
    expect((await adopt(m.deps, ws, item, [p0.id, pB.id])).map((r) => r.id)).toEqual([p0.id]);
    expect(m.calls()).toBe(3);
    expect((await rowOf(s.deps, pB.id)).landed_at).toBeNull();
    expect(await adopt(s.deps, s.b.workspaceId, item, [p1.id])).toEqual([]);
    s.advance(LIFE + LATE_LANDING_MS - ADOPT_MARGIN_MS + 1);
    expect(await adopt(s.deps, ws, item, [p1.id])).toEqual([]);
  });

  it("abort then commit: forget claims every row first, and an adopt after it takes none", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const p = ok(await put(s.deps, ws, up, 1));
    expect(await forget(s.deps, ws, up)).toEqual({ keys: [p.key], removed: 1 });
    expect(await adopt(s.deps, ws, up, [p.id])).toEqual([]);
    expect(await rowOf(s.deps, p.id)).toMatchObject({ landed_at: null, deleted_at: T0, removed_at: T0 });
  });

  it("commit then abort: a landed row's object is never removed, and its row goes", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const p = ok(await put(s.deps, ws, up, 1));
    const q = ok(await put(s.deps, ws, up, 2));
    expect(await adopt(s.deps, ws, up, [p.id])).toHaveLength(1);
    expect(await forget(s.deps, ws, up)).toEqual({ keys: [q.key], removed: 1 });
    expect(s.fake.removed).toEqual([q.key]);
    expect((await rowsOfWs(s.deps, ws)).map((r) => r.id)).toEqual([q.id]);
  });

  it("an owner that was aborted or deleted takes nothing, though its rows were not claimed yet", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const item = await openItem(s.deps, s.a.token);
    const p = ok(await put(s.deps, ws, up, 1));
    const q = ok(await put(s.deps, ws, item, 0));
    await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [T0, up.id]);
    await s.deps.db.run("UPDATE media SET state = 'closing' WHERE id = ?", [item.id]);
    expect(await adopt(s.deps, ws, up, [p.id])).toEqual([]);
    expect(await adopt(s.deps, ws, item, [q.id])).toEqual([]);
  });

  it("sweep then adopt: a row the clean-up claimed never lands, even on a slow clock", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const item = await openItem(s.deps, s.a.token);
    const p = ok(await put(s.deps, ws, item, 0));
    s.advance(LIFE + LATE_LANDING_MS + 1);
    expect((await sweepDirect(s.deps, { limit: 5 })).firstPass).toBe(1);
    expect(await adopt({ ...s.deps, now: () => T0 + 1000 }, ws, item, [p.id])).toEqual([]);
    expect(s.fake.removed).toEqual([p.key]);
  });

  it("adopt then sweep: a row that lands between the clean-up's read and its claim keeps its object", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const item = await openItem(s.deps, s.a.token);
    const p = ok(await put(s.deps, ws, item, 0));
    s.advance(LIFE + LATE_LANDING_MS + 1);
    const realRun = s.deps.db.run.bind(s.deps.db);
    const slow: Deps = { ...s.deps, db: { all: s.deps.db.all.bind(s.deps.db), first: s.deps.db.first.bind(s.deps.db), batch: s.deps.db.batch.bind(s.deps.db), run: realRun }, now: () => T0 + 1000 };
    let landed: unknown[] | null = null;
    s.deps.db.run = async (sql, params) => {
      if (sql.startsWith("UPDATE direct_put SET deleted_at") && landed === null) landed = await adopt(slow, ws, item, [p.id]);
      return realRun(sql, params);
    };
    const r = await sweepDirect(s.deps, { limit: 5 });
    s.deps.db.run = realRun;
    expect(landed).toHaveLength(1);
    expect([r.firstPass, r.failed]).toEqual([0, 0]);
    expect(s.fake.removed).toEqual([]);
    expect(await rowOf(s.deps, p.id)).toMatchObject({ landed_at: T0 + 1000, deleted_at: null });
  });
});

describe("the clean-up", () => {
  it("claims then removes in the first pass, removes again and forgets in the second an hour later, and never touches a landed row's object", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const up = await openUpload(s.deps, s.a.token);
    const old = ok(await put(s.deps, ws, up, 1));
    s.advance(1000);
    const landed = ok(await put(s.deps, ws, up, 2));
    await adopt(s.deps, ws, up, [landed.id]);
    s.advance(1000);
    const young = ok(await put(s.deps, ws, up, 3));
    s.setNow(T0 + LIFE + LATE_LANDING_MS);
    expect((await sweepDirect(s.deps, { limit: 10 })).looked).toBe(0);
    s.advance(1);
    expect(await dueDirect(s.deps)).toEqual({ firstPass: 1, secondPass: 0, landed: 0 });
    const m = metered(s.deps);
    expect(await sweepDirect(m.deps, { limit: 10 })).toEqual({ looked: 1, firstPass: 1, secondPass: 0, landed: 0, failed: 0, more: false });
    // The read, the claim, the removal and the batch.
    expect(m.calls()).toBe(4);
    expect(await rowOf(s.deps, old.id)).toMatchObject({ deleted_at: s.now(), removed_at: s.now() });
    s.advance(2000);
    expect(await sweepDirect(s.deps, { limit: 10 })).toMatchObject({ looked: 2, firstPass: 1, landed: 1 });
    expect(s.fake.removed).toEqual([old.key, young.key]);
    s.advance(LATE_LANDING_MS - 2000);
    expect((await sweepDirect(s.deps, { limit: 10 })).looked).toBe(0);
    s.advance(1);
    expect(await sweepDirect(s.deps, { limit: 10 })).toMatchObject({ looked: 1, secondPass: 1 });
    s.advance(2000);
    expect(await sweepDirect(s.deps, { limit: 10 })).toMatchObject({ looked: 1, secondPass: 1 });
    expect(await rowsOfWs(s.deps, ws)).toEqual([]);
    expect(s.fake.removed).toEqual([old.key, young.key, old.key, young.key]);
  });

  it("a removal that fails leaves its row claimed and counted, for the next run; a run takes at most its limit and says when more remain", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const clip = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    const made = [];
    for (let n = 0; n < 5; n++) {
      made.push(ok(await put(s.deps, ws, clip, n)));
      s.advance(10);
    }
    s.fake.failing.add(made[0].key);
    s.advance(LIFE + LATE_LANDING_MS);
    const before = await usageOf(s.deps, ws);
    expect(await sweepDirect(s.deps, { limit: 3 })).toEqual({ looked: 3, firstPass: 2, secondPass: 0, landed: 0, failed: 1, more: true });
    expect(await rowOf(s.deps, made[0].id)).toMatchObject({ removed_at: null });
    expect((await usageOf(s.deps, ws)).gifBytes).toBe(before.gifBytes - 2 * 2_000_000);
    expect(await sweepDirect(s.deps, { limit: 3 })).toEqual({ looked: 3, firstPass: 2, secondPass: 0, landed: 0, failed: 1, more: false });
    s.fake.failing.clear();
    expect(await sweepDirect(s.deps, { limit: 3 })).toMatchObject({ looked: 1, firstPass: 1, more: false });
    expect((await rowsOfWs(s.deps, ws)).every((r) => r.removed_at !== null)).toBe(true);
  });

  it("rows whose key is not their fields' own never fill a slot; the scheduled step records each in the audit with its stored key and deletes it, removing nothing", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const clip = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    const bad = await unreadableRows(s.deps, ws, clip, 12);
    const good = [ok(await put(s.deps, ws, clip, 0)), ok(await put(s.deps, ws, clip, 1)), ok(await put(s.deps, ws, clip, 2))];
    s.advance(LIFE + LATE_LANDING_MS + 1);
    await openItem(s.deps, s.a.token);
    expect(s.fake.removed).toHaveLength(CREATE_SWEEP_PUTS);
    expect(s.fake.removed.every((k) => good.some((p) => p.key === k))).toBe(true);
    const lines: string[] = [];
    const say = (l: string) => void lines.push(l);
    await scheduledParts(s.deps, NO_OPTS, say, say).direct();
    expect([...s.fake.removed].sort()).toEqual(good.map((p) => p.key).sort());
    const audits = () => s.deps.db.all<Json>("SELECT workspace_id, subject, detail FROM audit WHERE event = 'direct_put_unreadable' ORDER BY subject");
    expect(await audits()).toHaveLength(10);
    await scheduledParts(s.deps, NO_OPTS, say, say).direct();
    const all = await audits();
    expect(all.map((r) => r.subject)).toEqual([...bad].sort());
    for (const r of all) {
      expect(r.workspace_id).toBe(ws);
      expect(JSON.parse(r.detail).storage_key).toMatch(new RegExp(`^m/${clip.id}/part-1[0-9]{2}\\.e{24}$`));
    }
    expect(lines.filter((l) => l.includes("whose key does not match"))).toHaveLength(2);
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put WHERE id IN (SELECT value FROM json_each(?))", [JSON.stringify(bad)]))!.n).toBe(0);
    expect(s.fake.removed.some((k) => k.includes(".eeee"))).toBe(false);
  });

  it("a stored key the audit cannot hold is recorded without it, deleted, and stops neither the scheduled step nor a removal", SLOW, async () => {
    const w = await removalSite(true);
    const { deps, a } = w;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const up = await openUpload(deps, a.token);
    const claim = "6".repeat(24);
    // A run of 32 hex characters: the audit refuses it as a value, as it would a digest.
    const refusedKey = `u/up_${"a".repeat(32)}/step-001.${claim}.png`;
    await deps.db.run(
      "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, 1, ?, ?, 10, ?, 'image/png', 1, 2)",
      ["put_" + claim, a.workspaceId, up.id, claim, refusedKey, SHA],
    );
    await unreadableRows(deps, a.workspaceId, { kind: "media", id: "med_" + "7".repeat(24) }, 2);
    // The scheduled step resolves all three and notes that it ended.
    const lines: string[] = [];
    const say = (l: string) => void lines.push(l);
    await scheduledParts(deps, NO_OPTS, say, say).direct();
    const rows = await deps.db.all<Json>("SELECT subject, detail FROM audit WHERE event = 'direct_put_unreadable' ORDER BY subject");
    expect(rows.map((r) => r.subject)).toEqual(["put_" + "0".repeat(23) + "1", "put_" + "0".repeat(23) + "2", "put_" + claim]);
    expect(rows.find((r) => r.subject === "put_" + claim)!.detail).toBeNull();
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put WHERE workspace_id = ?", [a.workspaceId]))!.n).toBe(0);
    expect((await deps.db.first<{ ended: number | null }>("SELECT last_ended_at AS ended FROM job_run WHERE job = 'direct-sweep'"))!.ended).not.toBeNull();
    // And a removal that meets one completes.
    await deps.db.run(
      "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, 1, ?, ?, 10, ?, 'image/png', 1, 2)",
      ["put_" + "8".repeat(24), a.workspaceId, up.id, "8".repeat(24), refusedKey.replace(claim, "8".repeat(24)), SHA],
    );
    expect((await w.asAdmin("POST", `/api/v1/admin/accounts/${a.userId}/disable`)).status).toBe(204);
    const done = await w.asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([done.status, done.json], done.text).toEqual([200, { deleted: true }]);
    expect(w.fake.removed).toEqual([]);
    err.mockRestore();
  });

  it("several rows read by the clean-up while one lands in between: nothing is removed that run, the others stay claimed and counted, and the next run removes them", async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    const clip = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    const made = [ok(await put(s.deps, ws, clip, 0)), ok(await put(s.deps, ws, clip, 1)), ok(await put(s.deps, ws, clip, 2))];
    s.advance(LIFE + LATE_LANDING_MS + 1);
    const before = await usageOf(s.deps, ws);
    const realRun = s.deps.db.run.bind(s.deps.db);
    const slow: Deps = { ...s.deps, db: { all: s.deps.db.all.bind(s.deps.db), first: s.deps.db.first.bind(s.deps.db), batch: s.deps.db.batch.bind(s.deps.db), run: realRun }, now: () => T0 + 1000 };
    let landed: unknown[] | null = null;
    s.deps.db.run = async (sql, params) => {
      if (sql.startsWith("UPDATE direct_put SET deleted_at") && landed === null) landed = await adopt(slow, ws, clip, [made[1].id]);
      return realRun(sql, params);
    };
    const r = await sweepDirect(s.deps, { limit: 10 });
    s.deps.db.run = realRun;
    expect(landed).toHaveLength(1);
    expect([r.firstPass, r.failed]).toEqual([0, 0]);
    expect(s.fake.removed).toEqual([]);
    expect(await rowOf(s.deps, made[0].id)).toMatchObject({ removed_at: null, landed_at: null });
    expect((await rowOf(s.deps, made[0].id)).deleted_at).not.toBeNull();
    // Still counted: the two claimed rows, less the landed one (its object is its item's own row's now).
    expect((await usageOf(s.deps, ws)).gifBytes).toBe(before.gifBytes - 2_000_000);
    expect(await sweepDirect(s.deps, { limit: 10 })).toMatchObject({ firstPass: 2 });
    expect([...s.fake.removed].sort()).toEqual([made[0].key, made[2].key].sort());
  });

  it("each create's sweep cleans at most CREATE_SWEEP_PUTS rows of the caller's own workspace, and none of another", SLOW, async () => {
    const s = await site();
    const clipA = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    const clipB = await openItem(s.deps, s.b.token, "clip", 20_000_000);
    for (let n = 0; n < 4; n++) {
      ok(await put(s.deps, s.a.workspaceId, clipA, n));
      ok(await put(s.deps, s.b.workspaceId, clipB, n));
    }
    s.advance(LIFE + LATE_LANDING_MS + 1);
    const bKeys = (await rowsOfWs(s.deps, s.b.workspaceId)).map((r) => r.key);
    await openUpload(s.deps, s.a.token);
    expect(s.fake.removed).toHaveLength(CREATE_SWEEP_PUTS);
    await openItem(s.deps, s.a.token);
    expect(s.fake.removed).toHaveLength(2 * CREATE_SWEEP_PUTS);
    expect(s.fake.removed.some((k) => bKeys.includes(k))).toBe(false);
    expect((await rowsOfWs(s.deps, s.b.workspaceId)).map((r) => [r.key, r.deleted_at])).toEqual(bKeys.map((k) => [k, null]));
    for (const r of await rowsOfWs(s.deps, s.a.workspaceId)) s.fake.failing.add(r.key);
    s.advance(LATE_LANDING_MS + 1);
    await openItem(s.deps, s.a.token);
  });

  it("is a step of the Worker's scheduled run with a remover and no signing, within the shared budget, noted as a timer job; its calls are pinned", async () => {
    const s = await site();
    const clips = [await openItem(s.deps, s.a.token, "clip", 20_000_000), await openItem(s.deps, s.a.token, "clip", 20_000_000)];
    for (let i = 0; i < DIRECT_SWEEP_PER_RUN + 3; i++) ok(await put(s.deps, s.a.workspaceId, clips[i % 2], Math.floor(i / 2)));
    s.advance(LIFE + LATE_LANDING_MS + 1);
    expect(s.deps.direct).toBeUndefined();
    const lines: string[] = [];
    const say = (l: string) => void lines.push(l);
    const parts = scheduledParts(s.deps, NO_OPTS, say, say);
    await parts.direct();
    expect(s.fake.removed).toHaveLength(DIRECT_SWEEP_PER_RUN);
    // Started, the read, the claim, a removal per row, the batch, the look for unreadable rows, ended.
    expect(parts.calls()).toBe(DIRECT_SWEEP_PER_RUN + 6);
    expect(lines).toContain("upload clean-up: stopped at its share of the call budget; the next run goes on");
    expect(await s.deps.db.first("SELECT last_ran_at, last_ended_at FROM job_run WHERE job = 'direct-sweep'")).toEqual({ last_ran_at: s.now(), last_ended_at: s.now() });
    // An empty table with signing set: four calls (started, the read, the look, ended).
    const e = await site();
    e.deps.direct = fakeSigner(e.fake.store);
    const quiet: string[] = [];
    const sayQuiet = (l: string) => void quiet.push(l);
    const ep = scheduledParts(e.deps, NO_OPTS, sayQuiet, sayQuiet);
    await ep.direct();
    expect(ep.calls()).toBe(4);
    expect(quiet).toEqual(["Unused upload addresses cleaned up: 0 removed, 0 removed again and forgotten, 0 used ones forgotten."]);
  });

  it("with little of a run's budget left, the step takes only the rows that fit, and says it stopped only when rows remain", async () => {
    const s = await site();
    const clip = await openItem(s.deps, s.a.token, "clip", 20_000_000);
    for (let n = 0; n < 8; n++) ok(await put(s.deps, s.a.workspaceId, clip, n));
    s.advance(LIFE + LATE_LANDING_MS + 1);
    let m = metered(s.deps);
    let r = await sweepDirectWithin(m.deps, (cost) => cost <= 8, 10);
    expect([r.firstPass, r.stoppedEarly]).toEqual([5, true]);
    m = metered(s.deps);
    r = await sweepDirectWithin(m.deps, (cost) => cost <= 3, 10);
    expect([r.looked, r.stoppedEarly, m.calls()]).toEqual([0, true, 0]);
    m = metered(s.deps);
    r = await sweepDirectWithin(m.deps, (cost) => cost <= 8, 3);
    expect([r.firstPass, r.stoppedEarly]).toEqual([3, false]);
  });

  it("on a site whose files are on disk, forget, the clean-up, the removal and the scheduled step make no call", async () => {
    const s = await site({ objects: false });
    const m = metered(s.deps);
    const owner: DirectOwner = { kind: "upload", id: newId("up") };
    expect(await forget(m.deps, s.a.workspaceId, owner)).toEqual({ keys: [], removed: 0 });
    expect(await sweepDirect(m.deps, { limit: 10 })).toMatchObject({ looked: 0 });
    expect(await sweepDirectAll(m.deps)).toMatchObject({ looked: 0 });
    expect(await dueDirect(m.deps)).toEqual({ firstPass: 0, secondPass: 0, landed: 0 });
    expect(await removeWorkspacePuts(m.deps, s.a.workspaceId, () => true)).toBe("done");
    await scheduledParts(m.deps, NO_OPTS, () => {}, () => {}).direct();
    expect(m.calls()).toBe(0);
  });
});

/** A new session of the account, as completing a sign-in makes one. */
async function signInAs(deps: Deps, userId: string): Promise<{ cookie: string; csrf: string }> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, csrf: await csrfFor(made.secret) };
}

async function removalSite(objects: boolean) {
  const ctx = await makeDeps();
  let now = T0;
  ctx.deps.now = () => now;
  const fake = fakeObjects();
  // Only the remover, never a signer: as the Worker whose signing settings are missing or broken.
  if (objects) ctx.deps.directObjects = fake.store;
  const admin = await seedAccount(ctx.deps, { admin: true });
  const a = await seedAccount(ctx.deps, { username: "rook" });
  const b = await seedAccount(ctx.deps, { username: "tess" });
  const session = await signInAs(ctx.deps, admin.userId);
  const asAdmin = (method: string, path: string, json?: unknown) =>
    send(ctx.deps, method, path, { headers: { cookie: session.cookie, "x-csrf-token": session.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin", ...(json === undefined ? {} : JSON_HEADERS) }, body: json === undefined ? undefined : JSON.stringify(json) });
  return { ...ctx, fake, a, b, asAdmin, advance: (ms: number) => (now += ms) };
}

describe("a workspace's removal", () => {
  it("with a remover and no signing: claims, removes each object before its row, waits out the late window saying so, and leaves B alone", SLOW, async () => {
    const w = await removalSite(true);
    const { deps, a, b, fake } = w;
    expect(deps.direct).toBeUndefined();
    const upA = await openUpload(deps, a.token);
    const itemA = await openItem(deps, a.token);
    const upB = await openUpload(deps, b.token);
    const a1 = ok(await put(deps, a.workspaceId, upA, 1));
    const a2 = ok(await put(deps, a.workspaceId, itemA, 0));
    const a3 = ok(await put(deps, a.workspaceId, itemA, 1));
    await adopt(deps, a.workspaceId, itemA, [a3.id]);
    const b1 = ok(await put(deps, b.workspaceId, upB, 1));
    fake.failing.add(a2.key);
    expect((await w.asAdmin("POST", `/api/v1/admin/accounts/${a.userId}/disable`)).status).toBe(204);
    const failed = await w.asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([failed.status, failed.json?.error]).toEqual([500, "cleanup_pending"]);
    // Claimed, not removed: still named and counted.
    const claimed = await rowOf(deps, a2.id);
    expect([claimed.removed_at, claimed.deleted_at === null]).toEqual([null, false]);
    fake.failing.clear();
    const waiting = await w.asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([waiting.status, waiting.json?.status, waiting.json?.waiting, waiting.json?.detail], waiting.text).toEqual([202, "in_progress", "late_uploads", "Almost done. A few files may still arrive for up to an hour, so delete this account once more after that to finish."]);
    expect([...fake.removed].sort()).toEqual([a1.key, a2.key].sort());
    w.advance(LATE_LANDING_MS + LIFE + 1);
    const done = await w.asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([done.status, done.json], done.text).toEqual([200, { deleted: true }]);
    expect(fake.removed.filter((k) => k === a1.key || k === a2.key)).toHaveLength(4);
    expect(fake.removed.includes(a3.key) || fake.removed.includes(b1.key)).toBe(false);
    expect(await rowsOfWs(deps, a.workspaceId)).toEqual([]);
    expect((await rowsOfWs(deps, b.workspaceId)).map((r) => [r.id, r.deleted_at])).toEqual([[b1.id, null]]);
  });

  it("rows whose key is not their fields' own do not hold the removal back: recorded in the audit and deleted without a storage call", SLOW, async () => {
    const w = await removalSite(true);
    const { deps, a, fake } = w;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const clip = await openItem(deps, a.token, "clip", 20_000_000);
    await unreadableRows(deps, a.workspaceId, clip, 12);
    expect((await w.asAdmin("POST", `/api/v1/admin/accounts/${a.userId}/disable`)).status).toBe(204);
    const done = await w.asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([done.status, done.json], done.text).toEqual([200, { deleted: true }]);
    expect(fake.removed).toEqual([]);
    expect(err.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("account removal:") && l.includes("without touching storage"))).toHaveLength(2);
    expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit WHERE event = 'direct_put_unreadable' AND workspace_id = ?", [a.workspaceId]))!.n).toBe(12);
  });

  it("on a site whose files are on disk the last batch takes the rows with the workspace, and no object is asked about", SLOW, async () => {
    const w = await removalSite(false);
    const { deps, a, b } = w;
    const upA = await openUpload(deps, a.token);
    const upB = await openUpload(deps, b.token);
    ok(await put(deps, a.workspaceId, upA, 1));
    const b1 = ok(await put(deps, b.workspaceId, upB, 1));
    expect((await w.asAdmin("POST", `/api/v1/admin/accounts/${a.userId}/disable`)).status).toBe(204);
    const done = await w.asAdmin("DELETE", `/api/v1/admin/accounts/${a.userId}`, { username: "rook" });
    expect([done.status, done.json], done.text).toEqual([200, { deleted: true }]);
    expect(await rowsOfWs(deps, a.workspaceId)).toEqual([]);
    expect((await rowsOfWs(deps, b.workspaceId)).map((r) => r.id)).toEqual([b1.id]);
  });
});

describe("a database migration 0034 has not reached yet", () => {
  it("every existing flow works as before, the module finds nothing and writes nothing, and the migration then adds the table", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0034");
    const { deps } = before;
    deps.directObjects = fakeObjects().store;
    const a = await seedAccount(deps, { username: "rook" });
    expect((await uploadTour(deps, a.token, fixtures.v3)).steps).toBe(3);
    const up = await openUpload(deps, a.token);
    const item = await openItem(deps, a.token);
    const u = await usageOf(deps, a.workspaceId);
    expect(await put(deps, a.workspaceId, up, 1)).toEqual({ ok: false, reason: "before" });
    expect(await openPuts(deps, a.workspaceId, item)).toEqual([]);
    expect(await adopt(deps, a.workspaceId, item, ["put_" + "0".repeat(24)])).toEqual([]);
    expect(await forget(deps, a.workspaceId, item)).toEqual({ keys: [], removed: 0 });
    expect(await sweepDirect(deps, { limit: 5 })).toMatchObject({ looked: 0 });
    expect(await dueDirect(deps)).toEqual({ firstPass: 0, secondPass: 0, landed: 0 });
    expect(await removeWorkspacePuts(deps, a.workspaceId, () => true)).toBe("done");
    const usage = await send(deps, "GET", "/api/v1/usage", { token: a.token });
    expect([usage.status, usage.json.used_bytes]).toEqual([200, u.used]);
    expect(await before.migrate()).toEqual(["0034_direct_put.sql", "0035_stamp_shape.sql", "0036_direct_checking.sql", "0037_jobs.sql", "0038_stamped.sql", "0039_recorded_click.sql", "0040_publish_reuse.sql", "0041_media_replace.sql", "0042_kept_version.sql", "0043_hidden_pictures.sql", ...AFTER_0043]);
    expect((await usageOf(deps, a.workspaceId)).used).toBe(u.used);
    expect((await put(deps, a.workspaceId, up, 1)).ok).toBe(true);
  });
});
