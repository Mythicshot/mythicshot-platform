// Images and clips sent straight to the private store (Plan 7a, card U4): the client asks for a
// signed address for one part of an item, writes the part to the store itself, and says when it is
// done; the server looks at what landed and takes it as if the part had come through
// PUT /api/v1/media/:id/parts/:n (src/media.ts). Tours are not here (card U5).
//
// - GET /api/v1/uploads/direct: whether this server hands out such addresses. True only where the
//   private store can sign (deps.direct: the Node target with its files on R2, the Worker with its
//   four signing settings); false on a site whose files are on disk, on a store that cannot sign,
//   and when a signing setting is missing. A client that gets false, or a 404 from a server older
//   than this, sends its parts the classic way, which is unchanged.
// - POST /api/v1/media/:id/parts/:n/address {bytes, sha256}: an address for part n. Every check of
//   the classic send runs first, in its order (the caller's credential, the item of its own
//   workspace, open and not past its age, the part number, the part's exact length), then the
//   billing state, the rate limit of parts, and then recordPut (src/direct-record.ts), which writes
//   the address's row BEFORE anything is signed, with the item's own declared length and type and a
//   claim of the server's, and refuses a part that already has a live address or three in the last
//   hour ("busy"). A part the item already holds (sent either way) takes no address. The address is
//   answered to the caller only: never logged, audited or stored, and never cached.
// - POST /api/v1/media/:id/parts/:n/landed {address_id}: the server looks at the object itself (one
//   ranged read: its real size, the checksum the store kept, its first bytes and its labels). It must
//   be there, of the declared size, carry no label (cache-control, content-encoding,
//   content-disposition or any other a write may store), have the declared SHA-256, and for part 0
//   pass the same picture and clip check as a classic send (partZeroProblem). Anything else is
//   refused with a code, the row resolved and the object removed (discardPut). What passes is
//   adopted in ONE batch with the item's own claim row, made current exactly as a classic send makes
//   its claim current, so the commit, the serving and the delete see no difference.
//
// Every query is scoped by the caller's workspace; an item of another workspace answers exactly as
// one that never existed, before anything else is read, and an address id is only ever looked up
// within the caller's own item. Nothing here reads PUBLIC_IMAGE_BASE or writes to the public store.
import type { Hono } from "hono";
import { requireAuth, type Auth } from "./auth.ts";
import { readOnlyRefusal } from "./billing.ts";
import { MAX_INSPECT_BYTES, landedVerdict, type LandedVerdict } from "./direct.ts";
import { adopt, discardPut, landedGuard, putOf, recordPut, type DirectOwner, type DirectRow } from "./direct-record.ts";
import { apiError, json, noContent, readCapped } from "./http.ts";
import { MEDIA_MAX_AGE_MS, loadItem, partLength, partZeroProblem, removeLooseAfterStore, type ItemRow } from "./media.ts";
import { directObjectsOf, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_MEDIA, hitLimit, workspaceKey } from "./rate.ts";

/** The capability's path. */
export const DIRECT_UPLOADS_PATH = "/api/v1/uploads/direct";
/** The longest body of the two requests: a short JSON object. */
const BODY_BYTES = 1024;
/** The bytes looked at of a part other than part 0, whose content is confirmed by its checksum alone. */
const HEAD_BYTES = 16;
/** How long a client waits after `busy` before it asks again: an address's whole life. */
export const BUSY_RETRY_SECONDS = 180;

const PART_NUMBER = /^(0|[1-9][0-9]{0,2})$/;
const ADDRESS_ID = /^put_[0-9a-f]{24}$/;
const SHA256 = /^[0-9a-fA-F]{64}$/;

const noItem = () => apiError(404, "not_found", "no such item");
const noPart = () => apiError(404, "not_found", "no such part");
const alreadyOnline = () => apiError(409, "already_online", "the item is online and cannot change any more; delete it and start again to change it");
const unavailable = () => apiError(409, "direct_unavailable", "this server does not take parts straight to storage; send the part through the server");
const superseded = () => apiError(409, "superseded", "this send did not take its place (it took too long, or a newer send replaced it); check the item and send again what is missing");
const badBody = (detail: string) => apiError(400, "bad_request", detail);

/** The JSON object of a short body, or the refusal. */
async function bodyOf(req: Request): Promise<Record<string, unknown> | Response> {
  const raw = await readCapped(req, BODY_BYTES);
  if (raw === "too_large") return apiError(413, "too_large", `the request is over ${BODY_BYTES} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return badBody("the body is not JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return badBody("the body must be a JSON object");
  return body as Record<string, unknown>;
}

/** The item of the caller's own workspace and the part number, checked as the classic send checks them, or the refusal. One call. */
async function itemAndPart(deps: Deps, auth: Auth, id: string, nText: string): Promise<{ item: ItemRow; n: number } | Response> {
  const item = await loadItem(deps, auth, id);
  if (item === null) return noItem();
  if (item.state === "online") return alreadyOnline();
  const n = PART_NUMBER.test(nText) ? Number(nText) : -1;
  if (n < 0 || n >= item.parts) return noPart();
  return { item, n };
}

/** What the item has become, for an answer after a refusal: gone, online, or holding part n already. One call. */
async function standing(deps: Deps, workspaceId: string, itemId: string, n: number): Promise<"gone" | "online" | "held" | "open"> {
  const row = await deps.db.first<{ state: string; created_at: number; held: number }>(
    "SELECT m.state, m.created_at, EXISTS (SELECT 1 FROM media_object o WHERE o.media_id = m.id AND o.n = ? AND o.current = 1) AS held FROM media m WHERE m.id = ? AND m.workspace_id = ?",
    [n, itemId, workspaceId],
  );
  if (row === null || row.state === "closing" || (row.state === "uploading" && row.created_at < deps.now() - MEDIA_MAX_AGE_MS)) return "gone";
  if (row.state === "online") return "online";
  return row.held === 1 ? "held" : "open";
}

function busy(): Response {
  const res = apiError(429, "busy", "this part has an address in use, or was given three in the last hour; send it through the server, or ask again later");
  res.headers.set("retry-after", String(BUSY_RETRY_SECONDS));
  return res;
}

const partHeld = (n: number) => apiError(409, "part_held", `part ${n} is stored already; send it through the server to replace it`);

/** The refusal of an object that is not the one declared, by why. */
function refusalOf(verdict: Exclude<LandedVerdict, "ok">, n: number, length: number): Response {
  switch (verdict) {
    case "missing":
      return apiError(409, "not_landed", "nothing arrived for this address; ask for a new address, or send the part through the server");
    case "wrong_size":
      return apiError(400, "bad_part", `part ${n} must be exactly ${length} bytes`);
    case "labelled":
      return apiError(400, "labelled", "the part was stored with a header the server does not take (such as a cache, encoding or file name header); send it again with only the headers the address gave");
    case "checksum":
      return apiError(400, "bad_checksum", "the part's content is not the SHA-256 declared for it");
  }
}

/** The JSON answer with an address in it: never kept by a cache on the way. */
function addressAnswer(body: unknown): Response {
  const res = json(200, body);
  res.headers.set("cache-control", "no-store");
  return res;
}

export function mediaDirectRoutes(app: Hono, deps: Deps): void {
  // Whether parts of images and clips may be sent straight to storage here. `steps` is for tours'
  // pictures (card U5), always false in this version.
  app.get(DIRECT_UPLOADS_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    return json(200, { media: deps.direct !== undefined, steps: false });
  });

  // An address for one part. 200 {address_id, url, headers, expires_at}.
  app.post("/api/v1/media/:id/parts/:n/address", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const found = await itemAndPart(deps, auth, c.req.param("id"), c.req.param("n"));
    if (found instanceof Response) return found;
    const { item, n } = found;
    const signer = deps.direct;
    if (signer === undefined) return unavailable();
    const length = partLength(item.bytes, item.parts, n);
    const body = await bodyOf(c.req.raw);
    if (body instanceof Response) return body;
    if (typeof body.bytes !== "number" || !Number.isSafeInteger(body.bytes)) return badBody("bytes must be the part's length, a whole number");
    if (body.bytes !== length) return apiError(400, "bad_part", `part ${n} must be exactly ${length} bytes`);
    if (typeof body.sha256 !== "string" || !SHA256.test(body.sha256)) return badBody("sha256 must be the part's SHA-256 as 64 hex characters");
    const sha256 = body.sha256.toLowerCase();
    // Billing (src/billing.ts): a read-only workspace sends nothing more; no call without billing.
    const ended = await readOnlyRefusal(deps, auth.workspaceId);
    if (ended !== null) return ended;
    // The same limit as a part sent through the server: an address is a send.
    const limit = await hitLimit(deps, LIMITS_MEDIA.part, await workspaceKey(auth.workspaceId));
    if (limit.over) {
      const res = apiError(429, "too_many_items", `this workspace sent parts ${LIMITS_MEDIA.part.most} times in the last hour; try again later`);
      res.headers.set("retry-after", String(limit.retryAfterSeconds));
      return res;
    }

    // The row first, with the item's own length and type and the server's claim; only then the address.
    // Held in the same statement: the item still open and within its age, and no stored part n.
    const owner: DirectOwner = { kind: "media", id: item.id };
    const recorded = await recordPut(deps, {
      workspaceId: auth.workspaceId,
      owner,
      n,
      sha256,
      where: {
        sql: "NOT EXISTS (SELECT 1 FROM media_object h WHERE h.media_id = ? AND h.n = ? AND h.current = 1) AND EXISTS (SELECT 1 FROM media mo WHERE mo.id = ? AND mo.workspace_id = ? AND mo.state = 'uploading' AND mo.created_at >= ?)",
        params: [item.id, n, item.id, auth.workspaceId, deps.now() - MEDIA_MAX_AGE_MS],
      },
    });
    if (!recorded.ok) {
      switch (recorded.reason) {
        case "busy":
          return busy();
        case "store":
          return apiError(503, "try_later", "the storage did not answer; ask again in a minute, or send the part through the server");
        case "before":
          return unavailable();
        case "invalid":
          throw new Error("media-direct: the address row was refused");
        default: {
          // "owner" or "refused": what the item has become says which.
          const now = await standing(deps, auth.workspaceId, item.id, n);
          if (now === "gone") return noItem();
          if (now === "online") return alreadyOnline();
          if (now === "held") return partHeld(n);
          return busy(); // the item's cap of open addresses, or a change between the read and the write
        }
      }
    }
    if (recorded.bytes !== length || recorded.contentType !== item.content_type) throw new Error("media-direct: the recorded part is not the item's");
    let signed;
    try {
      signed = await signer.presignPut({ key: recorded.key, bytes: recorded.bytes, sha256, contentType: recorded.contentType });
      if (signed.expiresAt > recorded.expiresAt) throw new Error("outlives its row");
    } catch {
      // No address was handed out: the row can never see a write, and goes now.
      const row = await putOf(deps, auth.workspaceId, owner, recorded.id);
      if (row !== null) await discardPut(deps, row);
      throw new Error("media-direct: the address could not be signed");
    }
    return addressAnswer({ address_id: recorded.id, url: signed.url, headers: { ...signed.headers }, expires_at: signed.expiresAt });
  });

  // The client says the part of that address is written. 204 once it is taken.
  app.post("/api/v1/media/:id/parts/:n/landed", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const found = await itemAndPart(deps, auth, c.req.param("id"), c.req.param("n"));
    if (found instanceof Response) return found;
    const { item, n } = found;
    if (directObjectsOf(deps) === undefined) return unavailable();
    const body = await bodyOf(c.req.raw);
    if (body instanceof Response) return body;
    if (typeof body.address_id !== "string" || !ADDRESS_ID.test(body.address_id)) return badBody("address_id must be the address_id the address was answered with");
    const ended = await readOnlyRefusal(deps, auth.workspaceId);
    if (ended !== null) return ended;

    const owner: DirectOwner = { kind: "media", id: item.id };
    const row = await putOf(deps, auth.workspaceId, owner, body.address_id);
    if (row === null || row.n !== n) return apiError(404, "no_address", "no such address for this part");
    // Taken already (the answer was lost): the same answer again.
    if (row.landedAt !== null) return noContent();
    // Refused or cleaned up already.
    if (row.deletedAt !== null) return superseded();
    const objects = directObjectsOf(deps)!;
    const length = partLength(item.bytes, item.parts, n);

    const inspected = await objects.inspect(row.key, n === 0 ? Math.min(MAX_INSPECT_BYTES, row.bytes) : Math.min(HEAD_BYTES, row.bytes));
    const verdict = landedVerdict(inspected, { bytes: row.bytes, sha256: row.sha256 });
    let refusal: Response | null = verdict === "ok" ? null : refusalOf(verdict, n, length);
    if (refusal === null && n === 0) refusal = await partZeroOf(deps, item, row, inspected!.head);
    if (refusal !== null) {
      await discardPut(deps, row);
      return refusal;
    }

    const adopted = await adopt(deps, auth.workspaceId, owner, [row.id], (rows, at, by) => claimStatements(item.id, rows, at, by, auth.workspaceId));
    if (adopted.length === 1) {
      await removeLooseAfterStore(deps, item.id, n, row.claim);
      return noContent();
    }
    // Not taken: the item was finished, deleted or swept meanwhile, or the address is past its time.
    // It can never be taken now, so it goes; what the item has become is the answer.
    await discardPut(deps, row);
    const now = await standing(deps, auth.workspaceId, item.id, n);
    if (now === "gone") return noItem();
    if (now === "online") return alreadyOnline();
    return superseded();
  });
}

/**
 * Part 0's check from the first bytes looked at; when those cannot tell (a file whose size is
 * further in than they reach, such as a JPEG with a long header), the whole part is read from the
 * private store, as a classic send has it, and checked again. The refusal, or null. One call at most.
 */
async function partZeroOf(deps: Deps, item: ItemRow, row: DirectRow, head: Uint8Array): Promise<Response | null> {
  const first = partZeroProblem(item, head);
  if (first === null || head.byteLength >= row.bytes) return first;
  const file = await deps.drafts.get(row.key);
  if (file === null) return refusalOf("missing", 0, row.bytes);
  const data = new Uint8Array(await new Response(file.body).arrayBuffer());
  if (data.byteLength !== row.bytes) return refusalOf("wrong_size", 0, row.bytes);
  return partZeroProblem(item, data);
}

/**
 * The item's own claim row for each adopted row, in adopt's batch: the claim stored and current in
 * place of the one that was, exactly as storeClaim's batch makes a classic send current (src/media.ts).
 * Each holds landedGuard, so none takes effect for a row this batch did not mark, and the mark itself
 * holds the item open (adopt). The object's key is the claim's own (partKey: the same name).
 */
function claimStatements(itemId: string, rows: DirectRow[], at: number, by: string, workspaceId: string): Stmt[] {
  return rows.flatMap((r) => {
    const guard = landedGuard(r.id, workspaceId, by);
    return [
      { sql: `UPDATE media_object SET current = 0 WHERE media_id = ? AND n = ? AND current = 1 AND ${guard.sql}`, params: [itemId, r.n, ...guard.params] },
      {
        sql: `INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) SELECT ?, ?, ?, NULL, ?, ?, ?, 1 WHERE ${guard.sql}`,
        params: [itemId, r.n, r.claim, r.bytes, at, at, ...guard.params],
      },
    ];
  });
}
