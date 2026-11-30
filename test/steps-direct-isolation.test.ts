// A tour's step pictures sent straight to storage (Plan 7a, card U5, src/steps-direct.ts): one
// workspace against another, on a site that can sign, on both targets. Written before the routes.
//
// Workspace B, by its token and by its session, names workspace A's uploads, step numbers and
// address ids in every place the two requests take one. Each attempt must be answered exactly as an
// upload that never existed (status, headers and body, byte for byte) with the same number of
// storage and database calls, and must change nothing of A: its uploads, steps, tours and address
// rows, its usage and the objects in the store. B's own create, abort and clean-up never reach A's
// rows. The states of A's upload: open with a step taken and a live address, a reused step of a
// replace, committed, aborted, past its age, of a disabled account; and B's own upload with A's
// address id, with a step number outside its manifest, B read-only by billing, the wrong host, and
// a session without the anti-forgery value.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDirectDeps, seedAccount } from "#harness";
import { LATE_LANDING_MS, sweepDirect } from "../src/direct-record.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { UPLOAD_MAX_AGE_MS } from "../src/uploads.ts";
import { usageOf } from "../src/usage.ts";
import { ORIGIN, logoPng, putLogo, putStep, send, sha256Hex, type Call } from "./bundle.ts";
import { withBilling } from "./fake-stripe.ts";
import {
  MANIFEST,
  NO_UPLOAD,
  askStep,
  inventedPut,
  inventedUpload,
  pictureOf,
  putRow,
  sendStepDirect,
  startUpload,
  stepAddress,
  stepLanded,
  uploadsOf,
} from "./steps-direct-kit.ts";

const SLOW = { timeout: 300_000 };

afterEach(() => vi.restoreAllMocks());

async function signInAs(deps: Deps, userId: string): Promise<Record<string, string>> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, "x-csrf-token": await csrfFor(made.secret), origin: ORIGIN, "sec-fetch-site": "same-origin" };
}

type Who = { name: string; token: string | null; headers: Record<string, string> };

/**
 * Two workspaces on one site that can sign. A holds an open upload with step 1 taken straight to
 * storage and a live address for step 2; a committed tour and an open replace of its chapter with
 * every step reused; a committed upload that had a live address; and an aborted upload that had one.
 */
async function world() {
  const site = await makeDirectDeps();
  const { deps } = site;
  const a = await seedAccount(deps);
  const b = await seedAccount(deps);
  await seedAccount(deps, { admin: true });
  const open = (await startUpload(deps, a.token)).upload_id as string;
  const first = await sendStepDirect(site, a.token, open, 1, pictureOf(MANIFEST, 1, 7));
  expect(first.landed.status, first.landed.text).toBe(204);
  const live = await stepAddress(deps, a.token, open, 2, pictureOf(MANIFEST, 2, 7));
  expect(live.status, live.text).toBe(200);
  // A tour of A's, committed with every step sent straight to storage, and an open replace of its chapter reusing them all.
  const made = (await startUpload(deps, a.token)).upload_id as string;
  for (let n = 1; n <= 3; n++) expect((await sendStepDirect(site, a.token, made, n, pictureOf(MANIFEST, n, 5))).landed.status).toBe(204);
  expect((await putLogo(deps, a.token, made, logoPng())).status).toBe(204);
  const tour = (await send(deps, "POST", `/api/v1/uploads/${made}/commit`, { token: a.token })).json as { tour_id: string; chapter_id: string };
  const hashes = await Promise.all([1, 2, 3].map((n) => sha256Hex(pictureOf(MANIFEST, n, 5))));
  const replace = await startUpload(deps, a.token, MANIFEST, { kind: "replace", tour_id: tour.tour_id, chapter_id: tour.chapter_id }, { sha256: hashes });
  expect(replace.have).toEqual([1, 2, 3]);
  // A committed upload with a live address left over, and an aborted one with one.
  const committed = (await startUpload(deps, a.token)).upload_id as string;
  const leftover = await stepAddress(deps, a.token, committed, 3, pictureOf(MANIFEST, 3, 2));
  expect(leftover.status).toBe(200);
  for (let n = 1; n <= 3; n++) expect((await putStep(deps, a.token, committed, n, pictureOf(MANIFEST, n, 2))).status).toBe(204);
  expect((await putLogo(deps, a.token, committed, logoPng())).status).toBe(204);
  expect((await send(deps, "POST", `/api/v1/uploads/${committed}/commit`, { token: a.token })).status).toBe(201);
  const aborted = (await startUpload(deps, a.token)).upload_id as string;
  const abortedAddress = await stepAddress(deps, a.token, aborted, 1, pictureOf(MANIFEST, 1, 3));
  expect(abortedAddress.status).toBe(200);
  expect((await send(deps, "DELETE", `/api/v1/uploads/${aborted}`, { token: a.token })).status).toBe(204);
  const own = (await startUpload(deps, b.token)).upload_id as string;
  const bs: Who[] = [
    { name: "B's token", token: b.token, headers: {} },
    { name: "B's session", token: null, headers: await signInAs(deps, b.userId) },
  ];
  return { site, deps, a, b, bs, open, live, tour, replace: replace.upload_id as string, committed, leftover, aborted, abortedAddress, own };
}

type World = Awaited<ReturnType<typeof world>>;

/** Everything of A a request could change. */
async function snapshotOfA(w: World): Promise<unknown> {
  return { uploads: await uploadsOf(w.deps, w.a.workspaceId), usage: await usageOf(w.deps, w.a.workspaceId), keys: (await w.site.privateKeys()).filter((k) => !k.startsWith(`u/${w.own}`)) };
}

const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: c.text });

function expectSame(attempt: Call, never: Call, label: string): void {
  expect(seen(attempt), label).toEqual(seen(never));
  expect(attempt.calls, `${label}: calls`).toBe(never.calls);
}

const ask = (w: World, who: Who, id: string, n: number | string, body: unknown) => askStep(w.deps, who.token ?? "", id, n, body, who.headers);
const land = (w: World, who: Who, id: string, n: number | string, put: string) => stepLanded(w.deps, who.token ?? "", id, n, put, who.headers);

describe("workspace B and workspace A's tour uploads sent straight to storage", () => {
  it("B gets no address for any of A's uploads, in any state, answered as an upload that never existed with the same calls, and nothing of A changes", SLOW, async () => {
    const w = await world();
    const before = await snapshotOfA(w);
    const picture = pictureOf(MANIFEST, 2, 1);
    const body = { bytes: picture.byteLength, sha256: await sha256Hex(picture) };
    const targets: [string, string, number][] = [
      ["A's open upload, the step with a live address", w.open, 2],
      ["A's open upload, the step taken", w.open, 1],
      ["A's open upload, the step still to send", w.open, 3],
      ["A's open upload, a step outside its manifest", w.open, 7],
      ["A's replace, a reused step", w.replace, 1],
      ["A's committed upload", w.committed, 3],
      ["A's aborted upload", w.aborted, 1],
    ];
    for (const who of w.bs) {
      for (const [what, id, n] of targets) {
        const attempt = await ask(w, who, id, n, { ...body, bytes: MANIFEST.steps[Math.min(n, 3) - 1].bytes });
        const never = await ask(w, who, inventedUpload(), n, { ...body, bytes: MANIFEST.steps[Math.min(n, 3) - 1].bytes });
        expect(attempt.status, `${who.name}: ${what}`).toBe(404);
        expect(attempt.json, `${who.name}: ${what}`).toEqual(NO_UPLOAD);
        expectSame(attempt, never, `${who.name}: ${what}`);
        expect(attempt.text).not.toMatch(/X-Amz|r2\.cloudflarestorage|put_/);
      }
    }
    expect(await snapshotOfA(w)).toEqual(before);
  });

  it("B cannot report a step of A's uploads, by A's upload in the path or by A's address id on B's own upload, and A's address still lands afterwards", SLOW, async () => {
    const w = await world();
    const picture = pictureOf(MANIFEST, 2, 7);
    // A's live write has landed in the store: the most B could take over.
    expect((await w.site.sendPut(w.live.json.url, w.live.json.headers, picture)).status).toBe(200);
    const before = await snapshotOfA(w);
    const liveId: string = w.live.json.address_id;
    for (const who of w.bs) {
      for (const [what, id, n, put] of [
        ["A's open upload with A's landed write", w.open, 2, liveId],
        ["A's open upload, a step outside its manifest", w.open, 7, liveId],
        ["A's committed upload with its leftover address", w.committed, 3, w.leftover.json.address_id],
        ["A's aborted upload with its address", w.aborted, 1, w.abortedAddress.json.address_id],
        ["A's replace with A's address", w.replace, 2, liveId],
      ] as [string, string, number, string][]) {
        const attempt = await land(w, who, id, n, put);
        const never = await land(w, who, inventedUpload(), n, put);
        expect(attempt.json, `${who.name}: ${what}`).toEqual(NO_UPLOAD);
        expectSame(attempt, never, `${who.name}: ${what}`);
      }
      // A's address id named for B's own open upload: the same as an address id no row has.
      for (const n of [1, 2]) {
        const attempt = await land(w, who, w.own, n, liveId);
        const never = await land(w, who, w.own, n, inventedPut());
        expect([attempt.status, attempt.json.error], `${who.name}: A's address on B's step ${n}`).toEqual([404, "no_address"]);
        expectSame(attempt, never, `${who.name}: A's address on B's step ${n}`);
      }
    }
    expect(await snapshotOfA(w)).toEqual(before);
    // A's own report still takes it.
    const mine = await stepLanded(w.deps, w.a.token, w.open, 2, liveId);
    expect(mine.status, mine.text).toBe(204);
  });

  it("B's create, its abort, its clean-up and its own direct steps never touch A's address rows, files or count, even when A's are due", SLOW, async () => {
    const w = await world();
    const start = w.deps.now();
    w.site.setNow(start);
    expect((await sendStepDirect(w.site, w.b.token, w.own, 1, pictureOf(MANIFEST, 1, 9))).landed.status).toBe(204);
    expect((await stepAddress(w.deps, w.b.token, w.own, 2, pictureOf(MANIFEST, 2, 9))).status).toBe(200);
    // Every address of both is past its late window, and both uploads past their age.
    w.site.setNow(start + UPLOAD_MAX_AGE_MS + 3 * LATE_LANDING_MS);
    const before = await uploadsOf(w.deps, w.a.workspaceId);
    const usage = await usageOf(w.deps, w.a.workspaceId);
    const keysOfA = (await w.site.privateKeys()).filter((k) => !k.startsWith(`u/${w.own}`));
    // B's create sweeps B's own uploads and rows only; so does a clean-up scoped to B, and B's abort.
    await startUpload(w.deps, w.b.token);
    await sweepDirect(w.deps, { workspaceId: w.b.workspaceId, limit: 50 });
    expect((await send(w.deps, "DELETE", `/api/v1/uploads/${w.own}`, { token: w.b.token })).status).toBe(204);
    // B aborts A's upload by its id: nothing.
    expect((await send(w.deps, "DELETE", `/api/v1/uploads/${w.open}`, { token: w.b.token })).status).toBe(204);
    expect(await uploadsOf(w.deps, w.a.workspaceId)).toEqual(before);
    expect(await usageOf(w.deps, w.a.workspaceId)).toEqual(usage);
    for (const k of keysOfA) expect(await w.site.stored(k), k).not.toBeNull();
  });

  it("the capability says the same to every workspace, and nothing about any upload: steps true where direct uploads are on", SLOW, async () => {
    const w = await world();
    const aSession = await signInAs(w.deps, w.a.userId);
    const ofA = [await send(w.deps, "GET", "/api/v1/uploads/direct", { token: w.a.token }), await send(w.deps, "GET", "/api/v1/uploads/direct", { headers: aSession })];
    for (const [i, who] of w.bs.entries()) {
      const ofB = await send(w.deps, "GET", "/api/v1/uploads/direct", { token: who.token, headers: who.headers });
      expect(seen(ofB), who.name).toEqual(seen(ofA[i]!));
      expect(ofB.calls, who.name).toBe(ofA[i]!.calls);
    }
    expect(ofA[0]!.json).toEqual({ media: true, steps: true });
  });

  it("a disabled account's workspace gets no address and no landing, and its uploads keep what they had", SLOW, async () => {
    const w = await world();
    const before = await snapshotOfA(w);
    await w.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [w.a.userId]);
    const asked = await stepAddress(w.deps, w.a.token, w.open, 3, pictureOf(MANIFEST, 3, 1));
    const landed = await stepLanded(w.deps, w.a.token, w.open, 2, w.live.json.address_id);
    for (const r of [asked, landed]) expect(r.status).toBe(401);
    expect(await snapshotOfA(w)).toEqual(before);
  });

  it("a workspace made read-only by billing may still finish its open upload straight to storage, as the classic step send may, and nothing of the other workspace changes", SLOW, async () => {
    const w = await world();
    withBilling(w.deps);
    const day = 86_400_000;
    await w.deps.db.run("UPDATE workspace SET billing_trial = 1, stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'canceled', subscription_ended_at = ? WHERE id = ?", [w.deps.now() - day, w.a.workspaceId]);
    const refused = await send(w.deps, "POST", "/api/v1/uploads", { token: w.a.token, body: JSON.stringify({ manifest: MANIFEST, target: { kind: "new" } }), headers: { "content-type": "application/json" } });
    expect(refused.json.error).toBe("subscription_ended");
    const ofB = await uploadsOf(w.deps, w.b.workspaceId);
    expect((await w.site.sendPut(w.live.json.url, w.live.json.headers, pictureOf(MANIFEST, 2, 7))).status).toBe(200);
    expect((await stepLanded(w.deps, w.a.token, w.open, 2, w.live.json.address_id)).status).toBe(204);
    expect((await sendStepDirect(w.site, w.a.token, w.open, 3, pictureOf(MANIFEST, 3, 7))).landed.status).toBe(204);
    expect((await putLogo(w.deps, w.a.token, w.open, logoPng())).status).toBe(204);
    expect((await send(w.deps, "POST", `/api/v1/uploads/${w.open}/commit`, { token: w.a.token })).status).toBe(201);
    expect(await uploadsOf(w.deps, w.b.workspaceId)).toEqual(ofB);
  });

  it("A's own committed, aborted, aged and reused steps: not found or part_held, and the aborted upload's address was cleared at its abort", SLOW, async () => {
    const w = await world();
    const picture = pictureOf(MANIFEST, 1, 1);
    const body = { bytes: picture.byteLength, sha256: await sha256Hex(picture) };
    expect((await askStep(w.deps, w.a.token, w.committed, 1, body)).json).toEqual(NO_UPLOAD);
    expect((await askStep(w.deps, w.a.token, w.aborted, 1, body)).json).toEqual(NO_UPLOAD);
    const reused = await askStep(w.deps, w.a.token, w.replace, 1, body);
    expect([reused.status, reused.json.error]).toEqual([409, "part_held"]);
    const outside = await askStep(w.deps, w.a.token, w.open, 4, body);
    expect([outside.status, outside.json.detail]).toEqual([404, "no such step"]);
    const row = await putRow(w.deps, w.abortedAddress.json.address_id);
    expect(row?.deleted_at).not.toBeNull();
    expect(row?.removed_at).not.toBeNull();
    expect((await stepLanded(w.deps, w.a.token, w.aborted, 1, w.abortedAddress.json.address_id)).json).toEqual(NO_UPLOAD);
    // Past its age, A's open upload takes no address, and a report of its live address resolves it at once.
    w.site.setNow(w.deps.now() + UPLOAD_MAX_AGE_MS + 60_000);
    expect((await askStep(w.deps, w.a.token, w.open, 3, { ...body, bytes: MANIFEST.steps[2].bytes })).json).toEqual(NO_UPLOAD);
    expect((await stepLanded(w.deps, w.a.token, w.open, 2, w.live.json.address_id)).json).toEqual(NO_UPLOAD);
    expect((await putRow(w.deps, w.live.json.address_id))?.removed_at).not.toBeNull();
  });

  it("the wrong host answers as the classic step send does there, and a session without the anti-forgery value is refused; neither writes a row", SLOW, async () => {
    const hosts = { tours: "tours.example.com", app: "app.example.com", img: "img.example.com" };
    const site = await makeDirectDeps({ hosts });
    const a = await seedAccount(site.deps);
    const admin = await seedAccount(site.deps, { admin: true });
    const id = (await startUpload(site.deps, a.token)).upload_id as string;
    const picture = pictureOf(MANIFEST, 1, 1);
    const body = JSON.stringify({ bytes: picture.byteLength, sha256: await sha256Hex(picture) });
    for (const origin of ["https://img.example.com", "https://elsewhere.example.net"]) {
      const classic = await send(site.deps, "PUT", `/api/v1/uploads/${id}/steps/1`, { token: a.token, body: picture as NonNullable<RequestInit["body"]>, origin });
      for (const path of [`/api/v1/uploads/${id}/steps/1/address`, `/api/v1/uploads/${id}/steps/1/landed`]) {
        const r = await send(site.deps, "POST", path, { token: a.token, body, headers: { "content-type": "application/json" }, origin });
        expect(r.status, `${origin} ${path}`).toBe(classic.status);
      }
    }
    const made = (await redeemSignInCode(site.deps, await createSignInCode(site.deps, admin.userId), null, null))!;
    const mine = (await startUpload(site.deps, admin.token)).upload_id as string;
    const bare = { cookie: `${SESSION_COOKIE}=${made.secret}`, origin: "https://app.example.com" };
    expect((await send(site.deps, "POST", `/api/v1/uploads/${mine}/steps/1/address`, { body, headers: { ...bare, "content-type": "application/json" }, origin: "https://app.example.com" })).status).toBe(403);
    expect((await send(site.deps, "POST", `/api/v1/uploads/${mine}/steps/1/landed`, { body: JSON.stringify({ address_id: inventedPut() }), headers: { ...bare, "content-type": "application/json" }, origin: "https://app.example.com" })).status).toBe(403);
    expect(await site.deps.db.all("SELECT id FROM direct_put")).toEqual([]);
  });
});
