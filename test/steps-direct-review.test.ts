// A tour's step pictures sent straight to storage (Plan 7a, card U5, src/steps-direct.ts): the cases
// the two reviews of the card asked for, on both targets. Written before the fixes.
// - part_held only for a step that needs nothing more (stored or reused); an unfinished classic claim
//   is busy until it goes stale, after which the step can still be sent and the upload committed.
// - An abort whose clean-up of addresses fails still answers 204.
// - An address id of one kind reported for the other; a chapter change that closes a replace holding
//   open step addresses; an upload's removal on a database before migration 0034.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDirectDeps, seedWorkspace } from "#harness";
import type { Deps } from "../src/ports.ts";
import { STALE_CLAIM_MS } from "../src/uploads.ts";
import { usageOf } from "../src/usage.ts";
import { logoPng, putLogo, putStep, send, sha256Hex } from "./bundle.ts";
import { CLIP, fileOf, partOf, startItem, addressFor, sayLanded } from "./media-direct-kit.ts";
import { JSON_HEADERS, MANIFEST, askStep, pictureOf, putRow, sendStepDirect, startUpload, stepAddress, stepLanded } from "./steps-direct-kit.ts";

const SLOW = { timeout: 300_000 };
afterEach(() => vi.restoreAllMocks());

async function site() {
  const s = await makeDirectDeps();
  const a = await seedWorkspace(s.deps, "Workspace A");
  const start = s.deps.now();
  s.setNow(start);
  return { ...s, a, start };
}

/** A classic send of step n that died after it claimed the step and before it stored its picture, as its claim row is left. */
async function deadClassicSend(deps: Deps, uploadId: string, n: number, at: number): Promise<void> {
  const image = MANIFEST.steps[n - 1].image as string;
  await deps.db.run("INSERT INTO upload_step (upload_id, n, image_key, bytes, claim, claimed_at) VALUES (?, ?, ?, ?, ?, ?)", [uploadId, n, `u/${uploadId}/${image}`, MANIFEST.steps[n - 1].bytes, "d".repeat(24), at]);
}

const commitOf = (deps: Deps, token: string, id: string) => send(deps, "POST", `/api/v1/uploads/${id}/commit`, { token });

describe("part_held means the step needs nothing more", () => {
  it("a classic send that died mid-way: the address is busy until its claim goes stale, then given; the step lands and the upload commits with that picture", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (const n of [2, 3]) expect((await putStep(s.deps, s.a.token, id, n, pictureOf(MANIFEST, n, 1))).status).toBe(204);
    await deadClassicSend(s.deps, id, 1, s.start);
    // It had written its picture before it died.
    await s.plant(`u/${id}/${MANIFEST.steps[0].image}`, pictureOf(MANIFEST, 1, 5), "image/png", {}, null);
    s.setNow(s.start + 20_000);
    const picture = pictureOf(MANIFEST, 1, 7);
    const busy = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect([busy.status, busy.json.error, Number(busy.headers.get("retry-after"))]).toEqual([429, "busy", (STALE_CLAIM_MS - 20_000) / 1000]);
    expect(await s.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
    s.setNow(s.start + STALE_CLAIM_MS);
    const r = await sendStepDirect(s, s.a.token, id, 1, picture);
    expect([r.address.status, r.landed.status], r.landed.text).toEqual([200, 204]);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const done = await commitOf(s.deps, s.a.token, id);
    expect(done.status, done.text).toBe(201);
    const step = (await s.deps.db.first<{ id: string; sha256: string }>("SELECT id, sha256 FROM step WHERE tour_id = ? AND position = 0", [done.json.tour_id]))!;
    expect(step.sha256).toBe(await sha256Hex(picture));
    expect((await send(s.deps, "GET", `/api/v1/tours/${done.json.tour_id}/steps/${step.id}/image`, { token: s.a.token })).bytes).toEqual(picture);
    // The dead send's picture went with the commit: nothing of the upload is left beside the tour's pictures.
    const keys = (await s.privateKeys()).filter((k) => k.startsWith(`u/${id}/`));
    const used = (await s.deps.db.all<{ image_key: string }>("SELECT image_key FROM step WHERE tour_id = ?", [done.json.tour_id])).map((x) => x.image_key);
    expect(keys.filter((k) => !k.includes("logo")).sort()).toEqual(used.sort());
  });

  it("a report while an unfinished classic claim holds the step is busy and keeps the address; once the claim is stale the report takes it", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (const n of [2, 3]) expect((await putStep(s.deps, s.a.token, id, n, pictureOf(MANIFEST, n, 1))).status).toBe(204);
    const picture = pictureOf(MANIFEST, 1, 8);
    const asked = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect(asked.status).toBe(200);
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
    await deadClassicSend(s.deps, id, 1, s.start + 1000);
    s.setNow(s.start + 11_000);
    const busy = await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id);
    expect([busy.status, busy.json.error, Number(busy.headers.get("retry-after"))]).toEqual([429, "busy", (STALE_CLAIM_MS - 10_000) / 1000]);
    const row = await putRow(s.deps, asked.json.address_id);
    expect([row?.landed_at, row?.deleted_at]).toEqual([null, null]);
    s.setNow(s.start + 1000 + STALE_CLAIM_MS);
    expect((await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id)).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    expect((await commitOf(s.deps, s.a.token, id)).status).toBe(201);
  });

  it("a stored step, either way, and a reused step still answer part_held to both requests", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 2);
    const asked = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
    expect((await putStep(s.deps, s.a.token, id, 1, picture)).status).toBe(204);
    expect((await stepAddress(s.deps, s.a.token, id, 1, picture)).json.error).toBe("part_held");
    expect((await stepLanded(s.deps, s.a.token, id, 1, asked.json.address_id)).json.error).toBe("part_held");
    expect((await sendStepDirect(s, s.a.token, id, 2, pictureOf(MANIFEST, 2, 2))).landed.status).toBe(204);
    expect((await stepAddress(s.deps, s.a.token, id, 2, pictureOf(MANIFEST, 2, 2))).json.error).toBe("part_held");
    expect((await putStep(s.deps, s.a.token, id, 3, pictureOf(MANIFEST, 3, 2))).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, id, logoPng())).status).toBe(204);
    const t = (await commitOf(s.deps, s.a.token, id)).json as { tour_id: string; chapter_id: string };
    const hashes = await Promise.all([1, 2, 3].map((n) => sha256Hex(pictureOf(MANIFEST, n, 2))));
    const rep = await startUpload(s.deps, s.a.token, MANIFEST, { kind: "replace", ...t }, { sha256: hashes });
    for (const n of [1, 2, 3]) {
      const r = await askStep(s.deps, s.a.token, rep.upload_id, n, { bytes: MANIFEST.steps[n - 1].bytes, sha256: hashes[n - 1] });
      expect([r.status, r.json.error], `reused step ${n}`).toEqual([409, "part_held"]);
    }
  });
});

describe("an abort whose clean-up of addresses fails", () => {
  it("still answers 204, says one fixed line, and the upload is gone; the clean-up removes the rest", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    expect((await stepAddress(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1))).status).toBe(200);
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void said.push(a.map(String).join(" ")));
    const direct = s.deps.direct!;
    s.deps.direct = { ...direct, presignPut: (x) => direct.presignPut(x), inspect: (k, w) => direct.inspect(k, w), remove: async () => { throw new Error("secret-looking text"); } };
    const realAll = s.deps.db.all.bind(s.deps.db);
    s.deps.db.all = async (sql, params) => {
      if (/FROM direct_put/.test(sql) && /landed_at IS NOT NULL\) AND/.test(sql)) throw new Error("the database refused");
      return realAll(sql, params);
    };
    const r = await send(s.deps, "DELETE", `/api/v1/uploads/${id}`, { token: s.a.token });
    s.deps.db.all = realAll;
    expect(r.status).toBe(204);
    expect(await s.deps.db.first("SELECT id FROM upload WHERE id = ?", [id])).toBeNull();
    expect(said.join("\n")).not.toContain("secret-looking");
    expect(said.join("\n")).not.toContain("refused");
    expect(said.length).toBe(1);
  });
});

describe("the cases the security review named", () => {
  it("an item's address reported for a step, and a step's address reported for an item's part: no_address, nothing adopted", SLOW, async () => {
    const s = await site();
    const item = await startItem(s.deps, s.a.token, CLIP);
    const file = fileOf(CLIP, 3);
    const part = await addressFor(s.deps, s.a.token, item.id, 0, partOf(file, 0));
    expect((await s.sendPut(part.json.url, part.json.headers, partOf(file, 0))).status).toBe(200);
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 3);
    const step = await stepAddress(s.deps, s.a.token, id, 1, picture);
    expect((await s.sendPut(step.json.url, step.json.headers, picture)).status).toBe(200);
    const a = await stepLanded(s.deps, s.a.token, id, 1, part.json.address_id);
    const b = await sayLanded(s.deps, s.a.token, item.id, 0, step.json.address_id);
    expect([a.status, a.json.error]).toEqual([404, "no_address"]);
    expect([b.status, b.json.error]).toEqual([404, "no_address"]);
    expect(await s.deps.db.all("SELECT id FROM direct_put WHERE landed_at IS NOT NULL OR deleted_at IS NOT NULL")).toEqual([]);
    expect(await s.deps.db.all("SELECT n FROM upload_step WHERE upload_id = ?", [id])).toEqual([]);
    expect(await s.deps.db.all("SELECT n FROM media_object WHERE media_id = ?", [item.id])).toEqual([]);
  });

  it("a chapter change that closes a replace holding open step addresses: the addresses are claimed, never taken, and still counted", SLOW, async () => {
    const s = await site();
    const first = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (let n = 1; n <= 3; n++) expect((await putStep(s.deps, s.a.token, first, n, pictureOf(MANIFEST, n, 1))).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, first, logoPng())).status).toBe(204);
    const t = (await commitOf(s.deps, s.a.token, first)).json as { tour_id: string; chapter_id: string };
    const second = (await startUpload(s.deps, s.a.token, MANIFEST, { kind: "chapter", tour_id: t.tour_id })).upload_id as string;
    for (let n = 1; n <= 3; n++) expect((await putStep(s.deps, s.a.token, second, n, pictureOf(MANIFEST, n, 2))).status).toBe(204);
    const c2 = (await commitOf(s.deps, s.a.token, second)).json as { chapter_id: string };
    const rep = (await startUpload(s.deps, s.a.token, MANIFEST, { kind: "replace", tour_id: t.tour_id, chapter_id: c2.chapter_id })).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 9);
    const open = await stepAddress(s.deps, s.a.token, rep, 1, picture);
    expect((await s.sendPut(open.json.url, open.json.headers, picture)).status).toBe(200);
    const list = await send(s.deps, "GET", `/api/v1/tours/${t.tour_id}/chapters`, { token: s.a.token });
    const changed = await send(s.deps, "PUT", `/api/v1/tours/${t.tour_id}/chapters`, { token: s.a.token, body: JSON.stringify({ revision: list.json.revision, chapters: [t.chapter_id] }), headers: JSON_HEADERS });
    expect(changed.status, changed.text).toBe(200);
    expect(await s.deps.db.first("SELECT id FROM upload WHERE id = ?", [rep])).toBeNull();
    const row = await putRow(s.deps, open.json.address_id);
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.landed_at).toBeNull();
    const usage = await usageOf(s.deps, s.a.workspaceId);
    expect(usage.uploads).toBe(picture.byteLength);
    expect((await stepLanded(s.deps, s.a.token, rep, 1, open.json.address_id)).json.error).toBe("not_found");
  });

  it("an upload's removal on a database before migration 0034: the abort and the sweep still remove it", SLOW, async () => {
    const s = await site();
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    expect((await putStep(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1))).status).toBe(204);
    const old = (await startUpload(s.deps, s.a.token)).upload_id as string;
    await s.deps.db.run("DROP TABLE direct_put");
    expect((await send(s.deps, "DELETE", `/api/v1/uploads/${id}`, { token: s.a.token })).status).toBe(204);
    expect(await s.deps.db.all("SELECT id FROM upload WHERE id = ?", [id])).toEqual([]);
    expect((await s.privateKeys()).filter((k) => k.startsWith(`u/${id}/`))).toEqual([]);
    s.setNow(s.start + 2 * 86_400_000);
    await startUpload(s.deps, s.a.token);
    expect(await s.deps.db.all("SELECT id FROM upload WHERE id = ?", [old])).toEqual([]);
  });
});

describe("a classic send whose storage write outlives its released claim", () => {
  /**
   * An upload with steps 2 and 3 sent, and a classic send of step 1 whose storage write is held: its
   * claim is written, then the write waits until `release()`. The send's answer is `answer`.
   */
  async function heldClassicSend(s: Awaited<ReturnType<typeof site>>, fill: number) {
    const id = (await startUpload(s.deps, s.a.token)).upload_id as string;
    for (const n of [2, 3]) expect((await putStep(s.deps, s.a.token, id, n, pictureOf(MANIFEST, n, 1))).status).toBe(204);
    const classicKey = `u/${id}/${MANIFEST.steps[0].image}`;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    const put = s.deps.drafts.put.bind(s.deps.drafts);
    s.deps.drafts.put = async (k, b, m) => {
      if (k === classicKey) {
        reached();
        await gate;
      }
      return put(k, b, m);
    };
    const answer = putStep(s.deps, s.a.token, id, 1, pictureOf(MANIFEST, 1, fill));
    await waiting;
    // The claim goes stale while the write is held.
    s.setNow(s.start + STALE_CLAIM_MS + 1000);
    return { id, classicKey, release, answer };
  }

  it("after a release and a direct adoption, the late writer leaves the direct step's confirmed hash alone, and the commit removes what it wrote", SLOW, async () => {
    const s = await site();
    const h = await heldClassicSend(s, 4);
    const picture = pictureOf(MANIFEST, 1, 9);
    expect((await sendStepDirect(s, s.a.token, h.id, 1, picture)).landed.status).toBe(204);
    h.release();
    const late = await h.answer;
    expect([late.status, late.json.error]).toEqual([409, "already_sent"]);
    const step = await s.deps.db.first<{ sha256: string | null; image_key: string }>("SELECT sha256, image_key FROM upload_step WHERE upload_id = ? AND n = 1", [h.id]);
    expect(step?.sha256).toBe(await sha256Hex(picture));
    expect(step?.image_key).not.toBe(h.classicKey);
    expect((await putLogo(s.deps, s.a.token, h.id, logoPng())).status).toBe(204);
    expect((await commitOf(s.deps, s.a.token, h.id)).status).toBe(201);
    expect(await s.stored(h.classicKey)).toBeNull();
  });

  it("a late write that lands after the commit, whose key no step uses, is removed", SLOW, async () => {
    const s = await site();
    const h = await heldClassicSend(s, 4);
    expect((await sendStepDirect(s, s.a.token, h.id, 1, pictureOf(MANIFEST, 1, 9))).landed.status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, h.id, logoPng())).status).toBe(204);
    const done = await commitOf(s.deps, s.a.token, h.id);
    expect(done.status).toBe(201);
    h.release();
    const late = await h.answer;
    expect([late.status, late.json.error]).toEqual([409, "already_sent"]);
    expect(await s.stored(h.classicKey)).toBeNull();
    expect((await s.deps.db.first<{ sha256: string | null }>("SELECT sha256 FROM step WHERE tour_id = ? AND position = 0", [done.json.tour_id]))?.sha256).toBe(await sha256Hex(pictureOf(MANIFEST, 1, 9)));
  });

  it("a late write into an open upload whose step has no row any more: what it wrote is removed, the answer is already_sent (not no such upload), and the step can still be sent and the upload committed", SLOW, async () => {
    const s = await site();
    const h = await heldClassicSend(s, 4);
    // The address request releases the stale claim; the direct write is not made yet.
    const picture = pictureOf(MANIFEST, 1, 9);
    const asked = await stepAddress(s.deps, s.a.token, h.id, 1, picture);
    expect(asked.status, asked.text).toBe(200);
    h.release();
    const late = await h.answer;
    expect([late.status, late.json.error]).toEqual([409, "already_sent"]);
    expect(await s.stored(h.classicKey)).toBeNull();
    expect(await s.deps.db.first("SELECT id FROM upload WHERE id = ? AND closing_at IS NULL", [h.id])).not.toBeNull();
    expect((await s.sendPut(asked.json.url, asked.json.headers, picture)).status).toBe(200);
    expect((await stepLanded(s.deps, s.a.token, h.id, 1, asked.json.address_id)).status).toBe(204);
    expect((await putLogo(s.deps, s.a.token, h.id, logoPng())).status).toBe(204);
    expect((await commitOf(s.deps, s.a.token, h.id)).status).toBe(201);
  });
});
