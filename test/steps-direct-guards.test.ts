// A tour's step pictures sent straight to storage (Plan 7a, card U5, src/steps-direct.ts), the guards
// U4's reviews asked for, held for steps on both targets: the DIRECT_UPLOADS switch; the rate limits of
// both requests; the one-at-a-time lease of a report; busy apart from address_limit, neither charging
// the rate limit; try_later's retry-after; the cap of open addresses per upload; a store that gives no
// checksum; a report after the upload's age; and the races with a classic send, a commit and an abort.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDirectDeps, seedWorkspace } from "#harness";
import { DIRECT_LIFETIME_SECONDS } from "../src/direct.ts";
import { LATE_LANDING_MS, MAX_OPEN_PUTS, SIGN_MARGIN_MS } from "../src/direct-record.ts";
import type { Deps } from "../src/ports.ts";
import { LIMITS_STEPS, workspaceKey } from "../src/rate.ts";
import { clone, logoPng, putLogo, putStep, send, type Json } from "./bundle.ts";
import { MANIFEST, pictureOf, putRow, sendStepDirect, startUpload, stepAddress, stepLanded } from "./steps-direct-kit.ts";

const SLOW = { timeout: 300_000 };
afterEach(() => vi.restoreAllMocks());

async function site(config?: Parameters<typeof makeDirectDeps>[0]) {
  const s = await makeDirectDeps(config);
  const a = await seedWorkspace(s.deps, "Workspace A");
  return { ...s, a };
}

async function counted(deps: Deps, bucket: string, workspaceId: string): Promise<number> {
  const row = await deps.db.first<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_counter WHERE bucket = ? AND key = ?", [bucket, await workspaceKey(workspaceId)]);
  return row?.n ?? 0;
}

async function fill(deps: Deps, limit: { bucket: string; windowMs: number; most: number }, workspaceId: string): Promise<void> {
  const now = deps.now();
  await deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?) ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = excluded.count", [limit.bucket, await workspaceKey(workspaceId), now - (now % limit.windowMs), limit.most]);
}

/** A manifest of `n` small PNG steps. */
function manySteps(n: number): Json {
  const m = clone(MANIFEST);
  const base = m.steps[0];
  m.steps = Array.from({ length: n }, (_, i) => ({ ...clone(base), image: `step-${String(i + 1).padStart(3, "0")}.png`, width: 64, height: 64, bytes: 120, card: null, notes: [] }));
  return m;
}

/** A JPEG step whose frame header is past the first 64 KiB, so the check reads the whole picture. */
function longJpegManifest(): { manifest: Json; file: Uint8Array } {
  const manifest = clone(MANIFEST);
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

describe("the switch", () => {
  it("off on a site that can sign: steps false, both requests direct_unavailable, and an abort still clears addresses given while it was on", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const given = await stepAddress(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1));
    expect(given.status).toBe(200);
    s.deps.config = { ...s.deps.config, directUploads: undefined };
    expect((await send(s.deps, "GET", "/api/v1/uploads/direct", { token: s.a.token })).json).toEqual({ media: false, steps: false });
    const asked = await stepAddress(s.deps, s.a.token, id, 2, pictureOf(MANIFEST, 2));
    expect([asked.status, asked.json.error]).toEqual([409, "direct_unavailable"]);
    const landed = await stepLanded(s.deps, s.a.token, id, 1, given.json.address_id);
    expect([landed.status, landed.json.error]).toEqual([409, "direct_unavailable"]);
    expect((await send(s.deps, "DELETE", `/api/v1/uploads/${id}`, { token: s.a.token })).status).toBe(204);
    expect((await putRow(s.deps, given.json.address_id))?.removed_at).not.toBeNull();
  });
});

describe("the rate limits and the lease", () => {
  it("addresses are held to their rate limit after the checks that charge nothing; a refused one writes no row", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const before = await counted(s.deps, LIMITS_STEPS.address.bucket, s.a.workspaceId);
    expect((await stepAddress(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1))).status).toBe(200);
    expect(await counted(s.deps, LIMITS_STEPS.address.bucket, s.a.workspaceId)).toBe(before + 1);
    await fill(s.deps, LIMITS_STEPS.address, s.a.workspaceId);
    const r = await stepAddress(s.deps, s.a.token, id, 2, pictureOf(MANIFEST, 2));
    expect([r.status, r.json.error]).toEqual([429, "too_many_items"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await s.deps.db.all("SELECT n FROM direct_put WHERE n = 2")).toEqual([]);
  });

  it("reports are held to their rate limit, failed lookups included, answered 429 with retry-after", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const before = await counted(s.deps, LIMITS_STEPS.landed.bucket, s.a.workspaceId);
    expect((await stepLanded(s.deps, s.a.token, id, 1, "put_" + "0".repeat(24))).json.error).toBe("no_address");
    expect(await counted(s.deps, LIMITS_STEPS.landed.bucket, s.a.workspaceId)).toBe(before + 1);
    await fill(s.deps, LIMITS_STEPS.landed, s.a.workspaceId);
    const r = await stepLanded(s.deps, s.a.token, id, 1, "put_" + "0".repeat(24));
    expect([r.status, r.json.error]).toEqual([429, "too_many_items"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("20 reports of one address at once make one look at the store and at most one whole read; one step row is written, and asked again it is 204", SLOW, async () => {
    const s = await site();
    const { manifest, file } = longJpegManifest();
    const id = (await startUpload(s.deps, s.a.token, manifest)).upload_id as string;
    const asked = await stepAddress(s.deps, s.a.token, id, 1, file);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    const direct = s.deps.direct!;
    let looks = 0;
    let reads = 0;
    s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), inspect: (k, w) => ((looks += 1), direct.inspect(k, w)), remove: (k) => direct.remove(k) };
    const drafts = s.deps.drafts;
    s.deps.drafts = { ...drafts, put: (k, b, m) => drafts.put(k, b, m), delete: (k) => drafts.delete(k), get: (k) => ((reads += 1), drafts.get(k)) };
    const all = await Promise.all(Array.from({ length: 20 }, () => stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id)));
    expect(looks).toBe(1);
    expect(reads).toBe(1);
    for (const r of all) expect([204, 409]).toContain(r.status);
    for (const r of all) if (r.status === 409) expect([r.json.error, Number(r.headers.get("retry-after")) > 0]).toEqual(["checking", true]);
    expect((await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id)).status).toBe(204);
    expect(await s.deps.db.all("SELECT n FROM upload_step WHERE upload_id = ?", [id])).toEqual([{ n: 1 }]);
  });

  for (const failing of ["inspect", "whole read"] as const) {
    it(`the ${failing} throwing: 500, the address stays live, its lease given back, and a retry takes it`, SLOW, async () => {
      const s = await site();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { manifest, file } = longJpegManifest();
      const id = (await startUpload(s.deps, s.a.token, manifest)).upload_id as string;
      const asked = await stepAddress(s.deps, s.a.token, id, 1, file);
      expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
      const direct = s.deps.direct!;
      const drafts = s.deps.drafts;
      if (failing === "inspect") s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), remove: (k) => direct.remove(k), inspect: async () => { throw new Error("the store failed"); } };
      else s.deps.drafts = { ...drafts, put: (k, b, m) => drafts.put(k, b, m), delete: (k) => drafts.delete(k), get: async () => { throw new Error("the store failed"); } };
      expect((await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id)).status).toBe(500);
      const row = await putRow(s.deps, asked.json.address_id);
      expect([row?.landed_at, row?.deleted_at]).toEqual([null, null]);
      s.deps.direct = direct;
      s.deps.drafts = drafts;
      const retry = await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id);
      expect(retry.status, retry.text).toBe(204);
    });
  }
});

describe("busy, address_limit and try_later", () => {
  it("busy while an address of the step still works, with the seconds until it stops; address_limit after three in an hour, with the real wait; neither charges the rate limit", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 2);
    expect((await stepAddress(s.deps, s.a.token, id, 1, picture)).status).toBe(200);
    s.setNow(start + 20_000);
    const charged = await counted(s.deps, LIMITS_STEPS.address.bucket, s.a.workspaceId);
    const busy = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect([busy.status, busy.json.error, Number(busy.headers.get("retry-after"))]).toEqual([429, "busy", (DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS - 20_000) / 1000 + 1]);
    expect(await counted(s.deps, LIMITS_STEPS.address.bucket, s.a.workspaceId)).toBe(charged);
    s.setNow(start + 4 * 60_000);
    expect((await stepAddress(s.deps, s.a.token, id, 1, picture)).status).toBe(200);
    s.setNow(start + 8 * 60_000);
    expect((await stepAddress(s.deps, s.a.token, id, 1, picture)).status).toBe(200);
    s.setNow(start + 12 * 60_000);
    const before = await counted(s.deps, LIMITS_STEPS.address.bucket, s.a.workspaceId);
    const limited = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect([limited.status, limited.json.error, Number(limited.headers.get("retry-after"))]).toEqual([429, "address_limit", (LATE_LANDING_MS - 12 * 60_000) / 1000]);
    expect(await counted(s.deps, LIMITS_STEPS.address.bucket, s.a.workspaceId)).toBe(before);
  });

  it(`address_limit when the upload holds ${MAX_OPEN_PUTS} open addresses, with a wait no longer than an hour and an address's life`, SLOW, async () => {
    const s = await site();
    const m = manySteps(MAX_OPEN_PUTS + 1);
    const id = (await startUpload(s.deps, s.a.token, m)).upload_id as string;
    for (let n = 1; n <= MAX_OPEN_PUTS; n++) expect((await stepAddress(s.deps, s.a.token, id, n, pictureOf(m, n))).status).toBe(200);
    const r = await stepAddress(s.deps, s.a.token, id, MAX_OPEN_PUTS + 1, pictureOf(m, MAX_OPEN_PUTS + 1));
    expect([r.status, r.json.error]).toEqual([429, "address_limit"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(r.headers.get("retry-after"))).toBeLessThanOrEqual(3600 + DIRECT_LIFETIME_SECONDS + 60);
    // The step goes the classic way meanwhile, and the upload still commits.
    for (let n = 1; n <= MAX_OPEN_PUTS + 1; n++) expect((await putStep(s.deps, s.a.token, id, n, pictureOf(m, n))).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    expect((await send(s.deps, "POST", `/api/v1/uploads/${id}/commit`, { token: s.a.token })).status).toBe(201);
  });

  it("try_later carries retry-after: 60", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 2);
    expect((await stepAddress(s.deps, s.a.token, id, 1, picture)).status).toBe(200);
    const direct = s.deps.direct!;
    s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), inspect: (k, w) => direct.inspect(k, w), remove: async () => { throw new Error("the store refused"); } };
    s.setNow(start + 4 * 60_000);
    const r = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect([r.status, r.json.error, r.headers.get("retry-after")]).toEqual([503, "try_later", "60"]);
  });
});

describe("the checksum, the age and the races", () => {
  it("a store that gives no checksum: the picture is removed and answered direct_unavailable, said once in the log; the step may still come the classic way", SLOW, async () => {
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
    const s = await site();
    for (const f of [1, 2]) {
      const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
      const picture = pictureOf(MANIFEST, 1, f);
      const asked = await stepAddress(s.deps, s.a.token, id, 1, picture);
      const key = (await putRow(s.deps, asked.json.address_id))!.key;
      await s.plant(key, picture, "image/png", {}, null);
      const r = await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id);
      expect([r.status, r.json.error]).toEqual([409, "direct_unavailable"]);
      expect(await s.stored(key)).toBeNull();
      expect((await putStep(s.deps, s.a.token, id, 1, picture)).status).toBe(204);
    }
    expect(said.filter((l) => /checksum/i.test(l)).length).toBeLessThanOrEqual(1);
  });

  it("the step sent the classic way after its address was given: a report is part_held, the object removed, the classic picture kept", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const direct = pictureOf(MANIFEST, 1, 4);
    const asked = await stepAddress(s.deps, s.a.token, id, 1, direct);
    expect((await s.sendPut(asked.json.url, asked.json.headers, direct)).status).toBe(200);
    expect((await putStep(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1, 5))).status).toBe(204);
    const r = await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id);
    expect([r.status, r.json.error]).toEqual([409, "part_held"]);
    const row = await putRow(s.deps, asked.json.address_id);
    expect(row?.removed_at).not.toBeNull();
    expect(await s.stored(row!.key)).toBeNull();
    const step = await s.deps.db.first<{ image_key: string }>("SELECT image_key FROM upload_step WHERE upload_id = ? AND n = 1", [id]);
    expect(step?.image_key).toBe(`u/${id}/${MANIFEST.steps[0].image}`);
  });

  it("a classic send of the step between the look and the batch wins: nothing adopted, nothing taken twice, part_held, the object removed", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 4);
    const asked = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
    const realBatch = s.deps.db.batch.bind(s.deps.db);
    s.deps.db.batch = async (stmts) => {
      if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) {
        s.deps.db.batch = realBatch;
        expect((await putStep(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1, 5))).status).toBe(204);
      }
      return realBatch(stmts);
    };
    const r = await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id);
    s.deps.db.batch = realBatch;
    expect([r.status, r.json.error]).toEqual([409, "part_held"]);
    const row = await putRow(s.deps, asked.json.address_id);
    expect([row?.landed_at, row?.removed_at === null]).toEqual([null, false]);
    expect(await s.deps.db.all("SELECT image_key FROM upload_step WHERE upload_id = ?", [id])).toEqual([{ image_key: `u/${id}/${MANIFEST.steps[0].image}` }]);
  });

  for (const meanwhile of ["closed (committed or swept)", "aborted"] as const) {
    it(`a report racing the upload being ${meanwhile}: nothing taken, not found, the address resolved`, SLOW, async () => {
      const s = await site();
      const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
      const picture = pictureOf(MANIFEST, 1, 4);
      const asked = await stepAddress(s.deps, s.a.token, id, 1, picture);
      expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
      const realBatch = s.deps.db.batch.bind(s.deps.db);
      s.deps.db.batch = async (stmts) => {
        if (stmts.some((x) => x.sql.startsWith("UPDATE direct_put SET landed_at"))) {
          s.deps.db.batch = realBatch;
          if (meanwhile === "aborted") expect((await send(s.deps, "DELETE", `/api/v1/uploads/${id}`, { token: s.a.token })).status).toBe(204);
          else await s.deps.db.run("UPDATE upload SET closing_at = ? WHERE id = ?", [s.deps.now(), id]);
        }
        return realBatch(stmts);
      };
      const r = await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id);
      s.deps.db.batch = realBatch;
      expect([r.status, r.json.error]).toEqual([404, "not_found"]);
      const row = await putRow(s.deps, asked.json.address_id);
      expect(row?.landed_at ?? null).toBeNull();
      expect(row === null || row.removed_at !== null).toBe(true);
      expect(await s.stored(row?.key ?? "none")).toBeNull();
    });
  }

  it("an address reported for another step of the same upload, or for another upload of the same workspace, is no_address and changes nothing", SLOW, async () => {
    const s = await site();
    const x = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const y = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 1);
    const asked = await stepAddress(s.deps, s.a.token, x, 1, picture);
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
    expect((await stepLanded(s.deps, s.a.token, y, 1, asked.json.address_id)).json.error).toBe("no_address");
    expect((await stepLanded(s.deps, s.a.token, x, 2, asked.json.address_id)).json.error).toBe("no_address");
    expect((await putRow(s.deps, asked.json.address_id))?.deleted_at).toBeNull();
    expect((await stepLanded(s.deps, s.a.token, x, 1, asked.json.address_id)).status).toBe(204);
    expect(await s.deps.db.all("SELECT upload_id, n FROM upload_step ORDER BY upload_id")).toEqual([{ upload_id: x, n: 1 }]);
  });

  it("a whole tour of steps sent straight to storage commits in one piece after a report was lost and sent again", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (let n = 1; n <= 3; n++) {
      const r = await sendStepDirect(s, s.a.token, id, n, pictureOf(MANIFEST, n, 6));
      expect(r.landed.status).toBe(204);
      expect((await stepLanded(s.deps, s.a.token, id, n, r.address.json.address_id)).status).toBe(204);
    }
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    expect((await send(s.deps, "POST", `/api/v1/uploads/${id}/commit`, { token: s.a.token })).status).toBe(201);
  });
});
