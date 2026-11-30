// Images and clips sent straight to storage (Plan 7a, card U4, src/media-direct.ts), the guards a
// review asked for, on both targets: the DIRECT_UPLOADS switch; the rate limit and the one-at-a-time
// lease of a report; a repeated report of a part that was taken; busy apart from address_limit, and
// neither charging the rate limit; try_later's retry-after; no billing gate (as the classic send);
// a store that gives no checksum; the loose-claim bound of an adoption; a report after the item's
// age; the monitor of the clean-up; and the cases the reviews named. Written before the changes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDirectDeps, seedAccount, seedWorkspace } from "#harness";
import { DIRECT_LIFETIME_SECONDS, DIRECT_UPLOADS_PROBLEM, directUploadsSetting } from "../src/direct.ts";
import { LATE_LANDING_MS, MAX_OPEN_PUTS, SIGN_MARGIN_MS } from "../src/direct-record.ts";
import { MAX_LOOSE_CLAIMS, MEDIA_MAX_AGE_MS, PART_BYTES } from "../src/media.ts";
import * as mediaDirect from "../src/media-direct.ts";
import { expectedJobs } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
import type { Deps } from "../src/ports.ts";
import { LIMITS_MEDIA, workspaceKey } from "../src/rate.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { ORIGIN, send, sha256Hex } from "./bundle.ts";
import { withBilling } from "./fake-stripe.ts";
import { CLIP, IMAGE, addressFor, askAddress, commitItem, deleteItem, fileOf, partOf, putPart, sayLanded, sendDirect, startItem } from "./media-direct-kit.ts";

const SLOW = { timeout: 300_000 };
afterEach(() => vi.restoreAllMocks());

async function site(config?: Parameters<typeof makeDirectDeps>[0]) {
  const s = await makeDirectDeps(config);
  const a = await seedWorkspace(s.deps, "Workspace A");
  return { ...s, a };
}

/** The count in a rate bucket for the workspace, in the current window. */
async function counted(deps: Deps, bucket: string, workspaceId: string): Promise<number> {
  const row = await deps.db.first<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_counter WHERE bucket = ? AND key = ?", [bucket, await workspaceKey(workspaceId)]);
  return row?.n ?? 0;
}

async function fill(deps: Deps, limit: { bucket: string; windowMs: number; most: number }, workspaceId: string): Promise<void> {
  const now = deps.now();
  await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [limit.bucket, await workspaceKey(workspaceId), now - (now % limit.windowMs), limit.most]);
}

/** A JPEG whose frame header is past the first 64 KiB, so part 0's check reads the whole part. */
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

const rowOf = (deps: Deps, id: string) => deps.db.first<{ landed_at: number | null; deleted_at: number | null; removed_at: number | null; key: string }>("SELECT landed_at, deleted_at, removed_at, key FROM direct_put WHERE id = ?", [id]);

describe("the switch, DIRECT_UPLOADS", () => {
  it("is on only for exactly on; off, empty and unset are off without a word; any other value is off with its one line", () => {
    expect(directUploadsSetting("on")).toEqual({ on: true, problem: null });
    for (const v of [undefined, null, "", "off"]) expect(directUploadsSetting(v), String(v)).toEqual({ on: false, problem: null });
    for (const v of ["On", "ON", " on", "on ", "yes", "true", "1", 1, true]) expect(directUploadsSetting(v), String(v)).toEqual({ on: false, problem: DIRECT_UPLOADS_PROBLEM });
    expect(DIRECT_UPLOADS_PROBLEM).not.toMatch(/=/);
  });

  it("off on a site that can sign: the capability says false, both requests direct_unavailable, and a delete still clears addresses given while it was on", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 1);
    const given = await addressFor(s.deps, s.a.token, item.id, 0, partOf(file, 0));
    expect(given.status).toBe(200);
    s.deps.config = { ...s.deps.config, directUploads: undefined };
    expect((await send(s.deps, "GET", "/api/v1/uploads/direct", { token: s.a.token })).json).toEqual({ media: false, steps: false });
    const asked = await addressFor(s.deps, s.a.token, item.id, 1, partOf(file, 1));
    expect([asked.status, asked.json.error]).toEqual([409, "direct_unavailable"]);
    const landed = await sayLanded(s.deps, s.a.token, item.id, 0, given.json.address_id);
    expect([landed.status, landed.json.error]).toEqual([409, "direct_unavailable"]);
    expect((await deleteItem(s.deps, s.a.token, item.id)).status).toBe(204);
    expect((await rowOf(s.deps, given.json.address_id))?.removed_at).not.toBeNull();
  });
});

describe("a report: its rate limit and its lease", () => {
  it("20 reports of one address at once make one look at the store and at most one whole read; none is superseded, and asked again it is 204", SLOW, async () => {
    const s = await site();
    const spec = { kind: "image" as const, content_type: "image/jpeg", bytes: 200_000, width: 300, height: 200 };
    const file = longJpeg(300, 200, 200_000);
    const item = await startItem(s.deps, s.a.token, spec);
    const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    const direct = s.deps.direct!;
    let looks = 0;
    let reads = 0;
    s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), inspect: (k, w) => ((looks += 1), direct.inspect(k, w)), remove: (k) => direct.remove(k) };
    const drafts = s.deps.drafts;
    s.deps.drafts = { ...drafts, put: (k, b, m) => drafts.put(k, b, m), delete: (k) => drafts.delete(k), get: (k) => ((reads += 1), drafts.get(k)) };
    const all = await Promise.all(Array.from({ length: 20 }, () => sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id)));
    expect(looks).toBe(1);
    expect(reads).toBeLessThanOrEqual(1);
    for (const r of all) expect([204, 409]).toContain(r.status);
    for (const r of all) if (r.status === 409) expect(r.json.error).toBe("checking");
    expect(all.filter((r) => r.status === 204).length).toBeGreaterThanOrEqual(1);
    for (const r of all) if (r.status === 409) expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id)).status).toBe(204);
  });

  it("reports are held to a rate limit, failed lookups included, answered 429 with retry-after", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const limit = (LIMITS_MEDIA as Record<string, { bucket: string; windowMs: number; most: number }>).landed;
    expect(limit).toBeDefined();
    const before = await counted(s.deps, limit.bucket, s.a.workspaceId);
    expect((await sayLanded(s.deps, s.a.token, item.id, 0, "put_" + "0".repeat(24))).json.error).toBe("no_address");
    expect(await counted(s.deps, limit.bucket, s.a.workspaceId)).toBe(before + 1);
    await fill(s.deps, limit, s.a.workspaceId);
    const r = await sayLanded(s.deps, s.a.token, item.id, 0, "put_" + "0".repeat(24));
    expect([r.status, r.json.error]).toEqual([429, "too_many_items"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("the capability is held to a light rate limit", SLOW, async () => {
    const s = await site();
    const limit = (LIMITS_MEDIA as Record<string, { bucket: string; windowMs: number; most: number }>).capability;
    expect(limit).toBeDefined();
    await fill(s.deps, limit, s.a.workspaceId);
    const r = await send(s.deps, "GET", "/api/v1/uploads/direct", { token: s.a.token });
    expect([r.status, r.json.error]).toEqual([429, "too_many_items"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("the whole-part read stops at the part's size, whatever the stream holds", async () => {
    const read = (mediaDirect as Record<string, unknown>).readUpTo as ((body: ReadableStream<Uint8Array>, max: number) => Promise<Uint8Array | "too_large">) | undefined;
    expect(read).toBeTypeOf("function");
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void ((pulled += 1), c.enqueue(new Uint8Array(1000))), cancel: () => void (cancelled = true) });
    expect(await read!(endless, 2500)).toBe("too_large");
    expect(pulled).toBeLessThanOrEqual(4);
    expect(cancelled).toBe(true);
    const small = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array([1, 2, 3])), c.close()) });
    expect(await read!(small, 3)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("a report of a part that was taken meanwhile by the same address answers 204, never superseded", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 3);
    const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    // Two at once: neither is superseded.
    const two = await Promise.all([sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id), sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id)]);
    for (const r of two) expect(r.json?.error).not.toBe("superseded");
    expect(two.some((r) => r.status === 204)).toBe(true);
    // Taken by the same address between this report's look and its batch (as a report whose lease ran out would see it): 204.
    const other = await startItem(s.deps, s.a.token, IMAGE);
    const again = await addressFor(s.deps, s.a.token, other.id, 0, file);
    expect((await s.sendPut(again.json.url, again.json.headers, file)).status).toBe(200);
    const row = (await s.deps.db.first<{ claim: string }>("SELECT claim FROM direct_put WHERE id = ?", [again.json.address_id]))!;
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) {
        s.deps.db.batch = realBatch;
        await realBatch([
          { sql: "UPDATE direct_put SET landed_at = ?, landed_by = ? WHERE id = ?", params: [s.deps.now(), "c".repeat(24), again.json.address_id] },
          { sql: "INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) VALUES (?, 0, ?, NULL, ?, ?, ?, 1)", params: [other.id, row.claim, file.byteLength, s.deps.now(), s.deps.now()] },
        ]);
      }
      await realBatch(stmts);
    };
    const r = await sayLanded(s.deps, s.a.token, other.id, 0, again.json.address_id);
    s.deps.db.batch = realBatch;
    expect(r.status, r.text).toBe(204);
  });
});

describe("busy and address_limit", () => {
  it("busy while an address of the part still works, with the seconds until it stops; address_limit after three in an hour, with the real wait; neither charges the part rate limit", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 2);
    expect((await addressFor(s.deps, s.a.token, item.id, 0, file)).status).toBe(200);
    s.setNow(start + 20_000);
    const parts = await counted(s.deps, LIMITS_MEDIA.part.bucket, s.a.workspaceId);
    const busy = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect([busy.status, busy.json.error]).toEqual([429, "busy"]);
    // Until the address's row stops (its two minutes and the minute to sign it), when a new one may be asked for.
    expect(Number(busy.headers.get("retry-after"))).toBe((DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS - 20_000) / 1000 + 1);
    expect(await counted(s.deps, LIMITS_MEDIA.part.bucket, s.a.workspaceId)).toBe(parts);
    s.setNow(start + 4 * 60_000);
    expect((await addressFor(s.deps, s.a.token, item.id, 0, file)).status).toBe(200);
    s.setNow(start + 8 * 60_000);
    expect((await addressFor(s.deps, s.a.token, item.id, 0, file)).status).toBe(200);
    s.setNow(start + 12 * 60_000);
    const before = await counted(s.deps, LIMITS_MEDIA.part.bucket, s.a.workspaceId);
    const limited = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect([limited.status, limited.json.error]).toEqual([429, "address_limit"]);
    // The first of the three goes out of the hour 60 - 12 minutes from now.
    expect(Number(limited.headers.get("retry-after"))).toBe((LATE_LANDING_MS - 12 * 60_000) / 1000);
    expect(await counted(s.deps, LIMITS_MEDIA.part.bucket, s.a.workspaceId)).toBe(before);
  });

  it(`address_limit when the item holds ${MAX_OPEN_PUTS} open addresses`, SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const spec = { kind: "clip" as const, content_type: "video/mp4", bytes: (MAX_OPEN_PUTS + 1) * PART_BYTES, width: 10, height: 10, duration_ms: 1000 };
    const item = await startItem(s.deps, s.a.token, spec);
    const file = fileOf(spec, 1);
    for (let n = 0; n < MAX_OPEN_PUTS; n++) expect((await addressFor(s.deps, s.a.token, item.id, n, partOf(file, n))).status).toBe(200);
    const r = await addressFor(s.deps, s.a.token, item.id, MAX_OPEN_PUTS, partOf(file, MAX_OPEN_PUTS));
    expect([r.status, r.json.error]).toEqual([429, "address_limit"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(r.headers.get("retry-after"))).toBeLessThanOrEqual(3600 + DIRECT_LIFETIME_SECONDS + 60);
  });

  it("try_later carries retry-after: 60", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 2);
    expect((await addressFor(s.deps, s.a.token, item.id, 0, file)).status).toBe(200);
    const direct = s.deps.direct!;
    s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), inspect: (k, w) => direct.inspect(k, w), remove: async () => { throw new Error("the store refused"); } };
    s.setNow(start + 4 * 60_000);
    const r = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect([r.status, r.json.error, r.headers.get("retry-after")]).toEqual([503, "try_later", "60"]);
  });
});

describe("billing, the checksum, the loose claims and the item's age", () => {
  it("a read-only workspace may finish an open item straight to storage, as it may the classic way", SLOW, async () => {
    const s = await site();
    const owner = await seedAccount(s.deps);
    const item = await startItem(s.deps, owner.token, IMAGE);
    withBilling(s.deps);
    await s.deps.db.run("UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'canceled', subscription_ended_at = ? WHERE id = ?", [s.deps.now() - 86_400_000, owner.workspaceId]);
    expect((await send(s.deps, "POST", "/api/v1/media", { token: owner.token, body: JSON.stringify(IMAGE), headers: { "content-type": "application/json" } })).json.error).toBe("subscription_ended");
    const r = await sendDirect(s, owner.token, item.id, 0, fileOf(IMAGE, 1));
    expect(r.landed.status, r.landed.text).toBe(204);
    expect((await commitItem(s.deps, owner.token, item.id)).status).toBe(200);
  });

  it("a store that gives no checksum: the part is removed and answered direct_unavailable, said once in the log; the item may still get the part the classic way", SLOW, async () => {
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
    const s = await site();
    for (const fill of [1, 2]) {
      const item = await startItem(s.deps, s.a.token, IMAGE);
      const file = fileOf(IMAGE, fill);
      const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
      const key = (await rowOf(s.deps, asked.json.address_id))!.key;
      await s.plant(key, file, "image/png", {}, null);
      const r = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
      expect([r.status, r.json.error]).toEqual([409, "direct_unavailable"]);
      const row = await rowOf(s.deps, asked.json.address_id);
      expect(row?.removed_at).not.toBeNull();
      expect(await s.stored(key)).toBeNull();
      expect((await putPart(s.deps, s.a.token, item.id, 0, file)).status).toBe(204);
    }
    expect(said.filter((l) => /checksum/i.test(l))).toHaveLength(1);
  });

  it(`an adoption keeps the item's loose claims to ${MAX_LOOSE_CLAIMS}, as a classic send does: refused with 429 while they cannot be removed, taken once they are`, SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 4);
    const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    // The part sent the classic way meanwhile, and the item at its bound of loose claims.
    expect((await putPart(s.deps, s.a.token, item.id, 0, fileOf(IMAGE, 5))).status).toBe(204);
    const now = s.deps.now();
    for (let i = 0; i < MAX_LOOSE_CLAIMS; i++) {
      await s.deps.db.run("INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) VALUES (?, 0, ?, NULL, ?, ?, ?, 0)", [item.id, (i + 1).toString(16).padStart(24, "9"), IMAGE.bytes, now, now]);
    }
    const drafts = s.deps.drafts;
    vi.spyOn(console, "error").mockImplementation(() => {});
    s.deps.drafts = { ...drafts, get: (k) => drafts.get(k), put: (k, b, m) => drafts.put(k, b, m), delete: async () => { throw new Error("the store refused"); } };
    const refused = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
    expect([refused.status, refused.json.error]).toEqual([429, "too_many_items"]);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    const loose = await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media_object WHERE media_id = ? AND current = 0", [item.id]);
    expect(loose?.n).toBeLessThanOrEqual(MAX_LOOSE_CLAIMS + 1);
    expect((await rowOf(s.deps, asked.json.address_id))?.deleted_at).toBeNull();
    s.deps.drafts = drafts;
    const taken = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
    expect(taken.status, taken.text).toBe(204);
  });

  it("a report after the item's age: not found, and the address resolved at once", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 1);
    const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    s.setNow(start + MEDIA_MAX_AGE_MS + 60_000);
    const r = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
    expect([r.status, r.json.error]).toEqual([404, "not_found"]);
    const row = await rowOf(s.deps, asked.json.address_id);
    expect(row?.removed_at).not.toBeNull();
    expect(await s.stored(row!.key)).toBeNull();
  });

  it("the monitor expects the clean-up of upload addresses only where DIRECT_UPLOADS is on", () => {
    const ctx = (directUploads: boolean) => ({ billing: false, mailOn: false, directUploads }) as unknown as CheckContext;
    expect(expectedJobs(ctx(true))).toContain("direct-sweep");
    expect(expectedJobs(ctx(false))).not.toContain("direct-sweep");
  });
});

describe("the cases the reviews named", () => {
  it("an address id of one item of the workspace, reported for another item of the same workspace, is no_address and changes nothing", SLOW, async () => {
    const s = await site();
    const x = await startItem(s.deps, s.a.token, IMAGE);
    const y = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 1);
    const asked = await addressFor(s.deps, s.a.token, x.id, 0, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    const r = await sayLanded(s.deps, s.a.token, y.id, 0, asked.json.address_id);
    expect([r.status, r.json.error]).toEqual([404, "no_address"]);
    expect((await rowOf(s.deps, asked.json.address_id))?.deleted_at).toBeNull();
    expect((await sayLanded(s.deps, s.a.token, x.id, 0, asked.json.address_id)).status).toBe(204);
  });

  it("a report racing the commit: the item goes online inside the batch, so nothing is taken, already_online, the address resolved", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 1);
    const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    expect((await putPart(s.deps, s.a.token, item.id, 0, fileOf(IMAGE, 2))).status).toBe(204);
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) await s.deps.db.run("UPDATE media SET state = 'online', online_at = ? WHERE id = ?", [s.deps.now(), item.id]);
      await realBatch(stmts);
    };
    const r = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
    s.deps.db.batch = realBatch;
    expect([r.status, r.json.error]).toEqual([409, "already_online"]);
    expect((await rowOf(s.deps, asked.json.address_id))?.removed_at).not.toBeNull();
  });

  it("a report from a session without the anti-forgery value is refused, as every change", SLOW, async () => {
    const s = await site();
    const acct = await seedAccount(s.deps, { admin: true });
    const made = (await redeemSignInCode(s.deps, await createSignInCode(s.deps, acct.userId), null, null))!;
    const item = await startItem(s.deps, acct.token, IMAGE);
    const r = await sayLanded(s.deps, "", item.id, 0, "put_" + "0".repeat(24), { cookie: `${SESSION_COOKIE}=${made.secret}`, origin: ORIGIN });
    expect(r.status).toBe(403);
    void csrfFor;
  });

  for (const failing of ["inspect", "whole read"] as const) {
    it(`the ${failing} throwing: 500, the address stays live, and a retry takes it`, SLOW, async () => {
      const s = await site();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const spec = { kind: "image" as const, content_type: "image/jpeg", bytes: 200_000, width: 300, height: 200 };
      const file = longJpeg(300, 200, 200_000);
      const item = await startItem(s.deps, s.a.token, spec);
      const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
      expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
      const direct = s.deps.direct!;
      const drafts = s.deps.drafts;
      if (failing === "inspect") s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), remove: (k) => direct.remove(k), inspect: async () => { throw new Error("the store failed"); } };
      else s.deps.drafts = { ...drafts, put: (k, b, m) => drafts.put(k, b, m), delete: (k) => drafts.delete(k), get: async () => { throw new Error("the store failed"); } };
      const r = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
      expect(r.status).toBe(500);
      const row = await rowOf(s.deps, asked.json.address_id);
      expect([row?.landed_at, row?.deleted_at]).toEqual([null, null]);
      s.deps.direct = direct;
      s.deps.drafts = drafts;
      const retry = await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id);
      expect(retry.status, retry.text).toBe(204);
    });
  }
});
