// A tour's step pictures sent straight to storage (Plan 7a, card U5, src/steps-direct.ts), on both
// targets, against the stand-in storage: the capability; a tour sent wholly straight to storage and
// mixed with steps sent the classic way, committing, publishing and serving exactly as a classic one;
// a replace whose reuse relies on the recorded SHA-256; every check before an address; every refusal
// of what landed; the count of the allowance; abort and expiry clearing the addresses; and the
// address never logged, audited, cached or public. The cross-workspace cases are in
// test/steps-direct-isolation.test.ts, the guards in test/steps-direct-guards.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, makeDirectDeps, seedWorkspace, HOSTILE_LABELS } from "#harness";
import { DIRECT_LIFETIME_SECONDS } from "../src/direct.ts";
import { LATE_LANDING_MS, MAX_PUTS_PER_NUMBER, SIGN_MARGIN_MS, sweepDirect } from "../src/direct-record.ts";
import { UPLOAD_MAX_AGE_MS } from "../src/uploads.ts";
import { usageOf } from "../src/usage.ts";
import { clone, jpeg, logoPng, png, putLogo, putStep, send, sha256Hex, type Call, type Json } from "./bundle.ts";
import {
  JSON_HEADERS,
  MANIFEST,
  NO_STEP,
  askStep,
  pictureOf,
  putRow,
  sendStepDirect,
  startUpload,
  stepAddress,
  stepLanded,
  type DirectSite,
} from "./steps-direct-kit.ts";

const SLOW = { timeout: 300_000 };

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

type Site = DirectSite & { a: { token: string; workspaceId: string } };

const commitOf = (s: Site, id: string) => send(s.deps, "POST", `/api/v1/uploads/${id}/commit`, { token: s.a.token });
const abortOf = (s: Site, id: string) => send(s.deps, "DELETE", `/api/v1/uploads/${id}`, { token: s.a.token });

/** Every step of a committed tour: key, hash, and the draft picture's bytes as served. */
async function stepsOf(s: Site, tourId: string) {
  const rows = await s.deps.db.all<{ id: string; image_key: string; sha256: string | null; position: number }>("SELECT id, image_key, sha256, position FROM step WHERE tour_id = ? ORDER BY position", [tourId]);
  const out = [];
  for (const r of rows) {
    const got = await send(s.deps, "GET", `/api/v1/tours/${tourId}/steps/${r.id}/image`, { token: s.a.token });
    out.push({ ...r, served: got });
  }
  return out;
}

/** A tour published to the end. */
async function publish(s: Site, tourId: string): Promise<Call> {
  let r = await send(s.deps, "POST", `/api/v1/tours/${tourId}/publish`, { token: s.a.token });
  while (r.status === 202) r = await send(s.deps, "POST", `/api/v1/tours/${tourId}/publish`, { token: s.a.token, body: JSON.stringify({ publish_id: r.json.publish_id }), headers: JSON_HEADERS });
  return r;
}

describe("whether a server takes step pictures straight to storage", () => {
  it("steps is true exactly when direct uploads are on with a store that can sign; elsewhere false, and both requests direct_unavailable", SLOW, async () => {
    const plain = await makeDeps();
    const a = await seedWorkspace(plain.deps, "Plain");
    const cap = await send(plain.deps, "GET", "/api/v1/uploads/direct", { token: a.token });
    expect([cap.status, cap.json]).toEqual([200, { media: false, steps: false }]);
    const id = (await startUpload(plain.deps, a.token)).upload_id as string;
    const asked = await stepAddress(plain.deps, a.token, id, 1, pictureOf(MANIFEST, 1));
    expect([asked.status, asked.json.error]).toEqual([409, "direct_unavailable"]);
    const landed = await stepLanded(plain.deps, a.token, id, 1, "put_" + "0".repeat(24));
    expect([landed.status, landed.json.error]).toEqual([409, "direct_unavailable"]);
    // The classic send goes on as before on the same upload, and an abort makes no storage call for addresses.
    expect((await putStep(plain.deps, a.token, id, 1, pictureOf(MANIFEST, 1))).status).toBe(204);
    expect((await send(plain.deps, "DELETE", `/api/v1/uploads/${id}`, { token: a.token })).status).toBe(204);

    const s = await site();
    expect((await send(s.deps, "GET", "/api/v1/uploads/direct", { token: s.a.token })).json).toEqual({ media: true, steps: true });
    const off = await site({ directUploads: undefined });
    expect((await send(off.deps, "GET", "/api/v1/uploads/direct", { token: off.a.token })).json).toEqual({ media: false, steps: false });
  });
});

describe("a tour sent straight to storage", () => {
  it("every step straight to storage: commits, counts, publishes and serves exactly as a classic one, byte for byte, with the recorded hashes", SLOW, async () => {
    const s = await site();
    const classic = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const direct = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (let n = 1; n <= 3; n++) expect((await putStep(s.deps, s.a.token, classic, n, pictureOf(MANIFEST, n, 5))).status).toBe(204);
    for (let n = 1; n <= 3; n++) {
      const r = await sendStepDirect(s, s.a.token, direct, n, pictureOf(MANIFEST, n, 5));
      expect(r.put.status).toBe(200);
      expect([r.landed.status, r.landed.text]).toEqual([204, ""]);
    }
    // A classic send of a step taken straight to storage is already_sent, as a second classic send is.
    expect((await putStep(s.deps, s.a.token, direct, 1, pictureOf(MANIFEST, 1, 5))).json.error).toBe("already_sent");
    const before = await usageOf(s.deps, s.a.workspaceId);
    for (const id of [classic, direct]) expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const one = await commitOf(s, classic);
    const two = await commitOf(s, direct);
    expect([one.status, two.status]).toEqual([201, 201]);
    expect(Object.keys(two.json).sort()).toEqual(Object.keys(one.json).sort());
    const a = await stepsOf(s, one.json.tour_id);
    const b = await stepsOf(s, two.json.tour_id);
    for (let i = 0; i < 3; i++) {
      expect(b[i]!.served.status).toBe(200);
      expect(b[i]!.served.bytes).toEqual(pictureOf(MANIFEST, i + 1, 5));
      expect(b[i]!.served.bytes).toEqual(a[i]!.served.bytes);
      expect(b[i]!.sha256).toBe(await sha256Hex(pictureOf(MANIFEST, i + 1, 5)));
      expect(b[i]!.sha256).toBe(a[i]!.sha256);
      expect(b[i]!.image_key).toMatch(new RegExp(`^u/${direct}/step-00${i + 1}\\.[0-9a-f]{24}\\.${MANIFEST.steps[i].image.slice(-3)}$`));
      const headersOf = (c: Call) => [...c.headers.entries()].filter(([k]) => k !== "etag").sort();
      expect(headersOf(b[i]!.served)).toEqual(headersOf(a[i]!.served));
    }
    // Both counted alike: the steps' bytes and the logo, with no address counting beside them.
    const after = await usageOf(s.deps, s.a.workspaceId);
    const stepBytes = MANIFEST.steps.reduce((n: number, st: Json) => n + st.bytes, 0);
    expect(before.used).toBeGreaterThanOrEqual(after.used);
    expect(after.used).toBe(2 * (stepBytes + 1000));
    expect(await s.deps.db.all("SELECT id FROM direct_put WHERE landed_at IS NULL")).toEqual([]);
    // Published: the public pictures are copied from the draft keys, the same bytes either way.
    expect((await publish(s, one.json.tour_id)).status).toBe(200);
    expect((await publish(s, two.json.tour_id)).status).toBe(200);
    const pub = await s.deps.db.all<{ tour_id: string; n: number }>("SELECT tour_id, count(*) AS n FROM snapshot_object GROUP BY tour_id ORDER BY tour_id");
    // Three pictures and the logo each.
    expect(pub.map((r) => r.n)).toEqual([4, 4]);
    // And the draft keys were written once: every one still there as the store took it.
    for (const st of b) expect((await s.stored(st.image_key))?.bytes).toEqual(st.served.bytes);
  });

  it("mixed in one upload, in any order: some steps classic, some straight to storage, commits and serves every picture", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    expect((await sendStepDirect(s, s.a.token, id, 2, pictureOf(MANIFEST, 2, 11))).landed.status).toBe(204);
    expect((await putStep(s.deps, s.a.token, id, 3, pictureOf(MANIFEST, 3, 11))).status).toBe(204);
    expect((await sendStepDirect(s, s.a.token, id, 1, pictureOf(MANIFEST, 1, 11))).landed.status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const done = await commitOf(s, id);
    expect(done.status, done.text).toBe(201);
    const steps = await stepsOf(s, done.json.tour_id);
    for (let i = 0; i < 3; i++) expect(steps[i]!.served.bytes).toEqual(pictureOf(MANIFEST, i + 1, 11));
  });

  it("a replace reuses pictures taken straight to storage by their recorded hash, sends the rest either way, and an abort of a replace deletes no reused picture", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (let n = 1; n <= 3; n++) expect((await sendStepDirect(s, s.a.token, id, n, pictureOf(MANIFEST, n, 21))).landed.status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const t = (await commitOf(s, id)).json as { tour_id: string; chapter_id: string };
    const target = { kind: "replace", tour_id: t.tour_id, chapter_id: t.chapter_id };
    // Steps 1 and 3 unchanged, step 2 new.
    const changed = pictureOf(MANIFEST, 2, 99);
    const hashes = [await sha256Hex(pictureOf(MANIFEST, 1, 21)), await sha256Hex(changed), await sha256Hex(pictureOf(MANIFEST, 3, 21))];
    const aborted = await startUpload(s.deps, s.a.token, MANIFEST, target, { sha256: hashes });
    expect(aborted.have).toEqual([1, 3]);
    expect((await askStep(s.deps, s.a.token, aborted.upload_id, 1, { bytes: MANIFEST.steps[0].bytes, sha256: hashes[0] })).json.error).toBe("part_held");
    const keysBefore = await s.privateKeys();
    expect((await abortOf(s, aborted.upload_id)).status).toBe(204);
    expect(await s.privateKeys()).toEqual(keysBefore);
    const replace = await startUpload(s.deps, s.a.token, MANIFEST, target, { sha256: hashes });
    expect(replace.have).toEqual([1, 3]);
    expect((await sendStepDirect(s, s.a.token, replace.upload_id, 2, changed)).landed.status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, replace.upload_id, logoPng())).status).toBe(204);
    const done = await commitOf(s, replace.upload_id);
    expect(done.status, done.text).toBe(201);
    const steps = await stepsOf(s, t.tour_id);
    expect(steps.map((x) => x.served.bytes)).toEqual([pictureOf(MANIFEST, 1, 21), changed, pictureOf(MANIFEST, 3, 21)]);
    expect(steps.map((x) => x.sha256)).toEqual(hashes);
  });

  it("the answer to an address: the address, exactly the headers to send, when it stops working, its id; never cached, never public, never logged or audited", SLOW, async () => {
    listen();
    const s = await site({ publicImageBase: "https://images.example.com" });
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 4);
    const asked = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect(asked.status, asked.text).toBe(200);
    expect(Object.keys(asked.json).sort()).toEqual(["address_id", "expires_at", "headers", "url"]);
    expect(asked.headers.get("cache-control")).toBe("no-store");
    const url = new URL(asked.json.url);
    expect(url.host).toBe(`${s.accountId}.r2.cloudflarestorage.com`);
    expect(url.pathname).toMatch(new RegExp(`^/${s.privateBucket}/u/${id}/step-001\\.[0-9a-f]{24}\\.png$`));
    expect(asked.json.url).not.toContain("images.example.com");
    expect(asked.json.headers).toEqual({ "content-length": String(picture.byteLength), "content-type": "image/png", "if-none-match": "*", "x-amz-checksum-sha256": btoa(String.fromCharCode(...(await sha256Hex(picture)).match(/../g)!.map((h) => parseInt(h, 16)))) });
    expect(asked.json.expires_at).toBeLessThanOrEqual(s.deps.now() + DIRECT_LIFETIME_SECONDS * 1000);
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
    // The same address cannot write the key a second time.
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).not.toBe(200);
    expect((await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id)).status).toBe(204);
    const signature = url.searchParams.get("X-Amz-Signature")!;
    for (const line of said) {
      expect(line).not.toContain(signature);
      expect(line).not.toContain(s.secret);
      expect(line).not.toMatch(/X-Amz-/i);
    }
    const tables = await s.deps.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'");
    for (const t of tables) expect(JSON.stringify(await s.deps.db.all(`SELECT * FROM "${t.name}"`)), t.name).not.toContain(signature);
    expect(await s.publicKeys()).toEqual([]);
  });
});

describe("the checks before an address", () => {
  it("the declared length, the SHA-256, the body and the step number are checked as a classic send checks them; nothing is recorded for any of them", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const sha = await sha256Hex(pictureOf(MANIFEST, 1));
    const ask = (n: number | string, body: unknown) => askStep(s.deps, s.a.token, id, n, body);
    const wrong = await ask(1, { bytes: MANIFEST.steps[0].bytes - 1, sha256: sha });
    expect([wrong.status, wrong.json]).toEqual([400, { error: "bad_image", detail: "step 1: image length differs from the manifest's bytes" }]);
    expect((await ask(1, { bytes: MANIFEST.steps[0].bytes, sha256: "zz" })).json.error).toBe("bad_request");
    expect((await ask(1, { bytes: String(MANIFEST.steps[0].bytes), sha256: sha })).json.error).toBe("bad_request");
    expect((await ask(1, [])).json.error).toBe("bad_request");
    expect((await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/address`, { token: s.a.token, body: "not json", headers: JSON_HEADERS })).json.error).toBe("bad_request");
    expect((await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/address`, { token: s.a.token, body: JSON.stringify({ pad: "x".repeat(2000) }), headers: JSON_HEADERS })).status).toBe(413);
    for (const n of ["0", "4", "01", "-1", "x", "1000"]) expect((await ask(n, { bytes: 1, sha256: sha })).json, n).toEqual(NO_STEP);
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });

  it("a step held already, sent either way, takes no address; a live address makes a second one busy, and an expired one is cleared and replaced", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    expect((await putStep(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1))).status).toBe(204);
    const held = await stepAddress(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1));
    expect([held.status, held.json.error]).toEqual([409, "part_held"]);
    expect((await sendStepDirect(s, s.a.token, id, 2, pictureOf(MANIFEST, 2))).landed.status).toBe(204);
    expect((await stepAddress(s.deps, s.a.token, id, 2, pictureOf(MANIFEST, 2))).json.error).toBe("part_held");
    const first = await stepAddress(s.deps, s.a.token, id, 3, pictureOf(MANIFEST, 3));
    expect(first.status).toBe(200);
    const again = await stepAddress(s.deps, s.a.token, id, 3, pictureOf(MANIFEST, 3));
    expect([again.status, again.json.error, again.headers.get("retry-after")]).toEqual([429, "busy", String((DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS) / 1000 + 1)]);
    // A write landed with the first and never reported; once it has stopped working, the next ask clears it and gives a new one.
    expect((await s.sendPut(first.json.url, first.json.headers, pictureOf(MANIFEST, 3))).status).toBe(200);
    const firstKey = (await putRow(s.deps, first.json.address_id))!.key;
    s.setNow(start + 4 * 60_000);
    const fresh = await stepAddress(s.deps, s.a.token, id, 3, pictureOf(MANIFEST, 3));
    expect(fresh.status, fresh.text).toBe(200);
    expect(await s.stored(firstKey)).toBeNull();
    expect((await stepLanded(s.deps, s.a.token, id, 3, first.json.address_id)).json.error).toBe("superseded");
    expect((await s.sendPut(fresh.json.url, fresh.json.headers, pictureOf(MANIFEST, 3))).status).toBe(200);
    expect((await stepLanded(s.deps, s.a.token, id, 3, fresh.json.address_id)).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    expect((await commitOf(s, id)).status).toBe(201);
  });

  it(`a step gets at most ${MAX_PUTS_PER_NUMBER} addresses an hour (address_limit, with the real wait); an address of a step sent the classic way meanwhile counts until the clean-up`, SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 6);
    const open = (await usageOf(s.deps, s.a.workspaceId)).used;
    for (let i = 0; i < MAX_PUTS_PER_NUMBER; i++) {
      s.setNow(start + i * 4 * 60_000);
      const r = await stepAddress(s.deps, s.a.token, id, 1, picture);
      expect(r.status).toBe(200);
      // A retry clears the expired address and counts it until no write can land; the newest is the reservation's.
      expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(open + i * picture.byteLength);
      if (i === MAX_PUTS_PER_NUMBER - 1) expect((await s.sendPut(r.json.url, r.json.headers, picture)).status).toBe(200);
    }
    s.setNow(start + MAX_PUTS_PER_NUMBER * 4 * 60_000);
    const refused = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect([refused.status, refused.json.error, Number(refused.headers.get("retry-after"))]).toEqual([429, "address_limit", (LATE_LANDING_MS - MAX_PUTS_PER_NUMBER * 4 * 60_000) / 1000]);
    // The step goes the classic way, as the client falls back: the last address, whose write landed and
    // was never reported, now counts too, as the held step spends the reservation.
    expect((await putStep(s.deps, s.a.token, id, 1, picture)).status).toBe(204);
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(open + MAX_PUTS_PER_NUMBER * picture.byteLength);
    // Past the late windows the clean-up removes them, and the count is the upload's own.
    s.setNow(start + 3 * LATE_LANDING_MS);
    await sweepDirect(s.deps, { limit: 50 });
    await sweepDirect(s.deps, { limit: 50 });
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(open);
  });
});

describe("what landed is looked at before it is taken", () => {
  async function asked(s: Site, n = 1, picture = pictureOf(MANIFEST, 1, 8), manifest: Json = MANIFEST) {
    const id = (await startUpload(s.deps, s.a.token, manifest)).upload_id as string;
    const address = await askStep(s.deps, s.a.token, id, n, { bytes: picture.byteLength, sha256: await sha256Hex(picture) });
    expect(address.status, address.text).toBe(200);
    const key = (await putRow(s.deps, address.json.address_id))!.key;
    return { id, address, picture, key, put: address.json.address_id as string };
  }

  async function expectResolved(s: Site, put: string, key: string, upload: string) {
    const row = await putRow(s.deps, put);
    expect([row?.landed_at, row?.deleted_at === null, row?.removed_at === null]).toEqual([null, false, false]);
    expect(await s.stored(key)).toBeNull();
    expect(await s.deps.db.all("SELECT n FROM upload_step WHERE upload_id = ?", [upload])).toEqual([]);
  }

  it("nothing arrived: not_landed, the row resolved; a write that lands after that is never taken", SLOW, async () => {
    const s = await site();
    const x = await asked(s);
    const r = await stepLanded(s.deps, s.a.token, x.id, 1, x.put);
    expect([r.status, r.json.error]).toEqual([409, "not_landed"]);
    await expectResolved(s, x.put, x.key, x.id);
    expect((await s.sendPut(x.address.json.url, x.address.json.headers, x.picture)).status).toBe(200);
    expect((await stepLanded(s.deps, s.a.token, x.id, 1, x.put)).json.error).toBe("superseded");
    expect((await commitOf(s, x.id)).json.error).toBe("incomplete");
  });

  it("the wrong size, other bytes than declared, no checksum kept: refused, the row resolved and the object removed", SLOW, async () => {
    const s = await site();
    const small = await asked(s);
    await s.plant(small.key, small.picture.slice(0, 100), "image/png", {}, null);
    const r1 = await stepLanded(s.deps, s.a.token, small.id, 1, small.put);
    expect([r1.status, r1.json]).toEqual([400, { error: "bad_image", detail: "step 1: image length differs from the manifest's bytes" }]);
    await expectResolved(s, small.put, small.key, small.id);
    const other = await asked(s);
    const bytes = pictureOf(MANIFEST, 1, 99);
    const kept = btoa(String.fromCharCode(...(await sha256Hex(bytes)).match(/../g)!.map((h) => parseInt(h, 16))));
    await s.plant(other.key, bytes, "image/png", {}, kept);
    expect((await stepLanded(s.deps, s.a.token, other.id, 1, other.put)).json.error).toBe("bad_checksum");
    await expectResolved(s, other.put, other.key, other.id);
    const none = await asked(s);
    await s.plant(none.key, none.picture, "image/png", {}, null);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await stepLanded(s.deps, s.a.token, none.id, 1, none.put)).json.error).toBe("direct_unavailable");
    await expectResolved(s, none.put, none.key, none.id);
    // The step may still come the classic way.
    expect((await putStep(s.deps, s.a.token, none.id, 1, none.picture)).status).toBe(204);
  });

  for (const label of Object.keys(HOSTILE_LABELS) as (keyof typeof HOSTILE_LABELS)[]) {
    it(`a write that stored ${label} with the picture: refused (labelled), the row resolved and the object removed`, SLOW, async () => {
      const s = await site();
      const x = await asked(s);
      expect((await s.sendPut(x.address.json.url, { ...x.address.json.headers, [label]: HOSTILE_LABELS[label] }, x.picture)).status).toBe(200);
      const r = await stepLanded(s.deps, s.a.token, x.id, 1, x.put);
      expect([r.status, r.json.error]).toEqual([400, "labelled"]);
      await expectResolved(s, x.put, x.key, x.id);
    });
  }

  it("a picture that is not of the declared type or size, or not a picture at all, is refused as a classic send refuses it (bad_image, the same detail), with its checksum right", SLOW, async () => {
    const s = await site();
    const step = MANIFEST.steps[0];
    const cases: [string, Uint8Array][] = [
      ["a JPEG for a PNG step", jpeg(step.width, step.height, step.bytes, 1)],
      ["other width", png(step.width + 1, step.height, step.bytes, 1)],
      ["too wide", png(5000, step.height, step.bytes, 1)],
      ["not a picture", new Uint8Array(step.bytes).fill(7)],
    ];
    const plain = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (const [what, bytes] of cases) {
      const x = await asked(s, 1, bytes);
      expect((await s.sendPut(x.address.json.url, x.address.json.headers, bytes)).status).toBe(200);
      const direct = await stepLanded(s.deps, s.a.token, x.id, 1, x.put);
      const classic = await putStep(s.deps, s.a.token, plain, 1, bytes);
      expect([direct.status, direct.json], what).toEqual([classic.status, classic.json]);
      expect(direct.json.error, what).toBe("bad_image");
      await expectResolved(s, x.put, x.key, x.id);
      expect((await abortOf(s, x.id)).status).toBe(204);
    }
  });

  it("a JPEG whose size is further in than the first bytes looked at is read whole, as a classic send reads it, and taken", SLOW, async () => {
    const s = await site();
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
    const plainOk = (await startUpload(s.deps, s.a.token, manifest)).upload_id as string;
    expect((await putStep(s.deps, s.a.token, plainOk, 1, file)).status).toBe(204);
    const id = (await startUpload(s.deps, s.a.token, manifest)).upload_id as string;
    const r = await sendStepDirect(s, s.a.token, id, 1, file);
    expect(r.landed.status, r.landed.text).toBe(204);
    expect((await putRow(s.deps, r.address.json.address_id))!.key).toMatch(/\.jpg$/);
  });

  it("a lost answer is the same when sent again; an address of another step, or none, is no_address; the recorded hash is the declared and confirmed one", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 3);
    const r = await sendStepDirect(s, s.a.token, id, 1, picture);
    expect((await stepLanded(s.deps, s.a.token, id, 1, r.address.json.address_id)).status).toBe(204);
    expect((await stepLanded(s.deps, s.a.token, id, 2, r.address.json.address_id)).json.error).toBe("no_address");
    expect((await stepLanded(s.deps, s.a.token, id, 1, "put_" + "1".repeat(24))).json.error).toBe("no_address");
    expect((await send(s.deps, "POST", `/api/v1/uploads/${id}/steps/1/landed`, { token: s.a.token, body: JSON.stringify({ address_id: "nope" }), headers: JSON_HEADERS })).json.error).toBe("bad_request");
    const step = await s.deps.db.first<{ image_key: string; sha256: string; bytes: number; stored_at: number | null; reused: number }>("SELECT image_key, sha256, bytes, stored_at, reused FROM upload_step WHERE upload_id = ? AND n = 1", [id]);
    expect(step).toMatchObject({ sha256: await sha256Hex(picture), bytes: picture.byteLength, reused: 0 });
    expect(step!.stored_at).not.toBeNull();
    expect(step!.image_key).toBe((await putRow(s.deps, r.address.json.address_id))!.key);
  });
});

describe("the upload's life around its addresses", () => {
  it("an abort clears its addresses at once: their objects removed, its taken steps' pictures deleted, nothing taken afterwards, the count back once the clean-up has run", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const taken = await sendStepDirect(s, s.a.token, id, 1, pictureOf(MANIFEST, 1, 4));
    const open = await stepAddress(s.deps, s.a.token, id, 2, pictureOf(MANIFEST, 2, 4));
    expect((await s.sendPut(open.json.url, open.json.headers, pictureOf(MANIFEST, 2, 4))).status).toBe(200);
    expect((await abortOf(s, id)).status).toBe(204);
    expect((await s.privateKeys()).filter((k) => k.includes(id))).toEqual([]);
    expect((await putRow(s.deps, open.json.address_id))?.removed_at).not.toBeNull();
    expect(await putRow(s.deps, taken.address.json.address_id)).toBeNull();
    expect((await stepLanded(s.deps, s.a.token, id, 2, open.json.address_id)).json.error).toBe("not_found");
    s.setNow(start + 3 * LATE_LANDING_MS);
    await sweepDirect(s.deps, { limit: 50 });
    expect((await usageOf(s.deps, s.a.workspaceId)).used).toBe(0);
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });

  it("an upload past its age is swept by the next create: its addresses claimed so none can land, counted until the clean-up removes them, and a report of one resolves it", SLOW, async () => {
    const s = await site();
    const start = s.deps.now();
    s.setNow(start);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const taken = await sendStepDirect(s, s.a.token, id, 1, pictureOf(MANIFEST, 1, 4));
    const late = await stepAddress(s.deps, s.a.token, id, 2, pictureOf(MANIFEST, 2, 4));
    expect((await s.sendPut(late.json.url, late.json.headers, pictureOf(MANIFEST, 2, 4))).status).toBe(200);
    const takenKey = (await putRow(s.deps, taken.address.json.address_id))!.key;
    s.setNow(start + UPLOAD_MAX_AGE_MS + 60_000);
    await startUpload(s.deps, s.a.token);
    expect(await s.deps.db.first("SELECT id FROM upload WHERE id = ?", [id])).toBeNull();
    // The taken step's picture went with the upload's own keys; the address is claimed and never taken.
    expect(await s.stored(takenKey)).toBeNull();
    expect((await putRow(s.deps, late.json.address_id))?.deleted_at).not.toBeNull();
    expect((await stepLanded(s.deps, s.a.token, id, 2, late.json.address_id)).json.error).toBe("not_found");
    expect((await putRow(s.deps, late.json.address_id))?.removed_at).not.toBeNull();
  });

  it("a committed upload takes no address and no report, and a leftover address is resolved when reported", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const open = await stepAddress(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1));
    for (let n = 1; n <= 3; n++) expect((await putStep(s.deps, s.a.token, id, n, pictureOf(MANIFEST, n))).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    expect((await commitOf(s, id)).status).toBe(201);
    expect((await s.sendPut(open.json.url, open.json.headers, pictureOf(MANIFEST, 1))).status).toBe(200);
    expect((await stepLanded(s.deps, s.a.token, id, 1, open.json.address_id)).json.error).toBe("not_found");
    const row = await putRow(s.deps, open.json.address_id);
    expect(row?.removed_at).not.toBeNull();
    expect(await s.stored(row!.key)).toBeNull();
    expect((await stepAddress(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1))).json.error).toBe("not_found");
  });

  it("a draft picture served after it landed straight to storage never passes on a label stored with it later", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (let n = 1; n <= 3; n++) expect((await sendStepDirect(s, s.a.token, id, n, pictureOf(MANIFEST, n, 2))).landed.status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const done = await commitOf(s, id);
    const step = (await s.deps.db.first<{ id: string; image_key: string }>("SELECT id, image_key FROM step WHERE tour_id = ? ORDER BY position LIMIT 1", [done.json.tour_id]))!;
    await s.plant(step.image_key, pictureOf(MANIFEST, 1, 2), "image/png", { "cache-control": HOSTILE_LABELS["cache-control"], "content-disposition": HOSTILE_LABELS["content-disposition"] }, null);
    const got = await send(s.deps, "GET", `/api/v1/tours/${done.json.tour_id}/steps/${step.id}/image`, { token: s.a.token });
    expect(got.status).toBe(200);
    expect(got.headers.get("cache-control")).not.toContain("31536000");
    expect(got.headers.get("content-disposition") ?? "").not.toContain("x.html");
    // Publishing copies from the draft key as for any step; every place a picture is served sets its own
    // headers whatever is stored with it (test/stored-labels.test.ts).
    expect((await publish(s, done.json.tour_id)).status).toBe(200);
  });

  it("an old client that sends only the classic way is untouched on a site that can sign", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (let n = 1; n <= 3; n++) expect((await putStep(s.deps, s.a.token, id, n, pictureOf(MANIFEST, n, 12))).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const done = await commitOf(s, id);
    const keys = await s.deps.db.all<{ image_key: string }>("SELECT image_key FROM step WHERE tour_id = ? ORDER BY position", [done.json.tour_id]);
    expect(keys.map((k) => k.image_key)).toEqual([1, 2, 3].map((n) => `u/${id}/${MANIFEST.steps[n - 1].image}`));
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });
});
