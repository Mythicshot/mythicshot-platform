// Images and clips sent straight to storage (Plan 7a, card U4, src/media-direct.ts): one workspace
// against another, on a site that can sign, on both targets. Written before the routes.
//
// Workspace B, by its token and by its session, names workspace A's items, parts and address ids in
// every place the two requests take one. Each attempt must be answered exactly as an id that never
// existed (status, headers and body, byte for byte) with the same number of storage and database
// calls (the same timing class), and must change nothing of A: its items, claims and address rows,
// its usage and the objects in the store. B's own create, delete and clean-up never reach A's rows.
// The states of A's item: open with a live address and a part taken, finished, deleted, of a
// disabled account; and B's own item with A's address id, with a part number it does not have, and
// B read-only by billing.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDirectDeps, seedAccount } from "#harness";
import { sweepDirect, LATE_LANDING_MS } from "../src/direct-record.ts";
import { PART_BYTES } from "../src/media.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { usageOf } from "../src/usage.ts";
import { ORIGIN, send, sha256Hex, type Call } from "./bundle.ts";
import { withBilling } from "./fake-stripe.ts";
import {
  CLIP,
  IMAGE,
  JSON_HEADERS,
  NO_ITEM,
  addressFor,
  askAddress,
  commitItem,
  deleteItem,
  fileOf,
  inventedItem,
  inventedPut,
  itemsOf,
  partOf,
  sayLanded,
  sendDirect,
  startItem,
  type DirectSite,
} from "./media-direct-kit.ts";

const SLOW = { timeout: 300_000 };

afterEach(() => vi.restoreAllMocks());

async function signInAs(deps: Deps, userId: string): Promise<Record<string, string>> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, "x-csrf-token": await csrfFor(made.secret), origin: ORIGIN, "sec-fetch-site": "same-origin" };
}

type Who = { name: string; token: string | null; headers: Record<string, string> };

/** Two workspaces on one site that can sign; A holds an open clip with part 0 taken and a live address for part 1, an online image and a deleted item. */
async function world() {
  const site = await makeDirectDeps();
  const { deps } = site;
  const a = await seedAccount(deps);
  const b = await seedAccount(deps);
  // Sessions are made only on a site that has an admin.
  await seedAccount(deps, { admin: true });
  const clip = await startItem(deps, a.token, CLIP);
  const file = fileOf(CLIP, 7);
  const first = await sendDirect(site, a.token, clip.id, 0, partOf(file, 0));
  expect(first.landed.status, first.landed.text).toBe(204);
  const live = await addressFor(deps, a.token, clip.id, 1, partOf(file, 1));
  expect(live.status, live.text).toBe(200);
  const image = await startItem(deps, a.token, IMAGE);
  const imageFile = fileOf(IMAGE, 3);
  expect((await sendDirect(site, a.token, image.id, 0, imageFile)).landed.status).toBe(204);
  expect((await commitItem(deps, a.token, image.id)).status).toBe(200);
  const gone = await startItem(deps, a.token, IMAGE);
  const goneAddress = await addressFor(deps, a.token, gone.id, 0, imageFile);
  expect(goneAddress.status).toBe(200);
  expect((await deleteItem(deps, a.token, gone.id)).status).toBe(204);
  const own = await startItem(deps, b.token, CLIP);
  const bs: Who[] = [
    { name: "B's token", token: b.token, headers: {} },
    { name: "B's session", token: null, headers: await signInAs(deps, b.userId) },
  ];
  return { site, deps, a, b, bs, clip, file, live, image, imageFile, gone, goneAddress, own };
}

type World = Awaited<ReturnType<typeof world>>;

/** Everything of A a request could change. */
async function snapshotOfA(w: World): Promise<unknown> {
  return { items: await itemsOf(w.deps, w.a.workspaceId), usage: await usageOf(w.deps, w.a.workspaceId), keys: await w.site.privateKeys() };
}

const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: c.text });

/** The attempt and the same request with an id that never existed answer alike, byte for byte, with the same calls. */
function expectSame(attempt: Call, never: Call, label: string): void {
  expect(seen(attempt), label).toEqual(seen(never));
  expect(attempt.calls, `${label}: calls`).toBe(never.calls);
}

const ask = (w: World, who: Who, id: string, n: number | string, body: unknown) => askAddress(w.deps, who.token ?? "", id, n, body, who.headers);
const land = (w: World, who: Who, id: string, n: number | string, put: string) => sayLanded(w.deps, who.token ?? "", id, n, put, who.headers);

describe("workspace B and workspace A's items sent straight to storage", () => {
  it("B gets no address for any of A's items, in any state, answered as an item that never existed with the same calls, and nothing of A changes", SLOW, async () => {
    const w = await world();
    const before = await snapshotOfA(w);
    const part1 = partOf(w.file, 1);
    const body = { bytes: part1.byteLength, sha256: await sha256Hex(part1) };
    const targets: [string, string, number][] = [
      ["A's open clip, the part with a live address", w.clip.id, 1],
      ["A's open clip, the part taken", w.clip.id, 0],
      ["A's open clip, the part still to send", w.clip.id, 2],
      ["A's open clip, a part number it does not have", w.clip.id, 7],
      ["A's online image", w.image.id, 0],
      ["A's deleted item", w.gone.id, 0],
    ];
    for (const who of w.bs) {
      for (const [what, id, n] of targets) {
        const attempt = await ask(w, who, id, n, body);
        const never = await ask(w, who, inventedItem(), n, body);
        expect(attempt.status, `${who.name}: ${what}`).toBe(404);
        expect(attempt.json, `${who.name}: ${what}`).toEqual(NO_ITEM);
        expectSame(attempt, never, `${who.name}: ${what}`);
        expect(attempt.text).not.toMatch(/X-Amz|r2\.cloudflarestorage|put_/);
      }
    }
    expect(await snapshotOfA(w)).toEqual(before);
  });

  it("B cannot report a part of A's items, by A's item in the path or by A's address id on B's own item, and A's address still lands afterwards", SLOW, async () => {
    const w = await world();
    const part1 = partOf(w.file, 1);
    // A's live write has landed in the store: the most B could take over.
    expect((await w.site.sendPut(w.live.json.url, w.live.json.headers, part1)).status).toBe(200);
    const before = await snapshotOfA(w);
    const liveId: string = w.live.json.address_id;
    for (const who of w.bs) {
      for (const [what, id, n, put] of [
        ["A's open clip with A's landed write", w.clip.id, 1, liveId],
        ["A's open clip, a part number it does not have", w.clip.id, 7, liveId],
        ["A's online image", w.image.id, 0, liveId],
        ["A's deleted item with its address", w.gone.id, 0, w.goneAddress.json.address_id],
      ] as [string, string, number, string][]) {
        const attempt = await land(w, who, id, n, put);
        const never = await land(w, who, inventedItem(), n, put);
        expect(attempt.json, `${who.name}: ${what}`).toEqual(NO_ITEM);
        expectSame(attempt, never, `${who.name}: ${what}`);
      }
      // A's address id named for B's own open item: the same as an address id no row has.
      for (const n of [0, 1]) {
        const attempt = await land(w, who, w.own.id, n, liveId);
        const never = await land(w, who, w.own.id, n, inventedPut());
        expect([attempt.status, attempt.json.error], `${who.name}: A's address on B's part ${n}`).toEqual([404, "no_address"]);
        expectSame(attempt, never, `${who.name}: A's address on B's part ${n}`);
      }
    }
    expect(await snapshotOfA(w)).toEqual(before);
    // A's own report still takes it.
    const mine = await sayLanded(w.deps, w.a.token, w.clip.id, 1, liveId);
    expect(mine.status, mine.text).toBe(204);
  });

  it("B's create, its clean-up, its own direct parts and its delete never touch A's address rows or files, even when A's are due", SLOW, async () => {
    const w = await world();
    const start = w.deps.now();
    w.site.setNow(start);
    // B sends a part of its own straight to the store and gets a live address for another.
    const bFile = fileOf(CLIP, 9);
    expect((await sendDirect(w.site, w.b.token, w.own.id, 0, partOf(bFile, 0))).landed.status).toBe(204);
    expect((await addressFor(w.deps, w.b.token, w.own.id, 1, partOf(bFile, 1))).status).toBe(200);
    // Every address of both is past its late window: A's would be due for the clean-up.
    w.site.setNow(start + 3 * LATE_LANDING_MS);
    const before = await itemsOf(w.deps, w.a.workspaceId);
    const keysOfA = (await w.site.privateKeys()).filter((k) => k.includes(w.clip.id) || k.includes(w.image.id) || k.includes(w.gone.id));
    // B's create sweeps B's own rows only, and so does a clean-up scoped to B.
    await startItem(w.deps, w.b.token, IMAGE);
    expect((await sweepDirect(w.deps, { workspaceId: w.b.workspaceId, limit: 50 })).looked).toBeGreaterThanOrEqual(0);
    expect((await deleteItem(w.deps, w.b.token, w.own.id)).status).toBe(204);
    expect(await itemsOf(w.deps, w.a.workspaceId)).toEqual(before);
    for (const k of keysOfA) expect(await w.site.stored(k), k).not.toBeNull();
    expect(await w.deps.db.all("SELECT id FROM direct_put WHERE workspace_id = ? AND deleted_at IS NULL AND landed_at IS NULL", [w.b.workspaceId])).toEqual([]);
  });

  it("the capability says the same to every workspace, and nothing about any item", SLOW, async () => {
    const w = await world();
    const aSession = await signInAs(w.deps, w.a.userId);
    const ofA = [await send(w.deps, "GET", "/api/v1/uploads/direct", { token: w.a.token }), await send(w.deps, "GET", "/api/v1/uploads/direct", { headers: aSession })];
    for (const [i, who] of w.bs.entries()) {
      const ofB = await send(w.deps, "GET", "/api/v1/uploads/direct", { token: who.token, headers: who.headers });
      expect(seen(ofB), who.name).toEqual(seen(ofA[i]!));
      expect(ofB.calls, who.name).toBe(ofA[i]!.calls);
    }
    expect(ofA[0]!.json).toEqual({ media: true, steps: false });
  });

  it("a disabled account's workspace gets no address and no landing, and its items keep what they had", SLOW, async () => {
    const w = await world();
    const before = await snapshotOfA(w);
    await w.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [w.a.userId]);
    const part2 = partOf(w.file, 2);
    const asked = await addressFor(w.deps, w.a.token, w.clip.id, 2, part2);
    const landed = await sayLanded(w.deps, w.a.token, w.clip.id, 1, w.live.json.address_id);
    const capability = await send(w.deps, "GET", "/api/v1/uploads/direct", { token: w.a.token });
    for (const r of [asked, landed, capability]) expect(r.status).toBe(401);
    expect(await snapshotOfA(w)).toEqual(before);
  });

  it("a workspace made read-only by billing may still finish its open item straight to storage, as the classic way, and nothing of the other workspace changes", SLOW, async () => {
    const w = await world();
    withBilling(w.deps);
    const day = 86_400_000;
    await w.deps.db.run("UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'canceled', subscription_ended_at = ? WHERE id = ?", [w.deps.now() - day, w.a.workspaceId]);
    const made = await send(w.deps, "POST", "/api/v1/media", { token: w.a.token, body: JSON.stringify(IMAGE), headers: JSON_HEADERS });
    expect(made.json.error).toBe("subscription_ended");
    const ofB = await itemsOf(w.deps, w.b.workspaceId);
    expect((await w.site.sendPut(w.live.json.url, w.live.json.headers, partOf(w.file, 1))).status).toBe(200);
    expect((await sayLanded(w.deps, w.a.token, w.clip.id, 1, w.live.json.address_id)).status).toBe(204);
    expect((await sendDirect(w.site, w.a.token, w.clip.id, 2, partOf(w.file, 2))).landed.status).toBe(204);
    expect((await commitItem(w.deps, w.a.token, w.clip.id)).status).toBe(200);
    expect(await itemsOf(w.deps, w.b.workspaceId)).toEqual(ofB);
  });

  it("A's own finished, deleted and unknown parts: finished is already_online, deleted and out of range are not found, and the deleted item's address was cleared at its delete", SLOW, async () => {
    const w = await world();
    const imageBody = { bytes: w.imageFile.byteLength, sha256: await sha256Hex(w.imageFile) };
    const online = await askAddress(w.deps, w.a.token, w.image.id, 0, imageBody);
    expect([online.status, online.json.error]).toEqual([409, "already_online"]);
    const deleted = await askAddress(w.deps, w.a.token, w.gone.id, 0, imageBody);
    expect(deleted.json).toEqual(NO_ITEM);
    const outside = await askAddress(w.deps, w.a.token, w.clip.id, 3, { bytes: PART_BYTES, sha256: imageBody.sha256 });
    expect([outside.status, outside.json.detail]).toEqual([404, "no such part"]);
    // The deleted item's address: claimed and its object removed at the delete, so a write with it
    // lands nothing the site takes, and a report finds no item.
    const row = await w.deps.db.first<{ deleted_at: number | null; removed_at: number | null }>("SELECT deleted_at, removed_at FROM direct_put WHERE id = ?", [w.goneAddress.json.address_id]);
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.removed_at).not.toBeNull();
    const late = await sayLanded(w.deps, w.a.token, w.gone.id, 0, w.goneAddress.json.address_id);
    expect(late.json).toEqual(NO_ITEM);
  });
});

export type { DirectSite };
