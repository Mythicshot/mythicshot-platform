// Images and clips sent straight to storage (Plan 7a, card U4, src/media-direct.ts), on both targets,
// against the stand-in storage of U2 (Node) and the local binding behind the signing shim (Worker):
// the capability; an item sent wholly straight to storage, and mixed with parts sent the classic way,
// finishing and serving exactly as a classic one; every check before an address; every refusal of
// what landed, each resolving the row and removing the object; the count of the allowance at each
// step; retries and the three-an-hour rule; a delete clearing the addresses; and the address never
// logged, audited, cached or public. The cross-workspace cases are in test/media-direct-isolation.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDirectDeps, seedAccount, seedWorkspace, HOSTILE_LABELS } from "#harness";
import { DIRECT_LIFETIME_SECONDS } from "../src/direct.ts";
import { LATE_LANDING_MS, MAX_PUTS_PER_NUMBER, SIGN_MARGIN_MS, sweepDirect } from "../src/direct-record.ts";
import { PART_BYTES } from "../src/media.ts";
import type { Deps } from "../src/ports.ts";
import { usageOf } from "../src/usage.ts";
import { mp4, png, send, sha256Hex, type Call } from "./bundle.ts";
import {
  CLIP,
  IMAGE,
  JSON_HEADERS,
  addressFor,
  askAddress,
  commitItem,
  deleteItem,
  fileOf,
  partOf,
  putPart,
  sayLanded,
  sendDirect,
  startItem,
  type DirectSite,
} from "./media-direct-kit.ts";

const SLOW = { timeout: 300_000 };

/** Every line written to the console during a test. */
let said: string[];

afterEach(() => vi.restoreAllMocks());

function listen(): void {
  said = [];
  for (const level of ["log", "error", "warn", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
  }
}

async function site(config?: Parameters<typeof makeDirectDeps>[0]) {
  const s = await makeDirectDeps(config);
  const a = await seedWorkspace(s.deps, "Workspace A");
  return { ...s, a };
}

/** The row of an address, as stored. */
async function rowOf(deps: Deps, id: string) {
  return deps.db.first<{ landed_at: number | null; deleted_at: number | null; removed_at: number | null; key: string; bytes: number }>("SELECT landed_at, deleted_at, removed_at, key, bytes FROM direct_put WHERE id = ?", [id]);
}

/** The bytes the site serves for a finished item at `path`. */
async function served(deps: Deps, path: string): Promise<Call> {
  return send(deps, "GET", path);
}

const extOf: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "video/mp4": "mp4" };

describe("whether a server takes parts straight to storage", () => {
  it("true only where the private store can sign: false on a site whose files are on disk or with no signer, and the two requests then say direct_unavailable", SLOW, async () => {
    const plain = await makeDeps();
    const a = await seedWorkspace(plain.deps, "Plain");
    const cap = await send(plain.deps, "GET", "/api/v1/uploads/direct", { token: a.token });
    expect([cap.status, cap.json]).toEqual([200, { media: false, steps: false }]);
    expect(cap.headers.get("cache-control")).toBe("no-store");
    const item = await startItem(plain.deps, a.token, IMAGE);
    const file = fileOf(IMAGE);
    const asked = await addressFor(plain.deps, a.token, item.id, 0, file);
    expect([asked.status, asked.json.error]).toEqual([409, "direct_unavailable"]);
    const landed = await sayLanded(plain.deps, a.token, item.id, 0, "put_" + "0".repeat(24));
    expect([landed.status, landed.json.error]).toEqual([409, "direct_unavailable"]);
    // The classic send goes on as before on the same item.
    expect((await putPart(plain.deps, a.token, item.id, 0, file)).status).toBe(204);
    expect((await commitItem(plain.deps, a.token, item.id)).status).toBe(200);

    const s = await site();
    expect((await send(s.deps, "GET", "/api/v1/uploads/direct", { token: s.a.token })).json).toEqual({ media: true, steps: false });
    // Without a credential: nothing.
    expect((await send(s.deps, "GET", "/api/v1/uploads/direct")).status).toBe(401);
  });
});

describe("an item sent straight to storage", () => {
  it("a clip of three parts, every part straight to storage: finishes, counts and serves exactly as a classic one, byte for byte", SLOW, async () => {
    const s = await site();
    const classic = await startItem(s.deps, s.a.token, CLIP);
    const direct = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 5);
    for (let n = 0; n < classic.parts; n++) expect((await putPart(s.deps, s.a.token, classic.id, n, partOf(file, n))).status).toBe(204);
    for (let n = 0; n < direct.parts; n++) {
      const r = await sendDirect(s, s.a.token, direct.id, n, partOf(file, n));
      expect(r.put.status).toBe(200);
      expect(r.landed.status, r.landed.text).toBe(204);
      expect(r.landed.text).toBe("");
    }
    // Every address taken: nothing counts beside the items' own bytes, the same for both.
    const usage = await usageOf(s.deps, s.a.workspaceId);
    expect(usage.used).toBe(2 * CLIP.bytes);
    const one = await commitItem(s.deps, s.a.token, classic.id);
    const two = await commitItem(s.deps, s.a.token, direct.id);
    expect([one.status, two.status]).toEqual([200, 200]);
    const a = await served(s.deps, `${one.json.path}.mp4`);
    const b = await served(s.deps, `${two.json.path}.mp4`);
    expect(a.status).toBe(200);
    expect(b.bytes).toEqual(file);
    expect(b.bytes).toEqual(a.bytes);
    // The same headers, but for each item's own link id in them and its own ETag (made from the item).
    const headersOf = (c: Call, link: string) => [...c.headers.entries()].filter(([k]) => k !== "etag").map(([k, v]) => [k, v.split(link).join("<link>")]).sort();
    expect(headersOf(b, two.json.link_id)).toEqual(headersOf(a, one.json.link_id));
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(2 * CLIP.bytes);
  });

  it("mixed in one item: some parts the classic way, some straight to storage, in any order, finishes and serves the whole file", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 11);
    expect((await sendDirect(s, s.a.token, item.id, 1, partOf(file, 1))).landed.status).toBe(204);
    expect((await putPart(s.deps, s.a.token, item.id, 2, partOf(file, 2))).status).toBe(204);
    expect((await sendDirect(s, s.a.token, item.id, 0, partOf(file, 0))).landed.status).toBe(204);
    const done = await commitItem(s.deps, s.a.token, item.id);
    expect(done.status, done.text).toBe(200);
    expect((await served(s.deps, `${done.json.path}.mp4`)).bytes).toEqual(file);
  });

  it("a part taken straight to storage may be replaced the classic way, as a classic part is; the replaced object is removed", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const first = fileOf(IMAGE, 1);
    const second = fileOf(IMAGE, 2);
    const r = await sendDirect(s, s.a.token, item.id, 0, first);
    const key = (await rowOf(s.deps, r.address.json.address_id))!.key;
    expect(await s.stored(key)).not.toBeNull();
    expect((await putPart(s.deps, s.a.token, item.id, 0, second)).status).toBe(204);
    expect(await s.stored(key)).toBeNull();
    const done = await commitItem(s.deps, s.a.token, item.id);
    expect((await served(s.deps, `${done.json.path}.png`)).bytes).toEqual(second);
  });

  it("the answer to an address: the address, exactly the headers to send, when it stops working, its id; never cached, never public, never logged or audited", SLOW, async () => {
    listen();
    const s = await site({ publicImageBase: "https://images.example.com" });
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 4);
    const asked = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect(asked.status).toBe(200);
    expect(Object.keys(asked.json).sort()).toEqual(["address_id", "expires_at", "headers", "url"]);
    expect(asked.json.address_id).toMatch(/^put_[0-9a-f]{24}$/);
    expect(asked.headers.get("cache-control")).toBe("no-store");
    const url = new URL(asked.json.url);
    expect(url.protocol).toBe("https:");
    expect(url.host).toBe(`${s.accountId}.r2.cloudflarestorage.com`);
    expect(url.pathname).toMatch(new RegExp(`^/${s.privateBucket}/m/${item.id}/part-000\\.[0-9a-f]{24}$`));
    expect(asked.json.url).not.toContain("images.example.com");
    expect(asked.json.headers).toEqual({ "content-length": String(file.byteLength), "content-type": "image/png", "if-none-match": "*", "x-amz-checksum-sha256": btoa(String.fromCharCode(...(await sha256Hex(file)).match(/../g)!.map((h) => parseInt(h, 16)))) });
    expect(asked.json.expires_at).toBeLessThanOrEqual(s.deps.now() + DIRECT_LIFETIME_SECONDS * 1000);
    expect(asked.json.expires_at).toBeGreaterThan(s.deps.now());
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    expect((await sayLanded(s.deps, s.a.token, item.id, 0, asked.json.address_id)).status).toBe(204);
    const signature = url.searchParams.get("X-Amz-Signature")!;
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    for (const line of said) {
      expect(line).not.toContain(signature);
      expect(line).not.toContain(s.secret);
      expect(line).not.toMatch(/X-Amz-/i);
    }
    const audit = JSON.stringify(await s.deps.db.all("SELECT * FROM audit"));
    expect(audit).not.toContain(signature);
    expect(audit).not.toMatch(/X-Amz-/i);
    // Nothing of it in any table either.
    const tables = await s.deps.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'");
    for (const t of tables) expect(JSON.stringify(await s.deps.db.all(`SELECT * FROM "${t.name}"`)), t.name).not.toContain(signature);
    // The public store is untouched.
    expect(await s.publicKeys()).toEqual([]);
  });
});

describe("the checks before an address", () => {
  it("the declared length, the SHA-256, the body and the part number are checked as a classic send checks them", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP);
    const sha = await sha256Hex(partOf(file, 0));
    const ask = (n: number | string, body: unknown) => askAddress(s.deps, s.a.token, item.id, n, body);
    const wrong = await ask(0, { bytes: PART_BYTES - 1, sha256: sha });
    expect([wrong.status, wrong.json]).toEqual([400, { error: "bad_part", detail: `part 0 must be exactly ${PART_BYTES} bytes` }]);
    const last = await ask(2, { bytes: PART_BYTES, sha256: sha });
    expect([last.status, last.json.detail]).toEqual([400, `part 2 must be exactly ${CLIP.bytes - 2 * PART_BYTES} bytes`]);
    expect((await ask(0, { bytes: PART_BYTES, sha256: "zz" })).json.error).toBe("bad_request");
    expect((await ask(0, { bytes: "2000000", sha256: sha })).json.error).toBe("bad_request");
    expect((await ask(0, [])).json.error).toBe("bad_request");
    expect((await send(s.deps, "POST", `/api/v1/media/${item.id}/parts/0/address`, { token: s.a.token, body: "not json", headers: JSON_HEADERS })).json.error).toBe("bad_request");
    expect((await send(s.deps, "POST", `/api/v1/media/${item.id}/parts/0/address`, { token: s.a.token, body: JSON.stringify({ pad: "x".repeat(2000) }), headers: JSON_HEADERS })).status).toBe(413);
    for (const n of ["3", "-1", "01", "x"]) expect((await ask(n, { bytes: PART_BYTES, sha256: sha })).json).toEqual({ error: "not_found", detail: "no such part" });
    // Nothing was recorded for any of them.
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });

  it("a part held already, sent either way, takes no address; a live address makes a second one busy, and an expired one is cleared and replaced", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 2);
    expect((await putPart(s.deps, s.a.token, item.id, 0, partOf(file, 0))).status).toBe(204);
    const held = await addressFor(s.deps, s.a.token, item.id, 0, partOf(file, 0));
    expect([held.status, held.json.error]).toEqual([409, "part_held"]);
    expect((await sendDirect(s, s.a.token, item.id, 1, partOf(file, 1))).landed.status).toBe(204);
    expect((await addressFor(s.deps, s.a.token, item.id, 1, partOf(file, 1))).json.error).toBe("part_held");
    // A live address: busy, with when to ask again.
    const first = await addressFor(s.deps, s.a.token, item.id, 2, partOf(file, 2));
    expect(first.status).toBe(200);
    const again = await addressFor(s.deps, s.a.token, item.id, 2, partOf(file, 2));
    // The address's row lives its two minutes and the minute to sign it: then a new one may be asked for.
    expect([again.status, again.json.error, again.headers.get("retry-after")]).toEqual([429, "busy", String((DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS) / 1000 + 1)]);
    // A write landed with the first, but it is never reported; once the address has stopped
    // working, the next ask clears it (its object removed first) and gives a new one.
    expect((await s.sendPut(first.json.url, first.json.headers, partOf(file, 2))).status).toBe(200);
    const firstKey = (await rowOf(s.deps, first.json.address_id))!.key;
    s.setNow(start + 4 * 60_000);
    const fresh = await addressFor(s.deps, s.a.token, item.id, 2, partOf(file, 2));
    expect(fresh.status, fresh.text).toBe(200);
    expect(await s.stored(firstKey)).toBeNull();
    expect((await rowOf(s.deps, first.json.address_id))?.removed_at).not.toBeNull();
    // The old address cannot be reported any more; the new one can.
    expect((await sayLanded(s.deps, s.a.token, item.id, 2, first.json.address_id)).json.error).toBe("superseded");
    expect((await s.sendPut(fresh.json.url, fresh.json.headers, partOf(file, 2))).status).toBe(200);
    expect((await sayLanded(s.deps, s.a.token, item.id, 2, fresh.json.address_id)).status).toBe(204);
    expect((await commitItem(s.deps, s.a.token, item.id)).status).toBe(200);
  });

  it(`a part gets at most ${MAX_PUTS_PER_NUMBER} addresses an hour (address_limit), whatever became of them, and each one counts until the clean-up`, SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 6);
    const baseline = (await usageOf(s.deps, s.a.workspaceId)).used;
    for (let i = 0; i < MAX_PUTS_PER_NUMBER; i++) {
      s.setNow(start + i * 4 * 60_000);
      expect((await addressFor(s.deps, s.a.token, item.id, 0, file)).status).toBe(200);
      // Each address counts the part's bytes beside the item's own, until it is taken or cleaned up.
      expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(baseline + (i + 1) * file.byteLength);
    }
    s.setNow(start + MAX_PUTS_PER_NUMBER * 4 * 60_000);
    const refused = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect([refused.status, refused.json.error]).toEqual([429, "address_limit"]);
    // The part goes the classic way meanwhile, as the client falls back.
    expect((await putPart(s.deps, s.a.token, item.id, 0, file)).status).toBe(204);
    expect((await commitItem(s.deps, s.a.token, item.id)).status).toBe(200);
    // Past the late window twice, the clean-up removes them and the count is the item's alone.
    s.setNow(start + 3 * LATE_LANDING_MS);
    await sweepDirect(s.deps, { limit: 50 });
    await sweepDirect(s.deps, { limit: 50 });
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(baseline);
  });

  it("the rate limit of parts holds an address as a send", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const { LIMITS_MEDIA, workspaceKey } = await import("../src/rate.ts");
    const now = s.deps.now();
    const windowStart = now - (now % LIMITS_MEDIA.part.windowMs);
    await s.deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?)", [LIMITS_MEDIA.part.bucket, await workspaceKey(s.a.workspaceId), windowStart, LIMITS_MEDIA.part.most]);
    const r = await addressFor(s.deps, s.a.token, item.id, 0, fileOf(IMAGE));
    expect([r.status, r.json.error]).toEqual([429, "too_many_items"]);
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });
});

describe("what landed is looked at before it is taken", () => {
  /** An item, an address for part 0 of `file`, and the address's row id. */
  async function asked(s: DirectSite & { a: { token: string } }, spec = IMAGE, file = fileOf(IMAGE, 8)) {
    const item = await startItem(s.deps, s.a.token, spec);
    const address = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect(address.status, address.text).toBe(200);
    const key = (await rowOf(s.deps, address.json.address_id))!.key;
    return { item, address, file, key, id: address.json.address_id as string };
  }

  async function expectResolved(s: DirectSite, id: string, key: string) {
    const row = await rowOf(s.deps, id);
    expect(row?.landed_at).toBeNull();
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.removed_at).not.toBeNull();
    expect(await s.stored(key)).toBeNull();
  }

  it("nothing arrived: not_landed, the row resolved; a write that lands after that is never taken", SLOW, async () => {
    const s = await site();
    const x = await asked(s);
    const r = await sayLanded(s.deps, s.a.token, x.item.id, 0, x.id);
    expect([r.status, r.json.error]).toEqual([409, "not_landed"]);
    await expectResolved(s, x.id, x.key);
    // The late write lands in the store but is never taken; the clean-up removes it.
    expect((await s.sendPut(x.address.json.url, x.address.json.headers, x.file)).status).toBe(200);
    expect((await sayLanded(s.deps, s.a.token, x.item.id, 0, x.id)).json.error).toBe("superseded");
    expect((await commitItem(s.deps, s.a.token, x.item.id)).json.error).toBe("incomplete");
  });

  it("the wrong size, other bytes than declared, and a stored checksum that does not match: refused, the row resolved and the object removed", SLOW, async () => {
    const s = await site();
    // A different size at the key (the storage would refuse such a write; planted to stand for one it did not).
    const small = await asked(s);
    await s.plant(small.key, small.file.slice(0, 100), "image/png", {}, null);
    const r1 = await sayLanded(s.deps, s.a.token, small.item.id, 0, small.id);
    expect([r1.status, r1.json]).toEqual([400, { error: "bad_part", detail: `part 0 must be exactly ${IMAGE.bytes} bytes` }]);
    await expectResolved(s, small.id, small.key);
    // The right size, other bytes, with their own checksum kept.
    const other = await asked(s);
    const bytes = fileOf(IMAGE, 99);
    const kept = btoa(String.fromCharCode(...(await sha256Hex(bytes)).match(/../g)!.map((h) => parseInt(h, 16))));
    await s.plant(other.key, bytes, "image/png", {}, kept);
    const r2 = await sayLanded(s.deps, s.a.token, other.item.id, 0, other.id);
    expect([r2.status, r2.json.error]).toEqual([400, "bad_checksum"]);
    await expectResolved(s, other.id, other.key);
    // The right bytes with no checksum kept: not confirmed, so not taken; the store is at fault, so the app is told to send it through the server.
    const none = await asked(s);
    await s.plant(none.key, none.file, "image/png", {}, null);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await sayLanded(s.deps, s.a.token, none.item.id, 0, none.id)).json.error).toBe("direct_unavailable");
    await expectResolved(s, none.id, none.key);
  });

  for (const label of Object.keys(HOSTILE_LABELS) as (keyof typeof HOSTILE_LABELS)[]) {
    it(`a write that stored ${label} with the object: refused (labelled), the row resolved and the object removed`, SLOW, async () => {
      const s = await site();
      const x = await asked(s);
      const put = await s.sendPut(x.address.json.url, { ...x.address.json.headers, [label]: HOSTILE_LABELS[label] }, x.file);
      expect(put.status).toBe(200);
      const r = await sayLanded(s.deps, s.a.token, x.item.id, 0, x.id);
      expect([r.status, r.json.error]).toEqual([400, "labelled"]);
      await expectResolved(s, x.id, x.key);
      expect((await commitItem(s.deps, s.a.token, x.item.id)).json.error).toBe("incomplete");
    });
  }

  it("part 0 that is not a file of the declared type, or of other width and height, is refused as a classic send is (bad_media), with its checksum right", SLOW, async () => {
    const s = await site();
    const wrongType = mp4(IMAGE.bytes, 1);
    const a = await asked(s, IMAGE, wrongType);
    expect((await s.sendPut(a.address.json.url, a.address.json.headers, wrongType)).status).toBe(200);
    const r1 = await sayLanded(s.deps, s.a.token, a.item.id, 0, a.id);
    expect([r1.status, r1.json]).toEqual([400, { error: "bad_media", detail: "part 0 is not a PNG file, which the item was declared as" }]);
    await expectResolved(s, a.id, a.key);
    const wrongSize = png(IMAGE.width + 1, IMAGE.height, IMAGE.bytes, 1);
    const b = await asked(s, IMAGE, wrongSize);
    expect((await s.sendPut(b.address.json.url, b.address.json.headers, wrongSize)).status).toBe(200);
    expect((await sayLanded(s.deps, s.a.token, b.item.id, 0, b.id)).json).toEqual({ error: "bad_media", detail: "the picture's width and height differ from the declared ones" });
    await expectResolved(s, b.id, b.key);
    const nothing = new Uint8Array(IMAGE.bytes).fill(7);
    const c = await asked(s, IMAGE, nothing);
    expect((await s.sendPut(c.address.json.url, c.address.json.headers, nothing)).status).toBe(200);
    expect((await sayLanded(s.deps, s.a.token, c.item.id, 0, c.id)).json.detail).toBe("part 0 does not start like a PNG, JPEG, GIF or MP4 file");
  });

  it("a JPEG whose size is further in than the first bytes looked at is read whole, as a classic send reads it, and taken", SLOW, async () => {
    const s = await site();
    const spec = { kind: "image" as const, content_type: "image/jpeg", bytes: 200_000, width: 300, height: 200 };
    // A long comment segment (0xFFFE) before the frame header, so the size is past the first 64 KiB.
    const be16 = (n: number) => [(n >>> 8) & 255, n & 255];
    const comment = new Uint8Array(70_000);
    const head: number[] = [0xff, 0xd8];
    let at = 0;
    const segs: number[][] = [];
    while (at < comment.length) {
      const take = Math.min(65_000, comment.length - at);
      segs.push([0xff, 0xfe, ...be16(take + 2), ...new Array(take).fill(0x20)]);
      at += take;
    }
    const sof = [0xff, 0xc0, ...be16(17), 8, ...be16(spec.height), ...be16(spec.width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
    const file = new Uint8Array(spec.bytes);
    file.set([...head, ...segs.flat(), ...sof]);
    const plainOk = await startItem(s.deps, s.a.token, spec);
    expect((await putPart(s.deps, s.a.token, plainOk.id, 0, file)).status).toBe(204);
    const item = await startItem(s.deps, s.a.token, spec);
    const r = await sendDirect(s, s.a.token, item.id, 0, file);
    expect(r.landed.status, r.landed.text).toBe(204);
  });

  it("the answer to a report that was lost is the same when it is sent again; an address of another part, or none, is no_address", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 3);
    const r = await sendDirect(s, s.a.token, item.id, 0, partOf(file, 0));
    expect((await sayLanded(s.deps, s.a.token, item.id, 0, r.address.json.address_id)).status).toBe(204);
    expect((await sayLanded(s.deps, s.a.token, item.id, 1, r.address.json.address_id)).json.error).toBe("no_address");
    expect((await sayLanded(s.deps, s.a.token, item.id, 0, "put_" + "1".repeat(24))).json.error).toBe("no_address");
    expect((await send(s.deps, "POST", `/api/v1/media/${item.id}/parts/0/landed`, { token: s.a.token, body: JSON.stringify({ address_id: "nope" }), headers: JSON_HEADERS })).json.error).toBe("bad_request");
  });
});

describe("the item's life around its addresses", () => {
  it("deleting an item clears its addresses at once: their objects removed, nothing of them taken afterwards, the count back once the clean-up has run", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 4);
    expect((await sendDirect(s, s.a.token, item.id, 0, partOf(file, 0))).landed.status).toBe(204);
    const open = await addressFor(s.deps, s.a.token, item.id, 1, partOf(file, 1));
    expect((await s.sendPut(open.json.url, open.json.headers, partOf(file, 1))).status).toBe(200);
    const key = (await rowOf(s.deps, open.json.address_id))!.key;
    expect((await deleteItem(s.deps, s.a.token, item.id)).status).toBe(204);
    expect(await s.stored(key)).toBeNull();
    expect((await s.privateKeys()).filter((k) => k.includes(item.id))).toEqual([]);
    expect((await sayLanded(s.deps, s.a.token, item.id, 1, open.json.address_id)).json.error).toBe("not_found");
    // Removed before its window ended, it counts until the second pass: then nothing is left.
    s.setNow(start + 3 * LATE_LANDING_MS);
    await sweepDirect(s.deps, { limit: 50 });
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(0);
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });

  it("a finished item takes no address and no report", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 1);
    const open = await addressFor(s.deps, s.a.token, item.id, 0, file);
    expect((await putPart(s.deps, s.a.token, item.id, 0, file)).status).toBe(204);
    expect((await commitItem(s.deps, s.a.token, item.id)).status).toBe(200);
    expect((await s.sendPut(open.json.url, open.json.headers, file)).status).toBe(200);
    expect((await sayLanded(s.deps, s.a.token, item.id, 0, open.json.address_id)).json.error).toBe("already_online");
    expect((await addressFor(s.deps, s.a.token, item.id, 0, file)).json.error).toBe("already_online");
  });

  it("an item served after a part landed straight to storage never passes on a label stored with it later", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, IMAGE);
    const file = fileOf(IMAGE, 2);
    const r = await sendDirect(s, s.a.token, item.id, 0, file);
    const done = await commitItem(s.deps, s.a.token, item.id);
    const key = (await rowOf(s.deps, r.address.json.address_id))!.key;
    // Planted after it was taken, as a store's mistake could leave it.
    await s.plant(key, file, "image/png", { "cache-control": HOSTILE_LABELS["cache-control"], "content-disposition": HOSTILE_LABELS["content-disposition"] }, null);
    const got = await served(s.deps, `${done.json.path}.${extOf[IMAGE.content_type]}`);
    expect(got.status).toBe(200);
    expect(got.bytes).toEqual(file);
    expect(got.headers.get("cache-control")).not.toContain("31536000");
    expect(got.headers.get("content-disposition") ?? "").not.toContain("x.html");
  });

  it("an old client that sends only the classic way is untouched on a site that can sign", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 12);
    for (let n = 0; n < item.parts; n++) expect((await putPart(s.deps, s.a.token, item.id, n, partOf(file, n))).status).toBe(204);
    const done = await commitItem(s.deps, s.a.token, item.id);
    expect((await served(s.deps, `${done.json.path}.mp4`)).bytes).toEqual(file);
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });

  it("a session with its anti-forgery value may ask and report, as it may send a part", SLOW, async () => {
    const s = await site();
    const acct = await seedAccount(s.deps, { admin: true });
    const { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } = await import("../src/sessions.ts");
    const made = (await redeemSignInCode(s.deps, await createSignInCode(s.deps, acct.userId), null, null))!;
    const headers = { cookie: `${SESSION_COOKIE}=${made.secret}`, "x-csrf-token": await csrfFor(made.secret), origin: "https://tours.example.com", "sec-fetch-site": "same-origin" };
    const item = await startItem(s.deps, acct.token, IMAGE);
    const file = fileOf(IMAGE, 5);
    const asked = await askAddress(s.deps, "", item.id, 0, { bytes: file.byteLength, sha256: await sha256Hex(file) }, headers);
    expect(asked.status, asked.text).toBe(200);
    expect((await s.sendPut(asked.json.url, asked.json.headers, file)).status).toBe(200);
    expect((await sayLanded(s.deps, "", item.id, 0, asked.json.address_id, headers)).status).toBe(204);
    // Without the anti-forgery value: refused, as every other change.
    const bare = { cookie: headers.cookie, origin: headers.origin };
    expect((await askAddress(s.deps, "", item.id, 0, { bytes: 1, sha256: "a".repeat(64) }, bare)).status).toBe(403);
  });
});
