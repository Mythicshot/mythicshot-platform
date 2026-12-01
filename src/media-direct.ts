// Images and clips sent straight to the private store (Plan 7a, card U4): the client asks for a
// signed address for one part of an item, writes the part to the store itself, and says when it is
// done; the server looks at what landed and takes it as if the part had come through
// PUT /api/v1/media/:id/parts/:n (src/media.ts). A tour's step pictures are in src/steps-direct.ts
// (card U5), which shares the helpers exported here.
//
// It is off unless the site sets DIRECT_UPLOADS=on exactly (Config.directUploads, src/direct.ts) on a
// store that can sign (deps.direct: the Node target with its files on R2, the Worker with its four
// signing settings). Off, the capability says false and both requests answer direct_unavailable;
// a delete's clean-up of addresses, the clean-up runs and the counting go on as ever, for rows left
// from when it was on.
//
// - GET /api/v1/uploads/direct: whether this server hands out such addresses, for parts (`media`)
//   and for tours' step pictures (`steps`, the same switch), under a light rate limit. A client that
//   gets false, or a 404 from a server older than this, sends its parts the classic way, which is
//   unchanged.
// - POST /api/v1/media/:id/parts/:n/address {bytes, sha256}: an address for part n. Every check of
//   the classic send runs first, in its order (the caller's credential, the item of its own
//   workspace, open and not past its age, the part number, the part's exact length). Then one read
//   (putStanding) answers, before anything is charged, a part the item holds (part_held), an address
//   of the part that still works (busy, with the seconds until it stops) and the limits of three
//   addresses an hour per part and 8 open per item (address_limit, with the real wait). Then the rate
//   limit of parts, and recordPut (src/direct-record.ts), which writes the address's row BEFORE
//   anything is signed, with the item's own declared length and type and a claim of the server's.
//   Billing does not gate it, as it does not gate the classic send of a part (only the create). The
//   address is answered to the caller only: never logged, audited or stored, and never cached.
// - POST /api/v1/media/:id/parts/:n/landed {address_id}: under a rate limit (a failed lookup counts
//   too). The request first takes a short lease on the address's row (leasePut: one statement), so
//   of reports of one address at once exactly one looks at the store; the others answer 204 when it
//   was taken, or 409 checking. The look: one ranged read of its first bytes and one look at its head
//   for the checksum the store kept (on the Worker the binding's own answer). It must be there, of
//   the declared size, carry no label, have the declared SHA-256, and for part 0 pass the same
//   picture and clip check as a classic send (partZeroProblem), reading the whole part (never more
//   than its size) when the first bytes cannot tell. A store that gives no checksum is answered
//   direct_unavailable, said once in the log. Anything refused is resolved, its object removed
//   (discardPut). What passes is adopted in ONE batch with the item's own claim row, made current
//   exactly as a classic send makes its claim current, within the same bound of loose claims, so the
//   commit, the serving and the delete see no difference. An item past its age has the address
//   resolved at once.
//
// Every query is scoped by the caller's workspace; an item of another workspace answers exactly as
// one that never existed, before anything else is read or counted, and an address id is only ever
// looked up within the caller's own item. Nothing here reads PUBLIC_IMAGE_BASE or writes to the
// public store.
import type { Hono } from "hono";
import { requireAuth, type Auth } from "./auth.ts";
import { DIRECT_LIFETIME_SECONDS, MAX_INSPECT_BYTES, landedVerdict, type LandedVerdict } from "./direct.ts";
import { LATE_LANDING_MS, MAX_OPEN_PUTS, MAX_PUTS_PER_NUMBER, SIGN_MARGIN_MS, adopt, discardPut, landedGuard, leasePut, putOf, putStanding, recordPut, releasePut, type DirectOwner, type DirectRow } from "./direct-record.ts";
import { apiError, json, noContent, readCapped } from "./http.ts";
import { CLAIM_LIFETIME_MS, MAX_LOOSE_CLAIMS, MEDIA_MAX_AGE_MS, loadItem, partLength, partZeroProblem, removeLooseAfterStore, type ItemRow } from "./media.ts";
import { directObjectsOf, isNotNullViolation, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_MEDIA, hitLimit, workspaceKey, type Limit } from "./rate.ts";

/** The capability's path. */
export const DIRECT_UPLOADS_PATH = "/api/v1/uploads/direct";
/** The longest body of the two requests: a short JSON object. */
export const BODY_BYTES = 1024;
/** The bytes looked at of a part other than part 0, whose content is confirmed by its checksum alone. */
const HEAD_BYTES = 16;
/** How long one report holds an address while it looks at its file: far above one look and one read of a part. */
export const LEASE_MS = 60_000;
/** How long a report that found another one looking waits before it asks again. */
export const CHECKING_RETRY_SECONDS = 2;
/** How long a client waits after try_later. */
export const TRY_LATER_SECONDS = 60;
/** The longest wait an address_limit names: an hour. */
export const MAX_WAIT_SECONDS = 3600;

const PART_NUMBER = /^(0|[1-9][0-9]{0,2})$/;
export const ADDRESS_ID = /^put_[0-9a-f]{24}$/;
export const SHA256 = /^[0-9a-fA-F]{64}$/;

const noItem = () => apiError(404, "not_found", "no such item");
const noPart = () => apiError(404, "not_found", "no such part");
const alreadyOnline = () => apiError(409, "already_online", "the item is online and cannot change any more; delete it and start again to change it");
export const unavailable = () => apiError(409, "direct_unavailable", "this server does not take parts straight to storage; send the part through the server");
export const superseded = () => apiError(409, "superseded", "this send did not take its place (it took too long, or a newer send replaced it); check the item and send again what is missing");
export const badBody = (detail: string) => apiError(400, "bad_request", detail);
const partHeld = (n: number) => apiError(409, "part_held", `part ${n} is stored already; send it through the server to replace it`);

/** An answer with a retry-after header, in whole seconds from 1. */
export function withRetry(res: Response, seconds: number): Response {
  res.headers.set("retry-after", String(Math.max(1, Math.ceil(seconds))));
  return res;
}

export const busy = (seconds: number, what = "part") => withRetry(apiError(429, "busy", `this ${what} has an address that still works; send it through the server, or ask again after retry-after`), seconds);
export const addressLimit = (seconds: number, what: { one: string; owner: string } = { one: "part", owner: "item" }) =>
  withRetry(apiError(429, "address_limit", `this ${what.one} was given ${MAX_PUTS_PER_NUMBER} addresses in the last hour, or the ${what.owner} holds ${MAX_OPEN_PUTS} open ones; send it through the server, or ask again after retry-after`), Math.min(MAX_WAIT_SECONDS, seconds));
export const tooMany = (limit: Limit, what: string, retryAfter: number) => withRetry(apiError(429, "too_many_items", `this workspace ${what} ${limit.most} times in the last hour; try again later`), retryAfter);

/** Whether this server hands out addresses now: the switch, and a store that can sign. */
export function directUploadsOn(deps: Deps): boolean {
  return deps.config.directUploads === true && deps.direct !== undefined;
}

/** The JSON object of a short body, or the refusal. */
export async function bodyOf(req: Request): Promise<Record<string, unknown> | Response> {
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

/** The part number of the path, or -1. */
const partNumber = (nText: string) => (PART_NUMBER.test(nText) ? Number(nText) : -1);

/** The item of the caller's own workspace and the part number, checked as the classic send checks them, or the refusal. One call. */
async function itemAndPart(deps: Deps, auth: Auth, id: string, nText: string): Promise<{ item: ItemRow; n: number } | Response> {
  const item = await loadItem(deps, auth, id);
  if (item === null) return noItem();
  if (item.state === "online") return alreadyOnline();
  const n = partNumber(nText);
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

/** Whether this process has said that the store gave no checksum. */
let noChecksumSaid = false;

/** Says once per process that the store kept no checksum for an object written straight to it: an operator's fault. */
export function sayNoChecksum(): void {
  if (noChecksumSaid) return;
  noChecksumSaid = true;
  console.error("direct uploads: the storage gave no checksum for a part written straight to it, so such parts are sent through the server; check the storage before keeping DIRECT_UPLOADS on");
}

/** The answer of a report when the try is not taken because the store was busy, with its wait. */
export const tryLater = (what = "part") => withRetry(apiError(503, "try_later", `the storage did not answer; ask again in a minute, or send the ${what} through the server`), TRY_LATER_SECONDS);

/** Another report of the same address is looking at it. */
export const checking = (what = "part") => withRetry(apiError(409, "checking", `this ${what} is being checked; ask again in a moment`), CHECKING_RETRY_SECONDS);

/** The JSON answer with an address in it: never kept by a cache on the way. */
export function addressAnswer(body: unknown): Response {
  const res = json(200, body);
  res.headers.set("cache-control", "no-store");
  return res;
}

/**
 * At most `max` bytes of a body: the bytes, or "too_large" as soon as one more would be read, the
 * rest of the stream cancelled unread. So a look at a part never holds more than its size, whatever
 * the store sends.
 */
export async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | "too_large"> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) return "too_large";
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function mediaDirectRoutes(app: Hono, deps: Deps): void {
  // Whether parts of images and clips, and tours' step pictures (src/steps-direct.ts), may be sent
  // straight to storage here: one switch for both.
  app.get(DIRECT_UPLOADS_PATH, async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const limit = await hitLimit(deps, LIMITS_MEDIA.capability, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(LIMITS_MEDIA.capability, "asked this", limit.retryAfterSeconds);
    const on = directUploadsOn(deps);
    return json(200, { media: on, steps: on });
  });

  // An address for one part. 200 {address_id, url, headers, expires_at}.
  app.post("/api/v1/media/:id/parts/:n/address", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const found = await itemAndPart(deps, auth, c.req.param("id"), c.req.param("n"));
    if (found instanceof Response) return found;
    const { item, n } = found;
    const signer = deps.direct;
    if (!directUploadsOn(deps) || signer === undefined) return unavailable();
    const length = partLength(item.bytes, item.parts, n);
    const body = await bodyOf(c.req.raw);
    if (body instanceof Response) return body;
    if (typeof body.bytes !== "number" || !Number.isSafeInteger(body.bytes)) return badBody("bytes must be the part's length, a whole number");
    if (body.bytes !== length) return apiError(400, "bad_part", `part ${n} must be exactly ${length} bytes`);
    if (typeof body.sha256 !== "string" || !SHA256.test(body.sha256)) return badBody("sha256 must be the part's SHA-256 as 64 hex characters");
    const sha256 = body.sha256.toLowerCase();

    // What recordPut would refuse, answered with the real wait before anything is charged.
    const owner: DirectOwner = { kind: "media", id: item.id };
    const heldSql = { sql: "EXISTS (SELECT 1 FROM media_object h WHERE h.media_id = ? AND h.n = ? AND h.current = 1)", params: [item.id, n] };
    const now = deps.now();
    const stand = await putStanding(deps, auth.workspaceId, owner, n, heldSql);
    if (stand === null) return unavailable();
    if (stand.held) return partHeld(n);
    if (stand.liveUntil !== null) return busy(Math.floor((stand.liveUntil - now) / 1000) + 1);
    if (stand.recent >= MAX_PUTS_PER_NUMBER) return addressLimit(((stand.recentFirst ?? now) + LATE_LANDING_MS - now) / 1000);
    if (stand.open >= MAX_OPEN_PUTS) return addressLimit(((stand.openFirst ?? now) + LATE_LANDING_MS - now) / 1000);

    // The same limit as a part sent through the server: an address is a send.
    // A replace's parts (src/media.ts) are counted apart from new items', as through the server.
    const partRule = item.replaces === null ? LIMITS_MEDIA.part : LIMITS_MEDIA.replacePart;
    const limit = await hitLimit(deps, partRule, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(partRule, "sent parts", limit.retryAfterSeconds);

    // The row first, with the item's own length and type and the server's claim; only then the address.
    // Held in the same statement: the item still open and within its age, and no stored part n.
    const recorded = await recordPut(deps, {
      workspaceId: auth.workspaceId,
      owner,
      n,
      sha256,
      where: {
        sql: `NOT ${heldSql.sql} AND EXISTS (SELECT 1 FROM media mo WHERE mo.id = ? AND mo.workspace_id = ? AND mo.state = 'uploading' AND mo.created_at >= ?)`,
        params: [...heldSql.params, item.id, auth.workspaceId, deps.now() - MEDIA_MAX_AGE_MS],
      },
    });
    if (!recorded.ok) {
      switch (recorded.reason) {
        case "busy":
          // Changed since the read above (another ask at the same moment): that address's whole life.
          return busy((DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS) / 1000 + 1);
        case "store":
          return tryLater();
        case "before":
          return unavailable();
        case "invalid":
          throw new Error("media-direct: the address row was refused");
        default: {
          // "owner" or "refused": what the item has become says which.
          const after = await standing(deps, auth.workspaceId, item.id, n);
          if (after === "gone") return noItem();
          if (after === "online") return alreadyOnline();
          if (after === "held") return partHeld(n);
          return addressLimit(MAX_WAIT_SECONDS); // the item's cap of open addresses, reached at the same moment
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
    const id = c.req.param("id");
    const item = await loadItem(deps, auth, id);
    if (item === null) {
      // An item of this workspace past its age: its address can never be taken, so it goes now. For
      // any other id (another workspace's, one that never existed) the same one read finds nothing.
      if (directUploadsOn(deps) && directObjectsOf(deps) !== undefined && /^med_[0-9a-f]{24}$/.test(id)) {
        const body = await bodyOf(c.req.raw);
        if (!(body instanceof Response) && typeof body.address_id === "string" && ADDRESS_ID.test(body.address_id)) {
          const aged = await putOf(deps, auth.workspaceId, { kind: "media", id }, body.address_id, {
            sql: "landed_at IS NULL AND deleted_at IS NULL AND EXISTS (SELECT 1 FROM media m WHERE m.id = direct_put.owner_id AND m.workspace_id = direct_put.workspace_id AND m.state = 'uploading' AND m.created_at < ?)",
            params: [deps.now() - MEDIA_MAX_AGE_MS],
          });
          if (aged !== null) await discardPut(deps, aged);
        }
      }
      return noItem();
    }
    if (item.state === "online") return alreadyOnline();
    const n = partNumber(c.req.param("n"));
    if (n < 0 || n >= item.parts) return noPart();
    const objects = directObjectsOf(deps);
    if (!directUploadsOn(deps) || objects === undefined) return unavailable();
    const body = await bodyOf(c.req.raw);
    if (body instanceof Response) return body;
    if (typeof body.address_id !== "string" || !ADDRESS_ID.test(body.address_id)) return badBody("address_id must be the address_id the address was answered with");
    const landedRule = item.replaces === null ? LIMITS_MEDIA.landed : LIMITS_MEDIA.replaceLanded;
    const limit = await hitLimit(deps, landedRule, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(landedRule, "reported parts", limit.retryAfterSeconds);

    const owner: DirectOwner = { kind: "media", id: item.id };
    const row = await putOf(deps, auth.workspaceId, owner, body.address_id);
    if (row === null || row.n !== n) return apiError(404, "no_address", "no such address for this part");
    // Taken already (the answer was lost): the same answer again.
    if (row.landedAt !== null) return noContent();
    // Refused or cleaned up already.
    if (row.deletedAt !== null) return superseded();

    // One report at a time looks at the store.
    const lease = await leasePut(deps, row, LEASE_MS);
    if (lease === "before") return unavailable();
    if (lease === null) {
      const now = await putOf(deps, auth.workspaceId, owner, row.id);
      if (now !== null && now.landedAt !== null) return noContent();
      if (now === null || now.deletedAt !== null) return superseded();
      return checking();
    }
    let done = false;
    try {
      const length = partLength(item.bytes, item.parts, n);
      const inspected = await objects.inspect(row.key, n === 0 ? Math.min(MAX_INSPECT_BYTES, row.bytes) : Math.min(HEAD_BYTES, row.bytes));
      if (inspected !== null && inspected.size === row.bytes && inspected.labels.length === 0 && inspected.sha256 === null) {
        // The store kept no checksum the server can read: the content cannot be confirmed. Not taken,
        // and the app sends the part through the server; an operator's fault, said once.
        sayNoChecksum();
        done = true;
        await discardPut(deps, row);
        return unavailable();
      }
      const verdict = landedVerdict(inspected, { bytes: row.bytes, sha256: row.sha256 });
      let refusal: Response | null = verdict === "ok" ? null : refusalOf(verdict, n, length);
      if (refusal === null && n === 0) refusal = await partZeroOf(deps, item, row, inspected!.head);
      if (refusal !== null) {
        done = true;
        await discardPut(deps, row);
        return refusal;
      }

      const take = () => adopt(deps, auth.workspaceId, owner, [row.id], (rows, at, by) => claimStatements(item.id, rows, at, by, auth.workspaceId));
      let adopted: DirectRow[];
      try {
        adopted = await take();
      } catch (err) {
        if (!isNotNullViolation(err)) throw err;
        // The item holds as many loose claims as a classic send may leave: they are removed, and the
        // part is taken once more; while they cannot be, it waits, and the address stays live.
        if ((await removeLooseAfterStore(deps, item.id, n, row.claim)) === 0) return withRetry(apiError(429, "too_many_items", `${MAX_LOOSE_CLAIMS} sends of this item have not finished; wait for them, or try again later`), CLAIM_LIFETIME_MS / 1000);
        try {
          adopted = await take();
        } catch (again) {
          if (!isNotNullViolation(again)) throw again;
          return withRetry(apiError(429, "too_many_items", `${MAX_LOOSE_CLAIMS} sends of this item have not finished; wait for them, or try again later`), CLAIM_LIFETIME_MS / 1000);
        }
      }
      if (adopted.length === 1) {
        done = true;
        await removeLooseAfterStore(deps, item.id, n, row.claim);
        return noContent();
      }
      // Not taken by this batch: taken meanwhile by this same address (204), or the item was finished,
      // deleted or swept meanwhile, or the address is past its time, so it can never be taken and goes.
      const again = await putOf(deps, auth.workspaceId, owner, row.id);
      if (again !== null && again.landedAt !== null) {
        done = true;
        return noContent();
      }
      done = true;
      await discardPut(deps, row);
      const after = await standing(deps, auth.workspaceId, item.id, n);
      if (after === "gone") return noItem();
      if (after === "online") return alreadyOnline();
      return superseded();
    } finally {
      // A look that failed or waits gives the lease back, so a retry is not held up.
      if (!done) await releasePut(deps, row, lease);
    }
  });
}

/**
 * Part 0's check from the first bytes looked at; when those cannot tell (a file whose size is
 * further in than they reach, such as a JPEG with a long header), the whole part is read from the
 * private store, never more than its size, as a classic send has it, and checked again. The
 * refusal, or null. One call at most.
 */
async function partZeroOf(deps: Deps, item: ItemRow, row: DirectRow, head: Uint8Array): Promise<Response | null> {
  const first = partZeroProblem(item, head);
  if (first === null || head.byteLength >= row.bytes) return first;
  const file = await deps.drafts.get(row.key);
  if (file === null) return refusalOf("missing", 0, row.bytes);
  const data = await readUpTo(file.body, row.bytes);
  if (data === "too_large" || data.byteLength !== row.bytes) return refusalOf("wrong_size", 0, row.bytes);
  return partZeroProblem(item, data);
}

/**
 * The item's own claim row for each adopted row, in adopt's batch: the claim stored and current in
 * place of the one that was, exactly as storeClaim's batch makes a classic send current (src/media.ts).
 * Each holds landedGuard, so none takes effect for a row this batch did not mark, and the mark itself
 * holds the item open (adopt). The claim is taken only while the item then holds at most
 * MAX_LOOSE_CLAIMS claims that are not current (the one it replaced counted), the bound a classic send
 * keeps; when it is not, the last statement breaks the batch on purpose (a claim of NULL), so the
 * mark is undone with it and the address stays live. The object's key is the claim's own (partKey).
 */
function claimStatements(itemId: string, rows: DirectRow[], at: number, by: string, workspaceId: string): Stmt[] {
  return rows.flatMap((r) => {
    const guard = landedGuard(r.id, workspaceId, by);
    return [
      { sql: `UPDATE media_object SET current = 0 WHERE media_id = ? AND n = ? AND current = 1 AND ${guard.sql}`, params: [itemId, r.n, ...guard.params] },
      {
        sql: `INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) SELECT ?, ?, ?, NULL, ?, ?, ?, 1
               WHERE ${guard.sql} AND (SELECT count(*) FROM media_object l WHERE l.media_id = ? AND l.current = 0) <= ${MAX_LOOSE_CLAIMS}`,
        params: [itemId, r.n, r.claim, r.bytes, at, at, ...guard.params, itemId],
      },
      {
        sql: `INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, stored_at, current) SELECT ?, ?, NULL, NULL, ?, ?, NULL, 0
               WHERE ${guard.sql} AND NOT EXISTS (SELECT 1 FROM media_object c WHERE c.media_id = ? AND c.claim = ?)`,
        params: [itemId, r.n, r.bytes, at, ...guard.params, itemId, r.claim],
      },
    ];
  });
}
