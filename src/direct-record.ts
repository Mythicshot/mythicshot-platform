// The record of handed-out upload addresses (Plan 7a, card U3, migration 0034, `direct_put`): the
// statements and pure rules for writing straight to the private store, with no route of its own. Card
// U4 hands out the addresses for the parts of images and clips (src/media-direct.ts), card U5 those for
// the step pictures of a tour's upload (src/steps-direct.ts).
//
// A row moves one way only, each move by one statement that holds its own conditions:
// - live: written by recordPut BEFORE its address may be handed out, with a claim the server mints;
// - landed: adopt (landed_at, landed_by), only while the row is live, past no late window, and its
//   owner still open; from then on the object belongs to the route's own row and is never removed here;
// - claimed: deleted_at, set by recordPut (an expired address of the same step or part), forget, the
//   clean-up's first pass and a workspace's removal, only while the row is not landed; from then on it
//   can never land, and only now may its object be removed;
// - removed: removed_at, once its object was removed after the claim;
// - deleted: the row goes once its own late window (expires_at + LATE_LANDING_MS) is over and its
//   object has been removed once more after that: at once when it was removed early (by recordPut,
//   forget or a removal), or a further LATE_LANDING_MS after removed_at when the first pass removed it;
//   a landed row goes, with no storage call, once its own window is over (or with its owner's forget or
//   its workspace's removal).
// So an object is never removed for a row that is, or can still become, landed, and every object
// that could land under a direct key is named by a row until it has been removed.
//
// What holds for every function here:
// - Every row and every statement is scoped by a workspace. A key is only ever minted through
//   directStepKey or directPartKey (src/object-keys.ts) from a row's own fields; a row whose stored key
//   is not the one its fields make (READABLE_SQL) is left out of every query, so it can never fill a
//   slot, and no object is ever removed for it.
// - Looking at and removing objects uses directObjectsOf(deps) (DirectObjects), present wherever the
//   private store is object storage, signing settings or not; only handing out an address needs a
//   signer (DirectStore). With neither (a site whose files are on disk) nothing here makes a storage call.
// - On a database migration 0034 has not reached (the code started before its migrations ran) every
//   reader finds nothing and every writer refuses, as on a site where nothing was handed out.
//
// No platform API, and nothing here logs a key, an id or an error's text; an unreadable row's stored key
// goes only into its audit row (resolveUnreadable).
import { newId } from "./auth.ts";
import { DIRECT_LIFETIME_SECONDS } from "./direct.ts";
import { PART_BYTES } from "./limits.ts";
import { directPartKey, directStepKey, type DirectKey } from "./object-keys.ts";
import { auditStatement } from "./audit.ts";
import { directObjectsOf, isUniqueViolation, type Deps, type DirectObjects, type Stmt, type Value } from "./ports.ts";

/** The most addresses one owner may hold that are neither landed nor removed: one per step or part number at most, and this many numbers. */
export const MAX_OPEN_PUTS = 8;

/** The most addresses one step or part may be given within any LATE_LANDING_MS, whatever became of them: a further one is "busy". */
export const MAX_PUTS_PER_NUMBER = 3;

/**
 * How long after an address stops working an object may still land, so the clean-up waits this long
 * before its first pass, and again after the first removal before its second. It must exceed the
 * longest time one write may run once started (a write begun just before expires_at that is still
 * sending): that has NOT been measured against the real storage (Plan 7a, the trial), so it is set far
 * above any upload of PART_BYTES on a slow line. A write that lands after the second pass leaves an
 * object no row names (a known limit; README, "Upload addresses").
 */
export const LATE_LANDING_MS = 60 * 60 * 1000;

/**
 * The time a route has between writing a row and signing its address: a row's expires_at is its
 * created_at plus the address's lifetime plus this, so the address a route signs within this time
 * never outlives its row's expires_at. A route must not hand out an address whose expiresAt is past
 * the row's (recordPut answers the row's expiresAt for that check).
 */
export const SIGN_MARGIN_MS = 60_000;

/**
 * A row is adopted only while its late window has at least this long left: the clean-up's first pass
 * comes only once the window is over. The database holds the two apart anyway (a claimed row never
 * lands, a landed row is never claimed); this keeps a slow clock from making an adopt fail for nothing.
 */
export const ADOPT_MARGIN_MS = 60_000;

/**
 * The rows one create's sweep looks at in its own workspace, so a create never gets slow: at most
 * 3 + this many calls (sweepDirect). One, so the worst upload create stays at 37 of the 40 calls.
 */
export const CREATE_SWEEP_PUTS = 1;
/** The rows one forget handles; any more are claimed with them and left to the clean-up to remove. */
export const FORGET_LIMIT = 16;
/** The rows one look of a workspace's removal reads. */
const REMOVAL_PAGE = 10;
/** The rows one page of the Node storage-sweep command reads, and the most it handles in one run. */
export const NODE_SWEEP_PAGE = 50;
export const NODE_SWEEP_MAX = 1000;
/** The unreadable rows one look names (logged by id) or a removal deletes. */
const UNREADABLE_PAGE = 10;

/** Who a row belongs to: a tour's upload or a shared item, by id. */
export type DirectOwner = { kind: "upload"; id: string } | { kind: "media"; id: string };

/** A row as read, with its key minted from its own fields. */
export type DirectRow = {
  id: string;
  workspaceId: string;
  owner: DirectOwner;
  n: number;
  claim: string;
  key: DirectKey;
  bytes: number;
  sha256: string;
  type: string;
  createdAt: number;
  expiresAt: number;
  landedAt: number | null;
  landedBy: string | null;
  deletedAt: number | null;
  removedAt: number | null;
};

type Raw = {
  id: string;
  workspace_id: string;
  owner_kind: string;
  owner_id: string;
  n: number;
  claim: string;
  key: string;
  bytes: number;
  sha256: string;
  content_type: string;
  created_at: number;
  expires_at: number;
  landed_at: number | null;
  landed_by: string | null;
  deleted_at: number | null;
  removed_at: number | null;
};

const COLUMNS = "id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at, landed_at, landed_by, deleted_at, removed_at";

/**
 * The condition, over `direct_put` in scope, that a row's stored key is exactly the key its own fields
 * make (src/object-keys.ts: stepKey's and partKey's forms, the number padded to three digits). Every
 * query here holds it, so a row that fails it (none can be written by recordPut) never fills a slot.
 * No parameter.
 */
export const READABLE_SQL =
  "key = CASE owner_kind WHEN 'upload' THEN 'u/' || owner_id || '/step-' || substr('00' || n, -3) || '.' || claim || '.' || CASE content_type WHEN 'image/png' THEN 'png' WHEN 'image/jpeg' THEN 'jpg' END" +
  " WHEN 'media' THEN 'm/' || owner_id || '/part-' || substr('00' || n, -3) || '.' || claim END";

// ---------------------------------------------------------------------------------------------
// A database migration 0034 has not reached.

const BEFORE_DIRECT = /(?:^|: )no such table: (?:main\.)?direct_put(?:$|:| at offset )/;

/** True for the failure of a statement on a database migration 0034 has not reached: the table by its name, as both runtimes write it. */
export function isBeforeDirect(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_DIRECT.test(e.message)) return true;
  }
  return false;
}

/** A statement that names the table, and on a database migration 0034 has not reached the same without it. One call, or two only on such a database. */
export async function beforeDirectToo<T>(withTable: () => Promise<T>, without: () => Promise<T>): Promise<T> {
  try {
    return await withTable();
  } catch (err) {
    if (!isBeforeDirect(err)) throw err;
    return without();
  }
}

// ---------------------------------------------------------------------------------------------
// The usage rule.

/**
 * The usage rule. A row counts its declared bytes toward its workspace's allowance until it is landed
 * (the route's own row counts the object from then on), or until its object has been removed AND no
 * write can land under its key any more: a row removed after its late window ended (expires_at +
 * LATE_LANDING_MS, the clean-up's first pass) stops counting when it is removed; a row removed earlier
 * (recordPut clearing an expired address, forget, a workspace's removal) goes on counting until the
 * second pass removes its object once more and deletes the row, which happens only once its own window
 * has ended. So a slow write that lands after an early removal is always counted, and a claimed row
 * whose removal failed counts too. For a shared item every such row counts, beside the item's declared
 * bytes: an over-count of one part for each address handed out for a part, for as long as it counts.
 * For a tour's upload that is closing or gone (committed, aborted or swept) every such row counts, as
 * the reservation no longer does; while the upload is open, every such row of a step counts except the
 * newest row of that step (by created_at, then id), which its reservation is taken to cover, unless the
 * upload holds that step already (an upload_step row: sent the classic way, under way, or reused by a
 * replace), whose reservation the held step spends: then the newest row counts too. No step the server
 * holds gets a new row (recordPut); this covers a row handed out before the step was sent the classic
 * way, whose write may still land. For a new tour or a new chapter
 * the reservation holds every declared step, so that is exact. For a replace it is NOT: its reservation
 * holds only what the chapter grows by (src/uploads.ts, reservedFor less replacedBytes), so the newest
 * row of each step it sends straight to the store goes uncounted while the replace is open, as a step
 * sent the classic way does today; a known follow-up, bounded by MAX_OPEN_PUTS steps of PART_BYTES per
 * open replace, times the open uploads a workspace may have (5 by default), until the upload is swept
 * after UPLOAD_MAX_AGE_MS. Every other state of a row counts. At most MAX_PUTS_PER_NUMBER rows
 * of one step or part are written in any LATE_LANDING_MS (recordPut), so a client retrying can only
 * raise the count for a while, never hide bytes.
 * `ctx.uploadOpen`: an upload row of that id in the row's workspace whose closing_at is null exists;
 * `ctx.newest`: no row of the same owner and number was written after this one;
 * `ctx.stepHeld`: the upload holds an upload_step row of that number.
 * DIRECT_UPLOAD_BYTES_SQL and directMediaBytesSql are this rule in SQL (test/direct-record.test.ts holds them equal).
 */
export function directCountedBytes(row: { ownerKind: "upload" | "media"; landedAt: number | null; removedAt: number | null; expiresAt: number; bytes: number }, ctx: { uploadOpen: boolean; newest: boolean; stepHeld: boolean }): number {
  if (row.landedAt !== null) return 0;
  if (row.removedAt !== null && row.removedAt >= row.expiresAt + LATE_LANDING_MS) return 0;
  if (row.ownerKind === "upload" && ctx.uploadOpen && ctx.newest && !ctx.stepHeld) return 0;
  return row.bytes;
}

/** The condition, over the row `d` of direct_put, that it counts whatever its owner (directCountedBytes' first two rules). No parameter. */
const COUNTING = `d.landed_at IS NULL AND (d.removed_at IS NULL OR d.removed_at < d.expires_at + ${LATE_LANDING_MS})`;

/** The content types of each kind of item (src/media.ts). A part's type is its item's. */
const KIND_TYPES = { image: ["image/png", "image/jpeg"], clip: ["image/gif", "video/mp4"] } as const;

/**
 * The bytes of a workspace's rows of tour uploads that count (directCountedBytes), as a scalar
 * subquery over the row `p` that holds the workspace id as p.ws. No parameter. src/usage.ts counts it
 * with the uploads in progress.
 */
export const DIRECT_UPLOAD_BYTES_SQL =
  `(SELECT coalesce(sum(d.bytes), 0) FROM direct_put d WHERE d.workspace_id = p.ws AND d.owner_kind = 'upload' AND ${COUNTING}` +
  " AND (NOT EXISTS (SELECT 1 FROM upload du WHERE du.id = d.owner_id AND du.workspace_id = d.workspace_id AND du.closing_at IS NULL)" +
  " OR EXISTS (SELECT 1 FROM direct_put dn WHERE dn.workspace_id = d.workspace_id AND dn.owner_kind = 'upload' AND dn.owner_id = d.owner_id AND dn.n = d.n AND (dn.created_at > d.created_at OR (dn.created_at = d.created_at AND dn.id > d.id)))" +
  " OR EXISTS (SELECT 1 FROM upload_step dh WHERE dh.upload_id = d.owner_id AND dh.n = d.n)))";

/**
 * The bytes of a workspace's rows of shared items that count (directCountedBytes), as a scalar
 * subquery over the row `p`; with a kind, those of that kind's items alone, by the part's type, so a
 * row counts in its kind's part also when its item's row is gone. No parameter.
 */
export function directMediaBytesSql(kind?: "image" | "clip"): string {
  const only = kind === undefined ? "" : ` AND d.content_type IN (${KIND_TYPES[kind].map((t) => `'${t}'`).join(", ")})`;
  return `(SELECT coalesce(sum(d.bytes), 0) FROM direct_put d WHERE d.workspace_id = p.ws AND d.owner_kind = 'media' AND ${COUNTING}${only})`;
}

/** Every piece of usage SQL that names the table: on a database migration 0034 has not reached each is made 0 (src/usage.ts, beforeBrandBytes). */
export const DIRECT_USAGE_SQLS: readonly string[] = [DIRECT_UPLOAD_BYTES_SQL, directMediaBytesSql(), directMediaBytesSql("image"), directMediaBytesSql("clip")];

/** The same statement with every piece of DIRECT_USAGE_SQLS made 0. */
export function withoutDirectBytes(sql: string): string {
  let out = sql;
  for (const piece of DIRECT_USAGE_SQLS) out = out.split(piece).join("0");
  return out;
}

// ---------------------------------------------------------------------------------------------
// Rows and keys.

const STEP_TYPE: Record<string, "png" | "jpg"> = { "image/png": "png", "image/jpeg": "jpg" };

/** The key of a row's fields, minted, or null when they make no key (never handed to the store). */
function keyOf(workspaceId: string, owner: DirectOwner, n: number, claim: string, type: string): DirectKey | null {
  try {
    if (owner.kind === "upload") {
      const stepType = STEP_TYPE[type];
      if (stepType === undefined) return null;
      return directStepKey({ workspaceId, uploadId: owner.id, n, claim, type: stepType });
    }
    return directPartKey({ workspaceId, mediaId: owner.id, n, claim });
  } catch {
    return null;
  }
}

/** A row as read, or null when its stored key is not exactly the key its own fields make (READABLE_SQL keeps such rows out; this checks again). */
function rowOf(r: Raw): DirectRow | null {
  if (r.owner_kind !== "upload" && r.owner_kind !== "media") return null;
  const owner: DirectOwner = { kind: r.owner_kind, id: r.owner_id };
  const key = keyOf(r.workspace_id, owner, r.n, r.claim, r.content_type);
  if (key === null || key !== r.key) return null;
  return {
    id: r.id,
    workspaceId: r.workspace_id,
    owner,
    n: r.n,
    claim: r.claim,
    key,
    bytes: r.bytes,
    sha256: r.sha256,
    type: r.content_type,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    landedAt: r.landed_at,
    landedBy: r.landed_by,
    deletedAt: r.deleted_at,
    removedAt: r.removed_at,
  };
}

function rowsOf(raw: Raw[]): DirectRow[] {
  return raw.map(rowOf).filter((r): r is DirectRow => r !== null);
}

/** The condition, over no row in scope, that the owner is still open in its workspace. Two parameters: the owner's id, the workspace. */
function ownerOpenSql(kind: DirectOwner["kind"]): string {
  return kind === "upload"
    ? "EXISTS (SELECT 1 FROM upload ou WHERE ou.id = ? AND ou.workspace_id = ? AND ou.closing_at IS NULL)"
    : "EXISTS (SELECT 1 FROM media om WHERE om.id = ? AND om.workspace_id = ? AND om.state = 'uploading')";
}

/**
 * The owner's row, open, in this workspace, with what it declared for number n: its `bytes` (a step's
 * from the upload's manifest; a part's from the item's size: PART_BYTES, or the rest for the last) and
 * its content `type` (a step's from its image's name, as src/uploads.ts reads it; a part's the item's).
 * No row when the owner is not open there or has no such number.
 */
function declared(owner: DirectOwner, workspaceId: string, n: number): { sql: string; params: Value[] } {
  if (owner.kind === "upload") {
    const step = (path: string) => `json_extract(u.manifest, '$.steps[' || (CAST(? AS INTEGER) - 1) || ']${path}')`;
    return {
      sql: `SELECT u.id AS id, u.workspace_id AS workspace_id, ${step(".bytes")} AS bytes,
                   CASE WHEN ${step(".image")} LIKE '%.png' THEN 'image/png' ELSE 'image/jpeg' END AS type
              FROM upload u WHERE u.id = ? AND u.workspace_id = ? AND u.closing_at IS NULL AND ${step("")} IS NOT NULL`,
      params: [n, n, owner.id, workspaceId, n],
    };
  }
  return {
    sql: `SELECT m.id AS id, m.workspace_id AS workspace_id, CASE WHEN CAST(? AS INTEGER) < m.parts - 1 THEN ${PART_BYTES} ELSE m.bytes - ${PART_BYTES} * (m.parts - 1) END AS bytes, m.content_type AS type
            FROM media m WHERE m.id = ? AND m.workspace_id = ? AND m.state = 'uploading' AND CAST(? AS INTEGER) BETWEEN 0 AND m.parts - 1`,
    params: [n, owner.id, workspaceId, n],
  };
}

/**
 * The condition, over no row in scope, that no table already names this key as a stored file: for a
 * step, the upload steps, the tours' steps and the pictures waiting to be removed (all the `u/` keys
 * the server writes, src/uploads.ts); for a part, the item's claim rows (src/media.ts names a part by
 * its item, number and claim). Its parameters.
 */
function unusedKeySql(owner: DirectOwner, n: number, claim: string, key: string): { sql: string; params: Value[] } {
  if (owner.kind === "upload") {
    return {
      sql: "NOT EXISTS (SELECT 1 FROM upload_step WHERE image_key = ?) AND NOT EXISTS (SELECT 1 FROM step WHERE image_key = ?) AND NOT EXISTS (SELECT 1 FROM replaced_object WHERE image_key = ?) AND NOT EXISTS (SELECT 1 FROM deleted_object WHERE image_key = ?)",
      params: [key, key, key, key],
    };
  }
  return { sql: "NOT EXISTS (SELECT 1 FROM media_object WHERE media_id = ? AND n = ? AND claim = ?)", params: [owner.id, n, claim] };
}

/** A fresh claim of the server's own: 24 lower-case hex characters, random, as the claims of src/media.ts. */
function newClaim(): string {
  return newId("med").slice(4);
}

/** What a route asks an address for. Its bytes and content type are the owner's own, read by recordPut; the claim is the server's. */
export type PutRequest = {
  /** The caller's own workspace, from its credential: never from the request. */
  workspaceId: string;
  owner: DirectOwner;
  /** The step number (1 to 999) of an upload, or the part number (0 to 998) of an item. */
  n: number;
  /** The declared SHA-256 as the client sent it: 64 hex characters, either case. */
  sha256: string;
  /** A further condition the row is written only under (the route's own, such as a cap on its item's sends), over no row in scope, with its parameters. */
  where?: { sql: string; params: Value[] };
};

/**
 * Why an address was not recorded:
 * - "owner": the owner is not open in this workspace, or has no such step or part;
 * - "busy": that step or part already has a live address (one that has not expired), or has been
 *   given MAX_PUTS_PER_NUMBER addresses within the last LATE_LANDING_MS, or, for a step, has landed
 *   already or is held by the server sent the classic way (an upload_step row: stored, under way, or
 *   reused by a replace);
 * - "store": an expired address of that step or part has an object that could not be removed yet (or
 *   no store to remove it with), so no new one may be handed out;
 * - "refused": the statement's own conditions refused it at that moment (the owner's cap, a key some
 *   table names, the route's own condition, or a change between the read and the write);
 * - "invalid": the database refused the row (a check);
 * - "before": a database migration 0034 has not reached.
 */
export type PutRefusal = "owner" | "busy" | "store" | "refused" | "invalid" | "before";

/** A row written: its id, the key to sign (a DirectKey, minted from the row), the latest moment its address may still be used, and what may be signed: the owner's declared bytes and type. */
export type RecordedPut = { ok: true; id: string; key: DirectKey; expiresAt: number; bytes: number; contentType: string } | { ok: false; reason: PutRefusal };

type Declared = { bytes: number | null; type: string; prev: string | null; landed: number; recent: number; classic: number };

/**
 * Writes the row of one address, BEFORE the address may be handed out. The claim is minted here and
 * never taken from the caller; the bytes and the content type are the owner's own (declared), so
 * what may be signed is exactly what the owner declared for that step or part.
 *
 * At most one address per step or part is neither landed nor removed (the index direct_put_live): one
 * that is still live refuses a new one ("busy"); one that has expired is claimed, its object removed
 * and the row marked removed here, first, and only then is the new row written; a removal that fails
 * refuses ("store") and leaves the claimed row for the clean-up. A step or part given
 * MAX_PUTS_PER_NUMBER addresses within LATE_LANDING_MS refuses another ("busy"), and so does a step that
 * has landed or that the server holds sent the classic way (an upload_step row, reused ones included).
 * The insert holds every condition again in one statement: the owner open in the caller's workspace,
 * the declared bytes and type, no live row of that number, fewer than MAX_PUTS_PER_NUMBER rows of it
 * in the window, fewer than MAX_OPEN_PUTS live rows of the owner, a key no table names, no landed or
 * classic step, and the route's own `where`.
 *
 * Two calls (the read, the insert); three more and one removal when an expired address is cleared
 * first (the claim, the removal, the mark). A database refusal is an answer ("busy", "refused", "invalid"), never thrown. Throws
 * Error("direct: bad put") for a request that makes no row, before any call.
 */
export async function recordPut(deps: Deps, r: PutRequest): Promise<RecordedPut> {
  const { workspaceId, owner, n } = r;
  const sha256 = typeof r.sha256 === "string" ? r.sha256.toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("direct: bad put");
  if (typeof n !== "number" || !Number.isInteger(n) || n < (owner.kind === "upload" ? 1 : 0) || n > 999) throw new Error("direct: bad put");
  // The owner's id and the workspace's shapes: a key made of them must be one (checked with a made-up claim).
  if (keyOf(workspaceId, owner, n, "0".repeat(24), owner.kind === "upload" ? "image/png" : "image/png") === null) throw new Error("direct: bad put");
  const refused = (reason: PutRefusal): RecordedPut => ({ ok: false, reason });
  const live = "workspace_id = ? AND owner_kind = ? AND owner_id = ? AND n = ? AND landed_at IS NULL AND removed_at IS NULL";
  const liveParams: Value[] = [workspaceId, owner.kind, owner.id, n];

  const decl = declared(owner, workspaceId, n);
  const read = await beforeDirectToo<Declared | null | "before">(
    () =>
      deps.db.first<Declared>(
        `SELECT o.bytes AS bytes, o.type AS type,
                (SELECT json_object('id', d.id, 'claim', d.claim, 'expires_at', d.expires_at, 'deleted_at', d.deleted_at, 'type', d.content_type, 'key', d.key)
                   FROM direct_put d WHERE ${live} AND ${READABLE_SQL} LIMIT 1) AS prev,
                (SELECT count(*) FROM direct_put d WHERE d.workspace_id = ? AND d.owner_kind = ? AND d.owner_id = ? AND d.n = ? AND d.landed_at IS NOT NULL) AS landed,
                (SELECT count(*) FROM direct_put d WHERE d.workspace_id = ? AND d.owner_kind = ? AND d.owner_id = ? AND d.n = ? AND d.created_at > ?) AS recent,
                ${owner.kind === "upload" ? "(SELECT count(*) FROM upload_step us WHERE us.upload_id = ? AND us.n = ?)" : "0"} AS classic
           FROM (${decl.sql}) o`,
        [...liveParams, ...liveParams, ...liveParams, deps.now() - LATE_LANDING_MS, ...(owner.kind === "upload" ? [owner.id, n] : []), ...decl.params],
      ),
    async () => "before" as const,
  );
  if (read === "before") return refused("before");
  if (read === null || typeof read.bytes !== "number" || !Number.isInteger(read.bytes) || read.bytes < 1 || read.bytes > PART_BYTES) return refused("owner");
  if (owner.kind === "upload" && (read.landed > 0 || read.classic > 0)) return refused("busy");
  if (read.recent >= MAX_PUTS_PER_NUMBER) return refused("busy");
  const now = deps.now();

  // An address of this number that is neither landed nor removed: live refuses, expired is cleared first.
  if (read.prev !== null) {
    const prev = JSON.parse(read.prev) as { id: string; claim: string; expires_at: number; deleted_at: number | null; type: string; key: string };
    if (prev.expires_at >= now) return refused("busy");
    const objects = directObjectsOf(deps);
    const prevKey = keyOf(workspaceId, owner, n, prev.claim, prev.type);
    if (objects === undefined || prevKey === null || prevKey !== prev.key) return refused("store");
    // Claimed first: from here on it can never land, so its object may go.
    const claimed = await deps.db.run(`UPDATE direct_put SET deleted_at = coalesce(deleted_at, ?) WHERE id = ? AND ${live}`, [now, prev.id, ...liveParams]);
    if (claimed.changes !== 1) return refused("busy"); // landed or removed meanwhile: the insert is not tried on a guess
    try {
      await objects.remove(prevKey);
    } catch {
      return refused("store");
    }
    await deps.db.run("UPDATE direct_put SET removed_at = ? WHERE id = ? AND workspace_id = ? AND deleted_at IS NOT NULL AND landed_at IS NULL AND removed_at IS NULL", [deps.now(), prev.id, workspaceId]);
  }

  const claim = newClaim();
  const key = keyOf(workspaceId, owner, n, claim, read.type);
  if (key === null) return refused("invalid");
  const id = newId("put");
  const expiresAt = now + DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS;
  const unused = unusedKeySql(owner, n, claim, key);
  const extra = r.where === undefined ? "" : ` AND (${r.where.sql})`;
  // A step already landed, or one the server holds a claim for sent the classic way (src/uploads.ts:
  // stored, under way, or reused by a replace), takes no direct address: its reservation is spoken for.
  const landedStep = owner.kind === "upload"
    ? ` AND NOT EXISTS (SELECT 1 FROM direct_put l WHERE l.workspace_id = ? AND l.owner_kind = 'upload' AND l.owner_id = ? AND l.n = ? AND l.landed_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM upload_step us WHERE us.upload_id = ? AND us.n = ?)`
    : "";
  const sql = `INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at)
     SELECT ?, o.workspace_id, ?, o.id, ?, ?, ?, o.bytes, ?, o.type, ?, ? FROM (${decl.sql}) o
      WHERE o.type = ? AND o.bytes BETWEEN 1 AND ${PART_BYTES}
        AND NOT EXISTS (SELECT 1 FROM direct_put d WHERE ${live})
        AND (SELECT count(*) FROM direct_put r WHERE r.workspace_id = ? AND r.owner_kind = ? AND r.owner_id = ? AND r.n = ? AND r.created_at > ?) < ${MAX_PUTS_PER_NUMBER}
        AND (SELECT count(*) FROM direct_put c WHERE c.workspace_id = ? AND c.owner_kind = ? AND c.owner_id = ? AND c.landed_at IS NULL AND c.removed_at IS NULL AND ${READABLE_SQL}) < ${MAX_OPEN_PUTS}
        AND ${unused.sql}${landedStep}${extra}`;
  const params: Value[] = [
    id, owner.kind, n, claim, key, sha256, now, expiresAt, ...decl.params,
    read.type, ...liveParams, ...liveParams, now - LATE_LANDING_MS, workspaceId, owner.kind, owner.id, ...unused.params,
    ...(owner.kind === "upload" ? [workspaceId, owner.id, n, owner.id, n] : []), ...(r.where?.params ?? []),
  ];
  let made: boolean;
  try {
    made = (await deps.db.run(sql, params)).changes === 1;
  } catch (err) {
    if (isUniqueViolation(err)) return refused(/direct_put\.key|direct_put_key/.test(String((err as Error).message)) ? "refused" : "busy");
    if (/\bCHECK constraint failed\b/.test(err instanceof Error ? err.message : "")) return refused("invalid");
    throw err;
  }
  if (!made) return refused("refused");
  return { ok: true, id, key, expiresAt, bytes: read.bytes, contentType: read.type };
}

/**
 * The owner's rows that are live or claimed and not yet removed and not landed, by number and then
 * oldest first, with `n` that step or part's alone: what a route looks at when the client says a write
 * is done. Only rows of the caller's workspace. One call; none on a database migration 0034 has not reached.
 */
export async function openPuts(deps: Deps, workspaceId: string, owner: DirectOwner, n?: number): Promise<DirectRow[]> {
  const only = n === undefined ? "" : " AND n = ?";
  return beforeDirectToo(
    async () =>
      rowsOf(
        await deps.db.all<Raw>(
          `SELECT ${COLUMNS} FROM direct_put WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND landed_at IS NULL AND deleted_at IS NULL AND ${READABLE_SQL}${only} ORDER BY n, created_at, id LIMIT ?`,
          [workspaceId, owner.kind, owner.id, ...(n === undefined ? [] : [n]), FORGET_LIMIT],
        ),
      ),
    async () => [],
  );
}

/**
 * One row of the caller's workspace and owner, by its id, in any state: what a route reads when the
 * client says the write of that address is done. Null for an id of another workspace or owner, an id
 * no row has, and a row whose stored key is not its fields' own. `also`: a further condition over
 * `direct_put` in scope, with its parameters (a route's, such as its owner being past its age). One
 * call; none for an id that is not one, or on a database migration 0034 has not reached (which finds nothing).
 */
export async function putOf(deps: Deps, workspaceId: string, owner: DirectOwner, id: string, also?: { sql: string; params: Value[] }): Promise<DirectRow | null> {
  if (typeof id !== "string" || !/^put_[0-9a-f]{24}$/.test(id)) return null;
  return beforeDirectToo(
    async () => {
      const raw = await deps.db.first<Raw>(
        `SELECT ${COLUMNS} FROM direct_put WHERE id = ? AND workspace_id = ? AND owner_kind = ? AND owner_id = ? AND ${READABLE_SQL}${also === undefined ? "" : ` AND (${also.sql})`}`,
        [id, workspaceId, owner.kind, owner.id, ...(also?.params ?? [])],
      );
      return raw === null ? null : rowOf(raw);
    },
    async () => null,
  );
}

/**
 * Resolves one row that is not landed, as a route does with an address whose object it refused: claims
 * it (from then on it can never land), removes its object, and marks it removed, each only while the
 * row is still in that state. Being removed early (before its late window), it goes on counting until
 * the clean-up's second pass removes its object once more and deletes it (directCountedBytes), so a
 * write that lands after this is still counted and removed. Answers "removed" when the object was
 * removed, "claimed" when the removal failed (the row stays claimed and counted, for the clean-up), and
 * "none" when the row was landed or removed already, or no store can remove objects. At most three
 * calls (the claim, the removal, the mark); never throws.
 */
export async function discardPut(deps: Deps, row: DirectRow): Promise<"removed" | "claimed" | "none"> {
  const objects = directObjectsOf(deps);
  if (objects === undefined || row.landedAt !== null || row.removedAt !== null) return "none";
  try {
    const claimed = await deps.db.run(
      "UPDATE direct_put SET deleted_at = coalesce(deleted_at, ?) WHERE id = ? AND workspace_id = ? AND owner_kind = ? AND owner_id = ? AND key = ? AND landed_at IS NULL AND removed_at IS NULL",
      [deps.now(), row.id, row.workspaceId, row.owner.kind, row.owner.id, row.key],
    );
    if (claimed.changes !== 1) return "none";
  } catch {
    // Fixed text only: the error could carry anything a back end put in its message.
    console.error("upload address: could not mark one for removal; the clean-up removes it later");
    return "none";
  }
  try {
    await objects.remove(row.key);
  } catch {
    // Left claimed: still counted, removed by the clean-up.
    return "claimed";
  }
  try {
    const mark = markRemoved(row, deps.now());
    await deps.db.run(mark.sql, mark.params);
  } catch {
    // Claimed and its object removed: the clean-up's second pass removes it again and deletes the row.
  }
  return "removed";
}

/**
 * Takes the short lease on a live row (migration 0036, `checking_until`) for one request that will look
 * at its file: in one statement, only while the row is neither landed nor claimed and no lease of
 * another request is running. Answers the lease's end when taken, null when another request holds it
 * or the row is no longer live, and "before" on a database migration 0036 has not reached. One call.
 */
export async function leasePut(deps: Deps, row: DirectRow, ms: number): Promise<number | null | "before"> {
  const now = deps.now();
  const until = now + ms;
  try {
    const took = await deps.db.run(
      "UPDATE direct_put SET checking_until = ? WHERE id = ? AND workspace_id = ? AND owner_kind = ? AND owner_id = ? AND key = ? AND landed_at IS NULL AND deleted_at IS NULL AND (checking_until IS NULL OR checking_until < ?)",
      [until, row.id, row.workspaceId, row.owner.kind, row.owner.id, row.key, now],
    );
    return took.changes === 1 ? until : null;
  } catch (err) {
    if (isBeforeChecking(err)) return "before";
    throw err;
  }
}

/** Gives a lease back, only while it is still the one this request took. One call; never throws. */
export async function releasePut(deps: Deps, row: DirectRow, until: number): Promise<void> {
  try {
    await deps.db.run("UPDATE direct_put SET checking_until = NULL WHERE id = ? AND workspace_id = ? AND checking_until = ?", [row.id, row.workspaceId, until]);
  } catch {
    // It ends by itself.
  }
}

/** True for the failure of a statement on a database migration 0036 has not reached. */
function isBeforeChecking(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/no such column: checking_until/.test(e.message)) return true;
  }
  return false;
}

/**
 * Where one step or part of an owner stands before an address is asked for, in one read, so a route
 * can answer a refusal recordPut would give, with the real wait, before it charges anything:
 * `liveUntil`, the expires_at of an address of that number that still works (null for none);
 * `recent`, how many addresses that number was given within LATE_LANDING_MS, and `recentFirst` the
 * created_at of the oldest of them; `open`, how many addresses of the owner are neither landed nor
 * removed, and `openFirst` the earliest expires_at among them. `held`: the route's own condition,
 * over no row in scope, with its parameters, answered as 1 or 0. One call; on a database migration
 * 0034 has not reached, null.
 */
export async function putStanding(
  deps: Deps,
  workspaceId: string,
  owner: DirectOwner,
  n: number,
  held: { sql: string; params: Value[] },
): Promise<{ held: boolean; liveUntil: number | null; recent: number; recentFirst: number | null; open: number; openFirst: number | null } | null> {
  const now = deps.now();
  const mine = "d.workspace_id = ? AND d.owner_kind = ? AND d.owner_id = ?";
  const mineParams: Value[] = [workspaceId, owner.kind, owner.id];
  return beforeDirectToo(
    async () => {
      const row = await deps.db.first<{ held: number; live_until: number | null; recent: number; recent_first: number | null; open: number; open_first: number | null }>(
        `SELECT (${held.sql}) AS held,
                (SELECT max(d.expires_at) FROM direct_put d WHERE ${mine} AND d.n = ? AND d.landed_at IS NULL AND d.removed_at IS NULL AND d.expires_at >= ?) AS live_until,
                (SELECT count(*) FROM direct_put d WHERE ${mine} AND d.n = ? AND d.created_at > ?) AS recent,
                (SELECT min(d.created_at) FROM direct_put d WHERE ${mine} AND d.n = ? AND d.created_at > ?) AS recent_first,
                (SELECT count(*) FROM direct_put d WHERE ${mine} AND d.landed_at IS NULL AND d.removed_at IS NULL) AS open,
                (SELECT min(d.expires_at) FROM direct_put d WHERE ${mine} AND d.landed_at IS NULL AND d.removed_at IS NULL) AS open_first`,
        [...held.params, ...mineParams, n, now, ...mineParams, n, now - LATE_LANDING_MS, ...mineParams, n, now - LATE_LANDING_MS, ...mineParams, ...mineParams],
      );
      if (row === null) return null;
      return { held: row.held === 1, liveUntil: row.live_until, recent: row.recent, recentFirst: row.recent_first, open: row.open, openFirst: row.open_first };
    },
    async () => null,
  );
}

/** The condition, for a route's own statement in adopt's batch, that row `id` of this workspace was marked landed by that batch (`by`, its random mark). Three parameters. */
export function landedGuard(id: string, workspaceId: string, by: string): { sql: string; params: Value[] } {
  return { sql: "EXISTS (SELECT 1 FROM direct_put WHERE id = ? AND workspace_id = ? AND landed_by = ?)", params: [id, workspaceId, by] };
}

/**
 * Marks rows of the caller's workspace and owner as landed, and writes the route's own rows for them,
 * in ONE batch. Each adopt has a random mark of its own (`by`), set with landed_at; `also` gets the
 * rows that may be marked, the time and the mark, and gives the route's statements, which it holds to
 * landedGuard so none takes effect for a row this batch did not mark. A row is marked only while it is
 * live (neither landed nor claimed), its late window has ADOPT_MARGIN_MS left, and its owner is still
 * open (an upload not closing, an item uploading), all in the one statement: a row a removal claimed
 * never lands, and an owner that was aborted or deleted takes nothing more. Answers exactly the rows
 * this batch marked, read back by its mark. Three calls (the read, the batch, the read back); one when
 * no row can be taken; none on a database migration 0034 has not reached. The route looks at each
 * object (inspect, landedVerdict) BEFORE it adopts it.
 */
export async function adopt(deps: Deps, workspaceId: string, owner: DirectOwner, ids: readonly string[], also: (rows: DirectRow[], at: number, by: string) => Stmt[] = () => []): Promise<DirectRow[]> {
  if (ids.length === 0) return [];
  const at = deps.now();
  const by = newClaim();
  const floor = at - LATE_LANDING_MS + ADOPT_MARGIN_MS;
  const which = JSON.stringify([...ids]);
  const cond = `workspace_id = ? AND owner_kind = ? AND owner_id = ? AND id IN (SELECT value FROM json_each(?)) AND landed_at IS NULL AND deleted_at IS NULL AND expires_at >= ? AND ${READABLE_SQL}`;
  const condParams: Value[] = [workspaceId, owner.kind, owner.id, which, floor];
  return beforeDirectToo(
    async () => {
      const rows = rowsOf(await deps.db.all<Raw>(`SELECT ${COLUMNS} FROM direct_put WHERE ${cond} ORDER BY n, created_at, id`, condParams));
      if (rows.length === 0) return [];
      await deps.db.batch([
        { sql: `UPDATE direct_put SET landed_at = ?, landed_by = ? WHERE ${cond} AND ${ownerOpenSql(owner.kind)}`, params: [at, by, ...condParams, owner.id, workspaceId] },
        ...also(rows, at, by),
      ]);
      return rowsOf(await deps.db.all<Raw>(`SELECT ${COLUMNS} FROM direct_put WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND landed_by = ? ORDER BY n, created_at, id`, [workspaceId, owner.kind, owner.id, by]));
    },
    async () => [],
  );
}

/**
 * For an abort or a delete of the owner: claims every row of the owner in the caller's workspace that
 * is neither landed nor removed (from then on none can land: a commit after this takes none of them),
 * then removes the object of up to FORGET_LIMIT claimed rows and marks each removed, and deletes the
 * owner's landed rows, whose objects belong to the route's own rows and are not touched. A removal that
 * fails leaves its row claimed, still counted, for the clean-up. Answers the keys it tried and how many
 * it removed. At most 3 + FORGET_LIMIT calls; none on a site whose files are on disk.
 */
export async function forget(deps: Deps, workspaceId: string, owner: DirectOwner): Promise<{ keys: DirectKey[]; removed: number }> {
  const objects = directObjectsOf(deps);
  if (objects === undefined) return { keys: [], removed: 0 };
  return beforeDirectToo(
    async () => {
      const own = "workspace_id = ? AND owner_kind = ? AND owner_id = ?";
      const ownParams: Value[] = [workspaceId, owner.kind, owner.id];
      await deps.db.run(`UPDATE direct_put SET deleted_at = coalesce(deleted_at, ?) WHERE ${own} AND landed_at IS NULL AND removed_at IS NULL AND ${READABLE_SQL}`, [deps.now(), ...ownParams]);
      const rows = rowsOf(
        await deps.db.all<Raw>(
          `SELECT ${COLUMNS} FROM direct_put WHERE ${own} AND ((landed_at IS NULL AND deleted_at IS NOT NULL AND removed_at IS NULL) OR landed_at IS NOT NULL) AND ${READABLE_SQL} ORDER BY landed_at IS NOT NULL, n, created_at, id LIMIT ?`,
          [...ownParams, FORGET_LIMIT],
        ),
      );
      const claimed = rows.filter((r) => r.landedAt === null);
      const landed = rows.filter((r) => r.landedAt !== null);
      const removed = await removeClaimed(objects, claimed);
      const stmts: Stmt[] = [...removed.map((r) => markRemoved(r, deps.now())), ...landed.map(deleteLanded)];
      if (stmts.length > 0) await deps.db.batch(stmts);
      return { keys: claimed.map((r) => r.key), removed: removed.length };
    },
    async () => ({ keys: [], removed: 0 }),
  );
}

/**
 * For a route's own batch that closes or removes the owner (an upload's removal, src/uploads.ts): the
 * statement that claims every row of the owner in this workspace that is neither landed nor removed, so
 * none can land from then on. It removes no object and changes nothing else: the claimed rows go on
 * counting and the clean-up removes their objects (sweepDirect), or forget does at once where the route
 * has the room. Fails on a database migration 0034 has not reached (isBeforeDirect).
 */
export function claimOwnerStatement(workspaceId: string, owner: DirectOwner, at: number): Stmt {
  return {
    sql: `UPDATE direct_put SET deleted_at = coalesce(deleted_at, ?) WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND landed_at IS NULL AND removed_at IS NULL AND ${READABLE_SQL}`,
    params: [at, workspaceId, owner.kind, owner.id],
  };
}

/** Removes the objects of claimed rows (each claimed, so none can land); answers the rows whose removal succeeded. */
async function removeClaimed(objects: DirectObjects, rows: DirectRow[]): Promise<DirectRow[]> {
  const done: DirectRow[] = [];
  for (const r of rows) {
    if (r.landedAt !== null || r.deletedAt === null) continue;
    try {
      await objects.remove(r.key);
      done.push(r);
    } catch {
      // Left claimed: still counted, removed by a later run.
    }
  }
  return done;
}

/** Marks a claimed row removed, only while it still is claimed and not removed. */
function markRemoved(r: DirectRow, at: number): Stmt {
  return { sql: "UPDATE direct_put SET removed_at = ? WHERE id = ? AND workspace_id = ? AND key = ? AND landed_at IS NULL AND deleted_at IS NOT NULL AND removed_at IS NULL", params: [at, r.id, r.workspaceId, r.key] };
}

/** Deletes a removed row (the second pass), only while it still is removed. */
function deleteRemoved(r: DirectRow): Stmt {
  return { sql: "DELETE FROM direct_put WHERE id = ? AND workspace_id = ? AND key = ? AND landed_at IS NULL AND removed_at IS NOT NULL", params: [r.id, r.workspaceId, r.key] };
}

/** Deletes a landed row: its object is named by the route's own row, and is not touched. */
function deleteLanded(r: DirectRow): Stmt {
  return { sql: "DELETE FROM direct_put WHERE id = ? AND workspace_id = ? AND key = ? AND landed_at IS NOT NULL", params: [r.id, r.workspaceId, r.key] };
}

/**
 * Claims rows that are not landed, in one statement (deleted_at, kept when already set), and answers
 * the rows whose object may now be removed: all of them when the statement took every one, else none.
 * One call.
 */
async function claimRows(deps: Deps, rows: DirectRow[]): Promise<DirectRow[]> {
  if (rows.length === 0) return [];
  const ids = JSON.stringify(rows.map((r) => r.id));
  const ws = JSON.stringify([...new Set(rows.map((r) => r.workspaceId))]);
  const at = deps.now();
  const took = await deps.db.run(
    "UPDATE direct_put SET deleted_at = coalesce(deleted_at, ?) WHERE id IN (SELECT value FROM json_each(?)) AND workspace_id IN (SELECT value FROM json_each(?)) AND landed_at IS NULL AND removed_at IS NULL",
    [at, ids, ws],
  );
  // A row changed between the read and the claim (it landed, or another run removed it): nothing is
  // removed this run, without a read to tell which; the rows this statement claimed stay claimed and
  // counted, and the next run removes them.
  if (took.changes !== rows.length) return [];
  return rows.map((r) => ({ ...r, deletedAt: r.deletedAt ?? at }));
}

// ---------------------------------------------------------------------------------------------
// The clean-up.

/** What one clean-up did, counts only. */
export type DirectSweep = {
  /** Rows looked at. */
  looked: number;
  /** First pass: rows claimed and their objects removed. */
  firstPass: number;
  /** Second pass: objects removed again and rows deleted. */
  secondPass: number;
  /** Landed rows past their window, deleted without a storage call. */
  landed: number;
  /** Removals that failed; their rows stay claimed and counted, for the next run. */
  failed: number;
  /** True when more rows were due than this run took. */
  more: boolean;
};

const NOTHING: DirectSweep = { looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0, more: false };

/**
 * The condition that a row is due, over `direct_put` in scope: readable, past its late window
 * (expires_at + LATE_LANDING_MS), and, once removed, either removed at least that long ago too (the
 * first pass removed it after its window) or removed before its window ended (recordPut, forget or a
 * removal took it early), whose second removal is due as soon as its own window is over. Two
 * parameters, both the floor (now - LATE_LANDING_MS).
 */
const DUE = `expires_at < ? AND (removed_at IS NULL OR removed_at < ? OR removed_at < expires_at + ${LATE_LANDING_MS}) AND ${READABLE_SQL}`;

/**
 * One clean-up of the rows that are due (DUE), the oldest first, at most `limit` of them; with
 * `workspaceId` that workspace's alone. A landed row is deleted (its object is the route's). A row not
 * yet removed is claimed first, then its object removed and the row marked removed (the first pass; a
 * row that landed between the read and the claim is left alone). A removed row has its object removed
 * once more, then is deleted (the second pass). A removal that fails leaves its row for the next run.
 * At most 3 + `limit` calls (the read, the claim, a removal per row, one batch); none on a site whose
 * files are on disk or with a limit below 1.
 */
export async function sweepDirect(deps: Deps, opts: { workspaceId?: string; limit: number }): Promise<DirectSweep> {
  const objects = directObjectsOf(deps);
  if (objects === undefined || opts.limit < 1) return { ...NOTHING };
  const limit = Math.floor(opts.limit);
  const floor = deps.now() - LATE_LANDING_MS;
  const scope = opts.workspaceId === undefined ? "" : "workspace_id = ? AND ";
  const raw = await beforeDirectToo(
    () => deps.db.all<Raw>(`SELECT ${COLUMNS} FROM direct_put WHERE ${scope}${DUE} ORDER BY expires_at, id LIMIT ?`, [...(opts.workspaceId === undefined ? [] : [opts.workspaceId]), floor, floor, limit + 1]),
    async () => [] as Raw[],
  );
  const rows = rowsOf(raw.slice(0, limit));
  const s: DirectSweep = { ...NOTHING, looked: Math.min(raw.length, limit), more: raw.length > limit };
  const stmts: Stmt[] = [];
  for (const r of rows.filter((x) => x.landedAt !== null)) {
    stmts.push(deleteLanded(r));
    s.landed += 1;
  }
  const first = await claimRows(deps, rows.filter((x) => x.landedAt === null && x.removedAt === null));
  for (const r of first) {
    try {
      await objects.remove(r.key);
    } catch {
      s.failed += 1;
      continue;
    }
    stmts.push(markRemoved(r, deps.now()));
    s.firstPass += 1;
  }
  for (const r of rows.filter((x) => x.landedAt === null && x.removedAt !== null)) {
    try {
      await objects.remove(r.key);
    } catch {
      s.failed += 1;
      continue;
    }
    stmts.push(deleteRemoved(r));
    s.secondPass += 1;
  }
  if (stmts.length > 0) await deps.db.batch(stmts);
  return s;
}

/** What a dry run would do, counted in one call: the rows due for each pass and the landed rows due. None on a site whose files are on disk. */
export async function dueDirect(deps: Deps): Promise<{ firstPass: number; secondPass: number; landed: number }> {
  if (directObjectsOf(deps) === undefined) return { firstPass: 0, secondPass: 0, landed: 0 };
  const floor = deps.now() - LATE_LANDING_MS;
  const row = await beforeDirectToo(
    () =>
      deps.db.first<{ first_pass: number | null; second_pass: number | null; landed: number | null }>(
        `SELECT sum(landed_at IS NULL AND removed_at IS NULL) AS first_pass, sum(removed_at IS NOT NULL) AS second_pass, sum(landed_at IS NOT NULL) AS landed FROM direct_put WHERE ${DUE}`,
        [floor, floor],
      ),
    async () => null,
  );
  return { firstPass: row?.first_pass ?? 0, secondPass: row?.second_pass ?? 0, landed: row?.landed ?? 0 };
}

/**
 * Resolves rows whose stored key is not the one their fields make (only hand-written SQL can make one):
 * for each, ONE audit row direct_put_unreadable (the row's id, its workspace and the stored key, so an
 * operator can find the object; a key the audit cannot hold is left out, the id and workspace kept) and the row
 * deleted, in one batch, with no storage call: no file is ever removed for such a row. Up to
 * UNREADABLE_PAGE rows; with `workspaceId` that workspace's alone. Answers how many it resolved. One call,
 * two when there are some; none on a database migration 0034 has not reached.
 */
export async function resolveUnreadable(deps: Deps, workspaceId?: string): Promise<number> {
  const scope = workspaceId === undefined ? "" : "workspace_id = ? AND ";
  const rows = await beforeDirectToo(
    () => deps.db.all<{ id: string; workspace_id: string; key: string }>(`SELECT id, workspace_id, key FROM direct_put WHERE ${scope}NOT coalesce(${READABLE_SQL}, 0) ORDER BY id LIMIT ?`, [...(workspaceId === undefined ? [] : [workspaceId]), UNREADABLE_PAGE]),
    async () => [],
  );
  if (rows.length === 0) return 0;
  const stmts: Stmt[] = [];
  for (const r of rows) {
    // The stored key when the audit takes it; else the row's id and workspace alone (no detail), which
    // it always takes; and should even that be refused, the row still goes, so one row never stops a run.
    for (const detail of [{ storage_key: r.key }, undefined]) {
      try {
        stmts.push(auditStatement(deps, { event: "direct_put_unreadable", workspaceId: r.workspace_id, subject: r.id, ...(detail === undefined ? {} : { detail }) }));
        break;
      } catch {
        // The next, plainer form.
      }
    }
    stmts.push({ sql: `DELETE FROM direct_put WHERE id = ? AND workspace_id = ? AND NOT coalesce(${READABLE_SQL}, 0)`, params: [r.id, r.workspace_id] });
  }
  await deps.db.batch(stmts);
  return rows.length;
}

/** The line a run says when it resolved unreadable rows, counts only, or null. */
export function unreadableLine(n: number): string | null {
  return n === 0 ? null : `upload clean-up: ${n} upload address rows whose key does not match their fields were deleted without touching storage, each recorded in the audit (with its stored key where the audit can hold it).`;
}

/** The clean-up a create runs in its own workspace (each create's sweep, src/uploads.ts and src/media.ts): CREATE_SWEEP_PUTS rows at most, and it never throws. */
export async function sweepDirectOnCreate(deps: Deps, workspaceId: string): Promise<void> {
  if (directObjectsOf(deps) === undefined) return;
  try {
    await sweepDirect(deps, { workspaceId, limit: CREATE_SWEEP_PUTS });
  } catch {
    // Fixed text only: the error could carry anything a back end put in its message.
    console.error("sweep: could not clean up unused upload addresses; will retry later");
  }
}

/**
 * The clean-up as one step of a run with a call budget (the Worker's scheduled run): `room(cost)` says
 * whether `cost` more calls fit. It takes as many rows as the room allows, at most `max`.
 * `stoppedEarly`: rows were left that were due (or nothing at all fitted).
 */
export async function sweepDirectWithin(deps: Deps, room: (cost: number) => boolean, max: number): Promise<DirectSweep & { stoppedEarly: boolean }> {
  if (directObjectsOf(deps) === undefined) return { ...NOTHING, stoppedEarly: false };
  let limit = 0;
  while (limit < max && room(3 + limit + 1)) limit += 1;
  if (limit === 0) return { ...NOTHING, stoppedEarly: true };
  const s = await sweepDirect(deps, { limit });
  return { ...s, stoppedEarly: s.more };
}

/**
 * The clean-up as the Node storage-sweep command runs it: pages of NODE_SWEEP_PAGE, at most
 * NODE_SWEEP_MAX rows in all, until nothing more is due or every row of a page failed.
 */
export async function sweepDirectAll(deps: Deps): Promise<DirectSweep> {
  const total: DirectSweep = { ...NOTHING };
  if (directObjectsOf(deps) === undefined) return total;
  while (total.looked < NODE_SWEEP_MAX) {
    const s = await sweepDirect(deps, { limit: Math.min(NODE_SWEEP_PAGE, NODE_SWEEP_MAX - total.looked) });
    total.looked += s.looked;
    total.firstPass += s.firstPass;
    total.secondPass += s.secondPass;
    total.landed += s.landed;
    total.failed += s.failed;
    total.more = s.more;
    // Nothing more due, or a page of failures only: the store is not answering, and the same rows would be read again.
    if (!s.more || s.failed === s.looked) break;
  }
  return total;
}

/** The lines a clean-up says, counts only. */
export function directSweepLines(s: DirectSweep, dry?: { firstPass: number; secondPass: number; landed: number }): string[] {
  if (dry !== undefined) return [`Unused upload addresses due for clean-up: ${dry.firstPass} for a first removal, ${dry.secondPass} for the second, ${dry.landed} used ones to forget.`];
  const lines = [`Unused upload addresses cleaned up: ${s.firstPass} removed, ${s.secondPass} removed again and forgotten, ${s.landed} used ones forgotten.`];
  if (s.failed > 0) lines.push(`Unused upload addresses whose file could not be removed, tried again next time: ${s.failed}.`);
  return lines;
}

// ---------------------------------------------------------------------------------------------
// A workspace's removal.

/**
 * Removes a workspace's rows as its removal does (src/account-removal.ts, which the billing sweep's
 * removal uses too), within `room`. First the rows whose stored key is not their fields' own are
 * resolved (resolveUnreadable: an audit row each with the stored key, the row deleted, no storage call).
 * Then, each look: every row of the workspace that is neither landed nor removed is claimed (none can
 * land from then on); a landed row is deleted (its object was the owner's, removed with it before); a
 * claimed row has its object removed, then is marked removed; a removed row whose late window and
 * removal are both past LATE_LANDING_MS has its object removed once more, then is deleted. File first,
 * then row, as the workspace's logo is removed: a row is changed only after its object's removal
 * succeeded, so a removal cut off or failed leaves every object still named by a row (still counted)
 * and the next request removes it again. A removed row still inside its window is kept, so an object
 * that lands late is still named; the removal's last batch takes effect only once no row is left.
 * Answers "done" when no row is left, "waiting" when only rows inside their window are, "more" when
 * the room ran out. A removal that fails throws, after what was done is written. On a site whose files
 * are on disk: "done", no call (the last batch deletes any row left with the workspace).
 */
export async function removeWorkspacePuts(deps: Deps, workspaceId: string, room: (cost: number) => boolean): Promise<"done" | "more" | "waiting"> {
  const objects = directObjectsOf(deps);
  if (objects === undefined) return "done";
  for (;;) {
    if (!room(2)) return "more";
    const n = await resolveUnreadable(deps, workspaceId);
    if (n === 0) break;
    console.error(`account removal: ${n} upload address rows whose key does not match their fields were deleted without touching storage, each recorded in the audit`);
  }
  for (;;) {
    if (!room(4 + REMOVAL_PAGE)) return "more";
    const floor = deps.now() - LATE_LANDING_MS;
    const ready = await beforeDirectToo(
      async () => {
        await deps.db.run(`UPDATE direct_put SET deleted_at = coalesce(deleted_at, ?) WHERE workspace_id = ? AND landed_at IS NULL AND removed_at IS NULL AND ${READABLE_SQL}`, [deps.now(), workspaceId]);
        return deps.db.all<Raw>(
          `SELECT ${COLUMNS} FROM direct_put WHERE workspace_id = ? AND ${READABLE_SQL} AND (landed_at IS NOT NULL OR (deleted_at IS NOT NULL AND removed_at IS NULL) OR (expires_at < ? AND (removed_at < ? OR removed_at < expires_at + ${LATE_LANDING_MS}))) ORDER BY expires_at, id LIMIT ?`,
          [workspaceId, floor, floor, REMOVAL_PAGE],
        );
      },
      async () => null,
    );
    if (ready === null) return "done";
    const rows = rowsOf(ready);
    if (rows.length === 0) {
      const left = await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM direct_put WHERE workspace_id = ?", [workspaceId]);
      return (left?.n ?? 0) > 0 ? "waiting" : "done";
    }
    const stmts: Stmt[] = [];
    let failed = false;
    for (const r of rows) {
      if (r.landedAt !== null) {
        stmts.push(deleteLanded(r));
        continue;
      }
      try {
        await objects.remove(r.key);
      } catch {
        failed = true;
        break;
      }
      stmts.push(r.removedAt === null ? markRemoved(r, deps.now()) : deleteRemoved(r));
    }
    if (stmts.length > 0) await deps.db.batch(stmts);
    if (failed) throw new Error("direct: a removal failed");
  }
}
