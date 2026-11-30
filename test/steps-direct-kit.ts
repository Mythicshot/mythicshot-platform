// What the tests of a tour's step pictures sent straight to storage share (Plan 7a, card U5,
// src/steps-direct.ts): an upload's manifest and pictures, and the three requests of a step sent
// straight to the store, through the real routes and a site that can sign (makeDirectDeps).
import { makeDirectDeps } from "#harness";
import type { Deps } from "../src/ports.ts";
import { clone, fixtures, send, sha256Hex, stepImage, type Call, type Json } from "./bundle.ts";

export type DirectSite = Awaited<ReturnType<typeof makeDirectDeps>>;
export const JSON_HEADERS = { "content-type": "application/json" };
export const NO_UPLOAD = { error: "not_found", detail: "no such upload" };
export const NO_STEP = { error: "not_found", detail: "no such step" };

/** The v3 fixture: three steps and a logo. */
export const MANIFEST: Json = clone(fixtures.v3 as Json);

/** The picture step n (from 1) of `manifest` declares; `fill` makes two pictures differ. */
export const pictureOf = (manifest: Json, n: number, fill = 0) => stepImage(manifest.steps[n - 1], fill);

export async function startUpload(deps: Deps, token: string, manifest: Json = MANIFEST, target: unknown = { kind: "new" }, extra: Json = {}): Promise<Json> {
  const made = await send(deps, "POST", "/api/v1/uploads", { token, body: JSON.stringify({ manifest, target, ...extra }), headers: JSON_HEADERS });
  if (made.status !== 201) throw new Error(`create failed: ${made.status} ${made.text}`);
  return made.json;
}

export const askStep = (deps: Deps, token: string, id: string, n: number | string, body: unknown, headers: Record<string, string> = {}) =>
  send(deps, "POST", `/api/v1/uploads/${id}/steps/${n}/address`, { token, body: JSON.stringify(body), headers: { ...JSON_HEADERS, ...headers } });

export const stepLanded = (deps: Deps, token: string, id: string, n: number | string, addressId: string, headers: Record<string, string> = {}) =>
  send(deps, "POST", `/api/v1/uploads/${id}/steps/${n}/landed`, { token, body: JSON.stringify({ address_id: addressId }), headers: { ...JSON_HEADERS, ...headers } });

/** An address for `bytes` as step n. */
export async function stepAddress(deps: Deps, token: string, id: string, n: number, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<Call> {
  return askStep(deps, token, id, n, { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) }, headers);
}

/** One step sent straight to the store: the address, the write with it, and the report. */
export async function sendStepDirect(site: DirectSite, token: string, id: string, n: number, bytes: Uint8Array): Promise<{ address: Call; put: { status: number; code: string | null }; landed: Call }> {
  const address = await stepAddress(site.deps, token, id, n, bytes);
  if (address.status !== 200) throw new Error(`address failed: ${address.status} ${address.text}`);
  const put = await site.sendPut(address.json.url, address.json.headers, bytes);
  const landed = await stepLanded(site.deps, token, id, n, address.json.address_id);
  return { address, put, landed };
}

/** Everything of one workspace's uploads a request could change: the uploads, their steps and their address rows. */
export async function uploadsOf(deps: Deps, workspaceId: string): Promise<unknown> {
  return {
    uploads: await deps.db.all("SELECT * FROM upload WHERE workspace_id = ? ORDER BY id", [workspaceId]),
    steps: await deps.db.all("SELECT s.* FROM upload_step s JOIN upload u ON u.id = s.upload_id WHERE u.workspace_id = ? ORDER BY s.upload_id, s.n", [workspaceId]),
    tours: await deps.db.all("SELECT s.* FROM step s JOIN tour t ON t.id = s.tour_id WHERE t.workspace_id = ? ORDER BY s.id", [workspaceId]),
    puts: await deps.db.all("SELECT * FROM direct_put WHERE workspace_id = ? ORDER BY id", [workspaceId]),
  };
}

/** The row of an address, as stored. */
export const putRow = (deps: Deps, id: string) =>
  deps.db.first<{ landed_at: number | null; deleted_at: number | null; removed_at: number | null; key: string; bytes: number; sha256: string; n: number }>("SELECT landed_at, deleted_at, removed_at, key, bytes, sha256, n FROM direct_put WHERE id = ?", [id]);

/** An upload id no upload has. */
export const inventedUpload = () => `up_${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
/** A put id no row has. */
export const inventedPut = () => `put_${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
