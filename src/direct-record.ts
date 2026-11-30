// The record of handed-out upload addresses (Plan 7a, card U3, migration 0034, `direct_put`): the
// statements and pure rules for writing straight to the private store, with no route. Cards U4 and
// U5 hand out the addresses; until then no row is ever written and everything here finds nothing.
//
// What holds, for every function here:
// - Every row and every statement is scoped by a workspace. A row names its workspace, its owner (a
//   tour's upload or a shared item) and its exact key; a key is only ever minted through
//   directStepKey or directPartKey (src/object-keys.ts) from a row's own fields, and a row whose
//   stored key is not the one its fields make is never handed to the store.
// - A row is written BEFORE its address may be handed out (recordPut), so every object that could
//   land under a direct key is named by a row until it has been removed. Nothing is ever deleted
//   from the store unless a row names its exact key, and a landed row's object is never deleted
//   here: it belongs to the route's own row from then on.
// - The clean-up has two passes over rows past their late window (expires_at + LATE_LANDING_MS):
//   the first removes the object and sets deleted_at, the second, once deleted_at is as old as the
//   window too, removes it once more and then deletes the row. A removal that fails leaves its row
//   as it was, for the next run.
// - Where the deps carry no DirectStore (a site whose files are on disk) nothing here makes a call.
// - On a database migration 0034 has not reached (the code started before its migrations ran)
//   every reader finds nothing and every writer refuses, as on a site where nothing was handed out.
//
// No platform API, and nothing here logs a key, an id or an error's text.
import { newId } from "./auth.ts";
import { DIRECT_CONTENT_TYPES, DIRECT_LIFETIME_SECONDS, DIRECT_MAX_BYTES } from "./direct.ts";
import { directPartKey, directStepKey, type DirectKey } from "./object-keys.ts";
import type { Deps, Stmt, Value } from "./ports.ts";

/** The most addresses one owner may hold that are neither used (landed), cleaned, nor past their time. */
export const MAX_OPEN_PUTS = 8;

/**
 * How long after an address stops working an object may still land, so the clean-up waits this long
 * before its first pass and again before its second. It must exceed the longest time one write may
 * run once started (a write begun just before expires_at that is still sending): that has NOT been
 * measured against the real storage (Plan 7a, the trial), so it is set far above any upload of
 * DIRECT_MAX_BYTES on a slow line.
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
 * comes only once the window is over, so the two can never act on one row, even between clocks that
 * differ by up to this.
 */
export const ADOPT_MARGIN_MS = 60_000;

/** The rows one create's sweep looks at in its own workspace: so a create never gets slow (at most 2 + this many calls). */
export const CREATE_SWEEP_PUTS = 2;
/** The rows one forget handles; any more are left to the clean-up. */
export const FORGET_LIMIT = 16;
/** The rows one look of a workspace's removal reads. */
const REMOVAL_PAGE = 10;
/** The rows one page of the Node storage-sweep command reads, and the most it handles in one run. */
export const NODE_SWEEP_PAGE = 50;
export const NODE_SWEEP_MAX = 1000;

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
  deletedAt: number | null;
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
  deleted_at: number | null;
};

const COLUMNS = "id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at, landed_at, deleted_at";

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
 * The usage rule. A row counts its declared bytes toward its workspace's allowance while it is
 * neither landed (adopted: from then on the route's own row counts the object) nor cleaned (deleted_at:
 * its object was removed), past its expiry too, until the clean-up's first pass. For a shared item it
 * then always counts: the item's declared bytes hold only its current parts, and an address handed
 * out is one more object beside them, as a claim that is not current is (src/usage.ts). For a tour's
 * upload it counts only once that upload is closing or gone (committed, aborted or swept): while the
 * upload is open its reservation already holds every declared byte of its steps, and from closing on
 * the reservation no longer counts, so the same bytes are counted exactly once and never zero times.
 * `uploadOpen`: an upload row of that id in the row's workspace whose closing_at is null exists.
 * DIRECT_UPLOAD_BYTES_SQL and directMediaBytesSql are this rule in SQL (test/direct-record.test.ts holds them equal).
 */
export function directCountedBytes(row: { ownerKind: "upload" | "media"; landedAt: number | null; deletedAt: number | null; bytes: number }, uploadOpen: boolean): number {
  if (row.landedAt !== null || row.deletedAt !== null) return 0;
  if (row.ownerKind === "upload" && uploadOpen) return 0;
  return row.bytes;
}

/** The content types of each kind of item (src/media.ts). A part's type is its item's. */
const KIND_TYPES = { image: ["image/png", "image/jpeg"], clip: ["image/gif", "video/mp4"] } as const;

/**
 * The bytes of a workspace's rows of tour uploads that count (directCountedBytes), as a scalar
 * subquery over the row `p` that holds the workspace id as p.ws. No parameter. src/usage.ts counts it
 * with the uploads in progress.
 */
export const DIRECT_UPLOAD_BYTES_SQL =
  "(SELECT coalesce(sum(d.bytes), 0) FROM direct_put d WHERE d.workspace_id = p.ws AND d.owner_kind = 'upload' AND d.landed_at IS NULL AND d.deleted_at IS NULL" +
  " AND NOT EXISTS (SELECT 1 FROM upload du WHERE du.id = d.owner_id AND du.workspace_id = d.workspace_id AND du.closing_at IS NULL))";

/**
 * The bytes of a workspace's rows of shared items that count (directCountedBytes), as a scalar
 * subquery over the row `p`; with a kind, those of that kind's items alone, by the part's type, so a
 * row counts in its kind's part also when its item's row is gone. No parameter.
 */
export function directMediaBytesSql(kind?: "image" | "clip"): string {
  const only = kind === undefined ? "" : ` AND d.content_type IN (${KIND_TYPES[kind].map((t) => `'${t}'`).join(", ")})`;
  return `(SELECT coalesce(sum(d.bytes), 0) FROM direct_put d WHERE d.workspace_id = p.ws AND d.owner_kind = 'media' AND d.landed_at IS NULL AND d.deleted_at IS NULL${only})`;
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

/** The key of a row's fields, minted, or null when they make no key (no such row can be written; never handed to the store). */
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

/** A row as read, or null when its stored key is not exactly the key its own fields make. */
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
    deletedAt: r.deleted_at,
  };
}

function rowsOf(raw: Raw[]): DirectRow[] {
  return raw.map(rowOf).filter((r): r is DirectRow => r !== null);
}

/** The owner's row that must exist, open, in this workspace for an address to be handed out: its condition and parameters. */
function openOwner(owner: DirectOwner, workspaceId: string): { sql: string; params: Value[] } {
  return owner.kind === "upload"
    ? { sql: "SELECT id, workspace_id FROM upload WHERE id = ? AND workspace_id = ? AND closing_at IS NULL", params: [owner.id, workspaceId] }
    : { sql: "SELECT id, workspace_id FROM media WHERE id = ? AND workspace_id = ? AND state = 'uploading'", params: [owner.id, workspaceId] };
}

/** What a route declares for one address. */
export type PutRequest = {
  /** The caller's own workspace, from its credential: never from the request. */
  workspaceId: string;
  owner: DirectOwner;
  /** The step number (1 to 999) of an upload, or the part number (0 to 998) of an item. */
  n: number;
  /** A fresh claim: 24 lower-case hex characters, new for every address. */
  claim: string;
  bytes: number;
  /** The declared SHA-256 as the client sent it: 64 hex characters, either case. */
  sha256: string;
  /** For a step image/png or image/jpeg (its key's type), for a part its item's type. */
  contentType: string;
  /** A further condition the row is written only under (the route's own, such as a cap on its item's sends), over no row in scope, with its parameters. */
  where?: { sql: string; params: Value[] };
};

/** A row written: its id, the key to sign (a DirectKey, minted from the row) and the latest moment its address may still be used. */
export type RecordedPut = { id: string; key: DirectKey; expiresAt: number };

/**
 * Writes the row of one address, BEFORE the address may be handed out, in one statement that holds
 * every condition: the owner exists in the caller's workspace and is open (an upload not closing, an
 * item uploading), the owner holds fewer than MAX_OPEN_PUTS addresses that are neither landed,
 * cleaned, nor past their time, and the route's own `where`. Answers the row's id, its key and
 * expiresAt, or null when it was refused (or on a database migration 0034 has not reached). Throws
 * Error("direct: bad put") for a declaration that makes no row, before any call. One call.
 */
export async function recordPut(deps: Deps, r: PutRequest): Promise<RecordedPut | null> {
  const { workspaceId, owner, n, claim, bytes, contentType } = r;
  const sha256 = typeof r.sha256 === "string" ? r.sha256.toLowerCase() : "";
  if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 1 || bytes > DIRECT_MAX_BYTES) throw new Error("direct: bad put");
  if (!/^[0-9a-f]{64}$/.test(sha256) || typeof contentType !== "string" || !DIRECT_CONTENT_TYPES.includes(contentType)) throw new Error("direct: bad put");
  if (owner.kind === "upload" && (n < 1 || STEP_TYPE[contentType] === undefined)) throw new Error("direct: bad put");
  const key = keyOf(workspaceId, owner, n, claim, contentType);
  if (key === null) throw new Error("direct: bad put");
  const id = newId("dp");
  const now = deps.now();
  const expiresAt = now + DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS;
  const o = openOwner(owner, workspaceId);
  const extra = r.where === undefined ? "" : ` AND (${r.where.sql})`;
  const sql = `INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at)
     SELECT ?, o.workspace_id, ?, o.id, ?, ?, ?, ?, ?, ?, ?, ? FROM (${o.sql}) o
      WHERE (SELECT count(*) FROM direct_put c WHERE c.workspace_id = ? AND c.owner_kind = ? AND c.owner_id = ? AND c.landed_at IS NULL AND c.deleted_at IS NULL AND c.expires_at > ?) < ${MAX_OPEN_PUTS}${extra}`;
  const params: Value[] = [id, owner.kind, n, claim, key, bytes, sha256, contentType, now, expiresAt, ...o.params, workspaceId, owner.kind, owner.id, now, ...(r.where?.params ?? [])];
  const made = await beforeDirectToo(
    async () => (await deps.db.run(sql, params)).changes === 1,
    async () => false,
  );
  return made ? { id, key, expiresAt } : null;
}

/**
 * The owner's rows that are neither landed nor cleaned, by number and then oldest first, with `n` that step or part's
 * alone: what a route looks at when the client says a write is done. Only rows of the caller's
 * workspace. One call; none on a database migration 0034 has not reached.
 */
export async function openPuts(deps: Deps, workspaceId: string, owner: DirectOwner, n?: number): Promise<DirectRow[]> {
  const only = n === undefined ? "" : " AND n = ?";
  return beforeDirectToo(
    async () =>
      rowsOf(
        await deps.db.all<Raw>(
          `SELECT ${COLUMNS} FROM direct_put WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND landed_at IS NULL AND deleted_at IS NULL${only} ORDER BY n, created_at, id LIMIT ?`,
          [workspaceId, owner.kind, owner.id, ...(n === undefined ? [] : [n]), FORGET_LIMIT],
        ),
      ),
    async () => [],
  );
}

/** The condition, for a route's own statement in adopt's batch, that row `id` of this workspace was marked landed at `at` by that batch. Three parameters. */
export function landedGuard(id: string, workspaceId: string, at: number): { sql: string; params: Value[] } {
  return { sql: "EXISTS (SELECT 1 FROM direct_put WHERE id = ? AND workspace_id = ? AND landed_at = ?)", params: [id, workspaceId, at] };
}

/**
 * Marks rows of the caller's workspace and owner as landed, and writes the route's own rows for them,
 * in ONE batch: `also` gets the rows that will be marked and the time they are marked at, and gives
 * the route's statements, which it should hold to landedGuard so none takes effect for a row the
 * batch did not mark. A row is taken only while it is neither landed nor cleaned and its late window
 * has ADOPT_MARGIN_MS left (so the clean-up can never act on it at the same time). Answers the rows
 * taken, each with landedAt. Two calls (the read, the batch); one when no row can be taken; none on a
 * database migration 0034 has not reached. The route looks at each object (inspect, landedVerdict)
 * BEFORE it adopts it.
 */
export async function adopt(deps: Deps, workspaceId: string, owner: DirectOwner, ids: readonly string[], also: (rows: DirectRow[], at: number) => Stmt[] = () => []): Promise<DirectRow[]> {
  if (ids.length === 0) return [];
  const at = deps.now();
  const floor = at - LATE_LANDING_MS + ADOPT_MARGIN_MS;
  const which = JSON.stringify([...ids]);
  const cond = "workspace_id = ? AND owner_kind = ? AND owner_id = ? AND id IN (SELECT value FROM json_each(?)) AND landed_at IS NULL AND deleted_at IS NULL AND expires_at >= ?";
  const condParams: Value[] = [workspaceId, owner.kind, owner.id, which, floor];
  return beforeDirectToo(
    async () => {
      const rows = rowsOf(await deps.db.all<Raw>(`SELECT ${COLUMNS} FROM direct_put WHERE ${cond} ORDER BY n, created_at, id`, condParams));
      if (rows.length === 0) return [];
      const taken = JSON.stringify(rows.map((row) => row.id));
      await deps.db.batch([
        { sql: `UPDATE direct_put SET landed_at = ? WHERE ${cond} AND id IN (SELECT value FROM json_each(?))`, params: [at, ...condParams, taken] },
        ...also(rows, at),
      ]);
      return rows.map((row) => ({ ...row, landedAt: at }));
    },
    async () => [],
  );
}

/**
 * For an abort or a delete of the owner: removes from the store the object of each of its rows of the
 * caller's workspace that is neither landed nor cleaned (up to FORGET_LIMIT; any more are left to the
 * clean-up), marks those removed as cleaned (deleted_at: their bytes stop counting; the clean-up's
 * second pass removes each once more after the late window, then the row), and deletes the owner's
 * landed rows, whose objects belong to the route's own rows. A removal that fails leaves its row as it
 * was: still counted, still named, removed by the clean-up later. Answers the keys it found and how
 * many it removed. At most 2 + FORGET_LIMIT calls; none without a DirectStore.
 */
export async function forget(deps: Deps, workspaceId: string, owner: DirectOwner): Promise<{ keys: DirectKey[]; removed: number }> {
  const direct = deps.direct;
  if (direct === undefined) return { keys: [], removed: 0 };
  return beforeDirectToo(
    async () => {
      const rows = rowsOf(
        await deps.db.all<Raw>(
          `SELECT ${COLUMNS} FROM direct_put WHERE workspace_id = ? AND owner_kind = ? AND owner_id = ? AND (landed_at IS NOT NULL OR deleted_at IS NULL) ORDER BY landed_at IS NOT NULL, n, created_at, id LIMIT ?`,
          [workspaceId, owner.kind, owner.id, FORGET_LIMIT],
        ),
      );
      const open = rows.filter((r) => r.landedAt === null);
      const landed = rows.filter((r) => r.landedAt !== null);
      const removed: DirectRow[] = [];
      for (const r of open) {
        try {
          await direct.remove(r.key);
          removed.push(r);
        } catch {
          // Left as it was: the clean-up removes it later.
        }
      }
      const stmts: Stmt[] = [
        ...removed.map((r) => markCleaned(r, deps.now())),
        ...landed.map((r) => deleteLanded(r)),
      ];
      if (stmts.length > 0) await deps.db.batch(stmts);
      return { keys: open.map((r) => r.key), removed: removed.length };
    },
    async () => ({ keys: [], removed: 0 }),
  );
}

/** Sets deleted_at on a row that was neither landed nor cleaned (the first pass), only while it still is. */
function markCleaned(r: DirectRow, at: number): Stmt {
  return { sql: "UPDATE direct_put SET deleted_at = ? WHERE id = ? AND workspace_id = ? AND key = ? AND landed_at IS NULL AND deleted_at IS NULL", params: [at, r.id, r.workspaceId, r.key] };
}

/** Deletes a cleaned row (the second pass), only while it still is cleaned. */
function deleteCleaned(r: DirectRow): Stmt {
  return { sql: "DELETE FROM direct_put WHERE id = ? AND workspace_id = ? AND key = ? AND landed_at IS NULL AND deleted_at IS NOT NULL", params: [r.id, r.workspaceId, r.key] };
}

/** Deletes a landed row: its object is named by the route's own row, and is not touched. */
function deleteLanded(r: DirectRow): Stmt {
  return { sql: "DELETE FROM direct_put WHERE id = ? AND workspace_id = ? AND key = ? AND landed_at IS NOT NULL", params: [r.id, r.workspaceId, r.key] };
}

// ---------------------------------------------------------------------------------------------
// The clean-up.

/** What one clean-up did, counts only. */
export type DirectSweep = {
  /** Rows looked at. */
  looked: number;
  /** First pass: objects removed and rows marked cleaned. */
  firstPass: number;
  /** Second pass: objects removed again and rows deleted. */
  secondPass: number;
  /** Landed rows past their window, deleted without a storage call. */
  landed: number;
  /** Removals that failed; their rows wait for the next run. */
  failed: number;
};

const NOTHING: DirectSweep = { looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0 };

/**
 * The condition that a row is due, over `direct_put` in scope: past its late window (expires_at +
 * LATE_LANDING_MS), and, once cleaned, cleaned at least that long ago too. Two parameters, both the
 * floor (now - LATE_LANDING_MS).
 */
const DUE = "expires_at < ? AND (deleted_at IS NULL OR deleted_at < ?)";

/**
 * One clean-up of the rows that are due (DUE), the oldest first, at most `limit` of them; with
 * `workspaceId` that workspace's alone. A landed row is deleted (its object is the route's); a row
 * neither landed nor cleaned has its object removed, then is marked cleaned (the first pass); a
 * cleaned row has its object removed once more, then is deleted (the second pass). A removal that
 * fails leaves its row for the next run. At most 2 + `limit` calls (the read, a removal per row, one
 * batch); none without a DirectStore, with a limit below 1, or on a database migration 0034 has not
 * reached (after its one read).
 */
export async function sweepDirect(deps: Deps, opts: { workspaceId?: string; limit: number }): Promise<DirectSweep> {
  const direct = deps.direct;
  if (direct === undefined || opts.limit < 1) return { ...NOTHING };
  const now = deps.now();
  const floor = now - LATE_LANDING_MS;
  const scope = opts.workspaceId === undefined ? "" : "workspace_id = ? AND ";
  const raw = await beforeDirectToo(
    () => deps.db.all<Raw>(`SELECT ${COLUMNS} FROM direct_put WHERE ${scope}${DUE} ORDER BY expires_at, id LIMIT ?`, [...(opts.workspaceId === undefined ? [] : [opts.workspaceId]), floor, floor, Math.floor(opts.limit)]),
    async () => [] as Raw[],
  );
  const s: DirectSweep = { ...NOTHING, looked: raw.length };
  const stmts: Stmt[] = [];
  for (const r of rowsOf(raw)) {
    if (r.landedAt !== null) {
      stmts.push(deleteLanded(r));
      s.landed += 1;
      continue;
    }
    try {
      await direct.remove(r.key);
    } catch {
      s.failed += 1;
      continue;
    }
    if (r.deletedAt === null) {
      stmts.push(markCleaned(r, deps.now()));
      s.firstPass += 1;
    } else {
      stmts.push(deleteCleaned(r));
      s.secondPass += 1;
    }
  }
  if (stmts.length > 0) await deps.db.batch(stmts);
  return s;
}

/** What a dry run would do, counted in one call: the rows due for each pass and the landed rows due. None without a DirectStore. */
export async function dueDirect(deps: Deps): Promise<{ firstPass: number; secondPass: number; landed: number }> {
  if (deps.direct === undefined) return { firstPass: 0, secondPass: 0, landed: 0 };
  const floor = deps.now() - LATE_LANDING_MS;
  const row = await beforeDirectToo(
    () =>
      deps.db.first<{ first_pass: number | null; second_pass: number | null; landed: number | null }>(
        `SELECT sum(landed_at IS NULL AND deleted_at IS NULL) AS first_pass, sum(deleted_at IS NOT NULL) AS second_pass, sum(landed_at IS NOT NULL) AS landed FROM direct_put WHERE ${DUE}`,
        [floor, floor],
      ),
    async () => null,
  );
  return { firstPass: row?.first_pass ?? 0, secondPass: row?.second_pass ?? 0, landed: row?.landed ?? 0 };
}

/** The clean-up a create runs in its own workspace (each create's sweep, src/uploads.ts and src/media.ts): CREATE_SWEEP_PUTS rows at most, and it never throws. */
export async function sweepDirectOnCreate(deps: Deps, workspaceId: string): Promise<void> {
  if (deps.direct === undefined) return;
  try {
    await sweepDirect(deps, { workspaceId, limit: CREATE_SWEEP_PUTS });
  } catch {
    // Fixed text only: the error could carry anything a back end put in its message.
    console.error("sweep: could not clean up unused upload addresses; will retry later");
  }
}

/**
 * The clean-up as one step of a run with a call budget (the Worker's scheduled run): `room(cost)` says
 * whether `cost` more calls fit. It takes as many rows as the room allows, at most `max`. A step that
 * had no room does nothing and says so (`stoppedEarly`).
 */
export async function sweepDirectWithin(deps: Deps, room: (cost: number) => boolean, max: number): Promise<DirectSweep & { stoppedEarly: boolean }> {
  if (deps.direct === undefined) return { ...NOTHING, stoppedEarly: false };
  // The read and the batch, then one call per row.
  let limit = 0;
  while (limit < max && room(2 + limit + 1)) limit += 1;
  if (limit === 0) return { ...NOTHING, stoppedEarly: true };
  const s = await sweepDirect(deps, { limit });
  return { ...s, stoppedEarly: s.looked === limit };
}

/**
 * The clean-up as the Node storage-sweep command runs it: pages of NODE_SWEEP_PAGE, at most
 * NODE_SWEEP_MAX rows in all, until a page finds fewer than it asked for or every row of it failed.
 */
export async function sweepDirectAll(deps: Deps): Promise<DirectSweep> {
  const total: DirectSweep = { ...NOTHING };
  if (deps.direct === undefined) return total;
  while (total.looked < NODE_SWEEP_MAX) {
    const s = await sweepDirect(deps, { limit: Math.min(NODE_SWEEP_PAGE, NODE_SWEEP_MAX - total.looked) });
    total.looked += s.looked;
    total.firstPass += s.firstPass;
    total.secondPass += s.secondPass;
    total.landed += s.landed;
    total.failed += s.failed;
    // A page shorter than asked: nothing more is due. A page of failures only: the store is not
    // answering, and the same rows would be read again.
    if (s.looked < NODE_SWEEP_PAGE || s.failed === s.looked) break;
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
 * removal uses too), within `room`: a landed row is deleted; a row neither landed nor cleaned has its
 * object removed, then is marked cleaned; a cleaned row whose late window and cleaning are both past
 * LATE_LANDING_MS has its object removed once more, then is deleted. File first, then row, as the
 * workspace's logo is removed: a row is changed only after its object's removal succeeded, so a
 * removal cut off or failed leaves every object still named by a row (still counted, if it counted),
 * and the next request removes it again (an object already gone is not an error). A cleaned row
 * still inside its window is kept, so an object that lands late is still named; the removal's last
 * batch takes effect only once no row is left. Answers "done" when nothing can be done now, "more"
 * when the room ran out. A removal that fails throws, after what was done is written. Without a
 * DirectStore: "done", no call.
 */
export async function removeWorkspacePuts(deps: Deps, workspaceId: string, room: (cost: number) => boolean): Promise<"done" | "more"> {
  const direct = deps.direct;
  if (direct === undefined) return "done";
  for (;;) {
    if (!room(2 + REMOVAL_PAGE)) return "more";
    const floor = deps.now() - LATE_LANDING_MS;
    const raw = await beforeDirectToo(
      () =>
        deps.db.all<Raw>(
          `SELECT ${COLUMNS} FROM direct_put WHERE workspace_id = ? AND (landed_at IS NOT NULL OR deleted_at IS NULL OR (deleted_at < ? AND expires_at < ?)) ORDER BY expires_at, id LIMIT ?`,
          [workspaceId, floor, floor, REMOVAL_PAGE],
        ),
      async () => [] as Raw[],
    );
    if (raw.length === 0) return "done";
    const stmts: Stmt[] = [];
    let failed = false;
    for (const r of rowsOf(raw)) {
      if (r.landedAt !== null) {
        stmts.push(deleteLanded(r));
        continue;
      }
      try {
        await direct.remove(r.key);
      } catch {
        failed = true;
        break;
      }
      stmts.push(r.deletedAt === null ? markCleaned(r, deps.now()) : deleteCleaned(r));
    }
    if (stmts.length > 0) await deps.db.batch(stmts);
    if (failed) throw new Error("direct: a removal failed");
    // A row whose stored key is not its own (none can be written) is never handed to the store and
    // would be read again: it ends the loop rather than spin.
    if (stmts.length === 0) return "done";
  }
}
