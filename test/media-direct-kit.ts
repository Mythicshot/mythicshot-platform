// What the tests of images and clips sent straight to storage share (Plan 7a, card U4,
// src/media-direct.ts): an item's file and parts, and the three requests of a part sent straight to
// the store, through the real routes and a site that can sign (makeDirectDeps of the harness).
import { makeDirectDeps } from "#harness";
import { PART_BYTES } from "../src/media.ts";
import type { Deps } from "../src/ports.ts";
import { gif, jpeg, mp4, png, send, sha256Hex, type Call } from "./bundle.ts";

export type DirectSite = Awaited<ReturnType<typeof makeDirectDeps>>;
export const JSON_HEADERS = { "content-type": "application/json" };
export const NO_ITEM = { error: "not_found", detail: "no such item" };
export const NO_PART = { error: "not_found", detail: "no such part" };

export type Spec = { kind: "image" | "clip"; content_type: string; bytes: number; width: number; height: number; duration_ms?: number };
export const IMAGE: Spec = { kind: "image", content_type: "image/png", bytes: 5000, width: 640, height: 480 };
/** Three parts: two of PART_BYTES and the rest. */
export const CLIP: Spec = { kind: "clip", content_type: "video/mp4", bytes: 2 * PART_BYTES + 500_000, width: 1280, height: 720, duration_ms: 12_000 };

/** The whole file an item of `spec` declares, with a header that matches it; `fill` makes two files differ. */
export function fileOf(spec: Spec, fill = 0): Uint8Array {
  switch (spec.content_type) {
    case "image/png":
      return png(spec.width, spec.height, spec.bytes, fill);
    case "image/jpeg":
      return jpeg(spec.width, spec.height, spec.bytes, fill);
    case "image/gif":
      return gif(spec.width, spec.height, spec.bytes, fill);
    default:
      return mp4(spec.bytes, fill);
  }
}

export const partOf = (file: Uint8Array, n: number) => file.slice(n * PART_BYTES, Math.min(file.length, (n + 1) * PART_BYTES));

export async function startItem(deps: Deps, token: string, spec: Spec): Promise<{ id: string; parts: number }> {
  const made = await send(deps, "POST", "/api/v1/media", { token, body: JSON.stringify(spec), headers: JSON_HEADERS });
  if (made.status !== 201) throw new Error(`create failed: ${made.status} ${made.text}`);
  return { id: made.json.id, parts: made.json.parts };
}

export const askAddress = (deps: Deps, token: string, id: string, n: number | string, body: unknown, headers: Record<string, string> = {}) =>
  send(deps, "POST", `/api/v1/media/${id}/parts/${n}/address`, { token, body: JSON.stringify(body), headers: { ...JSON_HEADERS, ...headers } });

export const sayLanded = (deps: Deps, token: string, id: string, n: number | string, addressId: string, headers: Record<string, string> = {}) =>
  send(deps, "POST", `/api/v1/media/${id}/parts/${n}/landed`, { token, body: JSON.stringify({ address_id: addressId }), headers: { ...JSON_HEADERS, ...headers } });

export const putPart = (deps: Deps, token: string, id: string, n: number, body: Uint8Array) => send(deps, "PUT", `/api/v1/media/${id}/parts/${n}`, { token, body: body as NonNullable<RequestInit["body"]> });
export const commitItem = (deps: Deps, token: string, id: string) => send(deps, "POST", `/api/v1/media/${id}/commit`, { token });
export const deleteItem = (deps: Deps, token: string, id: string) => send(deps, "DELETE", `/api/v1/media/${id}`, { token });

/** An address for `bytes` as part n: the request's answer, and its body for the declared part. */
export async function addressFor(deps: Deps, token: string, id: string, n: number, bytes: Uint8Array): Promise<Call> {
  return askAddress(deps, token, id, n, { bytes: bytes.byteLength, sha256: await sha256Hex(bytes) });
}

/** One part sent straight to the store: the address, the write with it, and the report. */
export async function sendDirect(site: DirectSite, token: string, id: string, n: number, bytes: Uint8Array): Promise<{ address: Call; put: { status: number; code: string | null }; landed: Call }> {
  const address = await addressFor(site.deps, token, id, n, bytes);
  if (address.status !== 200) throw new Error(`address failed: ${address.status} ${address.text}`);
  const put = await site.sendPut(address.json.url, address.json.headers, bytes);
  const landed = await sayLanded(site.deps, token, id, n, address.json.address_id);
  return { address, put, landed };
}

/** Every row of direct_put of one workspace, in a fixed order, for "nothing changed". */
export async function rowsOf(deps: Deps, workspaceId: string): Promise<unknown[]> {
  return deps.db.all("SELECT * FROM direct_put WHERE workspace_id = ? ORDER BY id", [workspaceId]);
}

/** Everything of one workspace's items a request could change: the items, their claims and their address rows. */
export async function itemsOf(deps: Deps, workspaceId: string): Promise<unknown> {
  return {
    media: await deps.db.all("SELECT * FROM media WHERE workspace_id = ? ORDER BY id", [workspaceId]),
    objects: await deps.db.all("SELECT o.* FROM media_object o JOIN media m ON m.id = o.media_id WHERE m.workspace_id = ? ORDER BY o.media_id, o.claim", [workspaceId]),
    puts: await rowsOf(deps, workspaceId),
  };
}

/** A put id no row has. */
export const inventedPut = () => `put_${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
/** An item id no item has. */
export const inventedItem = () => `med_${[...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
