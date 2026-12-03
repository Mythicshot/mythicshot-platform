// Shared items: a workspace shares a single image (a PNG or a JPEG) or a short clip (a GIF
// or an MP4). This file is the authenticated API, and the one lookup the public serving
// routes use (onlineItemFiles): start an item, send its parts and an optional preview
// picture, commit it, read it, list a workspace's items and delete one. Every query is
// scoped by the workspace of the caller (a token or a session, through requireAuth exactly
// as the upload routes take it), and another workspace's item answers as one that never
// existed. A disabled account's workspace is refused by requireAuth itself, before any of
// this runs, as for the uploads.
//
// The protocol:
// - POST /api/v1/media declares the item. One statement checks the storage allowance and
//   writes the row, whose declared bytes from then on count as used (src/usage.ts), so two
//   creates at the same moment can never pass the allowance together. The answer says how
//   many parts to send and how long each is: PART_BYTES each, the last one the rest.
// - PUT .../parts/:n stores part n. Part 0 is checked against the declared type (and, for
//   a PNG, JPEG or GIF, the declared width and height) from its own bytes. Sending a part
//   again replaces it.
// - PUT .../preview stores the optional preview picture, checked like a logo.
// - POST .../commit checks that every part is stored and that they add up to the declared
//   bytes, and puts the item online. From then on none of the bytes it serves can change,
//   but by a replace.
// - POST .../replace (Plan 7d, card P7) starts the replacement of an online item's file: an
//   item row of its own in state 'uploading' that names the item (`replaces`, migration 0041),
//   made by the create's own code and sent through the routes above as any item. Its commit
//   swaps the item's files in one batch (commitReplace): the item's current claims stop being
//   current, the replacement's claim rows move onto the item, and its row goes. A replacement
//   is never online itself, so no serving route ever finds it.
// - DELETE removes the item in any state, its rows and every object it wrote, and its open
//   replaces with it.
// An item not committed within MEDIA_MAX_AGE_MS answers as one that was swept, whether or
// not a sweep has run yet, and is swept by the workspace's next create.
//
// Every object is written under a key of its own claim, and a row names it before it is
// written. That gives three things, whatever the order requests meet in:
// (a) Every object under `m/` is named by a row until it has been deleted. A request first
//     inserts a `media_object` row (item, part number or -1 for the preview, a random claim
//     token, the time), only while the item is uploading, and only then writes the object
//     at `m/<id>/part-NNN.<claim>` or `m/<id>/preview.<claim>.<png|jpg>`. A delete or the
//     sweep deletes the key of every claim row, and removes a claim row only once its object
//     cannot appear any more: it was stored (written before the item closed), or it is
//     older than CLAIM_LIFETIME_MS, longer than any request lives. The item row goes only
//     with its last claim row; a younger claim keeps it closing until a later delete, a
//     later sweep, or that request's own clean-up finishes it.
// (b) Once online, none of the bytes an item serves can change but by a replace's commit. The
//     object a part or the preview serves is its `current` claim, made current only by the
//     statement that marks that claim stored, which takes effect only while the item is
//     uploading, or by a replace's commit, which moves claims that were current on the
//     replacement and puts every claim the item had out of current in the same batch. A request
//     that lost or came late writes under its own key, so it can never overwrite what is served,
//     and deletes its own object. Only claims that are no longer current are ever deleted
//     while an item is online, and a claim that was current once never becomes current again.
//     A moved claim keeps its object where it was written: its `home` names the replacement
//     whose id the key carries (objectKey), and every read that derives a key reads it.
// (c) An item's bytes count toward the allowance until its row is removed, which happens
//     only with its last object: the usage counts every item row, closing ones too, and
//     every claim row but the current part claims, which the item's bytes already hold
//     (src/usage.ts). A delete frees the room when it answers 204; one answered
//     cleanup_pending (a store that failed, or a send still under way) counts until it is
//     finished by a later delete, the sweep, or that send's own clean-up. An open replace
//     counts its declared bytes beside the item's, so it needs room for both files, until its
//     commit, after which the item's old claims count until they are removed.
// A send that dies after its object landed leaves a claim that is not current: it counts,
// an item may hold at most MAX_LOOSE_CLAIMS of them before a further send is refused with
// 429, and every later send, commit and sweep that meets one older than CLAIM_LIFETIME_MS
// removes it, object first.
//
// Where the objects live: the private store (`deps.drafts`), never the public one. The
// public store can be a bucket with a public domain of its own (PUBLIC_IMAGE_BASE), where
// an object is reachable without the app: an unfinished item, one being deleted, one of a
// disabled account, and every online item would then be served past the checks the
// serving route makes. Items are always served through the app (it reads the parts through
// onlineItemFiles and sets its own fixed headers), so nothing needs them in the public
// store, and nothing is copied at commit. Their keys are under `m/`; everything else in
// the private store is under `u/` (src/uploads.ts writes every draft key there, and the
// upload abort and sweep, the tour delete and the replaced-picture clean-up delete only
// keys taken from step, upload and replaced rows, which are those `u/` keys) or `v/` (a
// restricted tour's live pictures, src/access.ts, deleted only by keys taken from
// snapshot_object and public_object rows, which are those `v/` keys), so no other
// clean-up can reach an item's object, and an item's delete names only its own claims.
import { itemDeleted, noticeCalls } from "./deletion-notice.ts";
import type { Hono } from "hono";
import { newId, newLinkId, requireAuth, type Auth } from "./auth.ts";
import { mediaOrigin } from "./hosts.ts";
import { MAX_PARTS, PART_BYTES, mediaLimitsProblem } from "./limits.ts";
import { apiError, json, noContent, readCapped } from "./http.ts";
import { partKey } from "./object-keys.ts";
import { isNotNullViolation, isUniqueViolation, type Config, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_MEDIA, hitLimit, workspaceKey, type Limit } from "./rate.ts";
import { checkImage, mediaInfo, type ImageType, type MediaType } from "./sniff.ts";
import { allowanceOfSqlFor, USED_SQL, allowanceParams, beforeBrandBytes, storageFull, usageOf } from "./usage.ts";
import { readOnlyRefusal } from "./billing.ts";
import { storageMailSoon } from "./storage-alert.ts";
import { FORGET_LIMIT, forget, sweepDirectOnCreate } from "./direct-record.ts";
import { beforeCreditLineToo, creditSql, isBeforeCreditLine } from "./credit.ts";
import { brandLevels, brandSql } from "./workspace-brand.ts";
import type { BrandLevel } from "./brand-db.ts";
import { linksUpSql } from "./removal-rules.ts";
import { trialEndToo, type WithEnd } from "./billing-rules.ts";
import { itemCreationAccess } from "./media-access.ts";
import { ACCESS_BODY_BYTES, creationAccess, hasAccessFields, type Access } from "./viewing.ts";
import { STAMPED_NEEDS, beforeStampedToo, isBeforeStamped, stampedField } from "./stamped.ts";
import { REPLACE_UNAVAILABLE, at0041, isBeforeReplace, withHome } from "./media-replace.ts";
import { deferOf, directObjectsOf } from "./ports.ts";
import { SUBREQUEST_BUDGET } from "./budget.ts";
import { RESTRICTED_SERVED_PARTS } from "./limits.ts";
import { matchesEtag } from "./page.ts";
import { isRestricted } from "./viewing.ts";

/** The longest request body (a part: every part but the last is exactly this long), and the most parts an item may have. */
export { MAX_PARTS, PART_BYTES, mediaLimitsProblem };
/** The limits a deployment may change in its config (see Config in src/ports.ts), with their defaults. */
export const DEFAULT_MEDIA_LIMITS = { imageMaxBytes: 10 * 1024 * 1024, imageMaxSide: 8192, clipMaxBytes: 50 * 1024 * 1024 } as const;
/** The most pixels a clip may declare on a side. A ceiling against nonsense, not a setting. */
export const CLIP_MAX_SIDE = 8192;
/** The longest duration a clip may declare: 10 minutes. A ceiling against nonsense, not a setting. */
export const CLIP_MAX_DURATION_MS = 600_000;
/** The preview picture: a PNG or a JPEG of at most 100,000 bytes and 512 pixels on a side. */
export const PREVIEW_RULE = { maxBytes: 100_000, maxSide: 512 } as const;
/** The longest title, in characters. */
export const TITLE_MAX = 120;
/** An item not committed within this long answers as swept, and is swept by the workspace's next create. */
export const MEDIA_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/**
 * How long a claim that was never marked stored may still see its object written: longer
 * than any request that writes one lives. After it, a delete takes the claim as dead.
 */
export const CLAIM_LIFETIME_MS = 5 * 60 * 1000;
/**
 * A claim is stored only while younger than CLAIM_LIFETIME_MS less this, and taken as dead
 * only once older than CLAIM_LIFETIME_MS: the gap covers clocks that differ a little.
 */
export const CLAIM_STORE_MARGIN_MS = 60_000;
/** Items one list page holds. */
export const LIST_PAGE = 50;
/** Items one create removes at most while sweeping, to bound its work: three calls each. */
const SWEEP_LIMIT = 5;
/** Online items whose loose claims one create removes at most while sweeping: three calls each. */
const PRUNE_LIMIT = 2;
/**
 * The most claims of an item that are not current (sends under way, or left by a send that
 * died) a new send may find: one more is refused with 429 until they finish or expire. So an
 * item holds at most parts + 1 + MAX_LOOSE_CLAIMS claim rows, and a delete stays bounded.
 */
export const MAX_LOOSE_CLAIMS = 4;
/** The create's JSON body: a few short fields and a title. */
const CREATE_BODY_BYTES = 4096;
/** Attempts at a fresh link id when one collides with an existing item's. */
const LINK_ATTEMPTS = 5;
/** The part number a preview's claim row carries. */
const PREVIEW = -1;
/**
 * How long a file a replace swapped out is kept after its commit before it is removed: it is served
 * by no address from the commit on (every serving route reads the current claims on each request),
 * and the grace lets a download or an export already reading it finish. Counted until removed.
 */
export const SWAP_GRACE_MS = 5 * 60 * 1000;

export const ITEM_ID = /^med_[0-9a-f]{24}$/;
const PART_NUMBER = /^(0|[1-9][0-9]{0,2})$/;

export type MediaKind = "image" | "clip";
const CONTENT_TYPES: Record<MediaKind, readonly string[]> = { image: ["image/png", "image/jpeg"], clip: ["image/gif", "video/mp4"] };
const TYPE_OF: Record<string, MediaType> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "video/mp4": "mp4" };
const TYPE_NAME: Record<MediaType, string> = { png: "PNG", jpg: "JPEG", gif: "GIF", mp4: "MP4" };
const PREVIEW_TYPE: Record<ImageType, string> = { png: "image/png", jpg: "image/jpeg" };
/** A control, format or surrogate character, or a line or paragraph separator: none may be in a title. */
const FORBIDDEN_IN_TITLE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
/** Every object is written as not to be cached; whatever serves an item sets its own headers. */
const NO_CACHE = "no-store";

type Limits = { imageMaxBytes: number; imageMaxSide: number; clipMaxBytes: number };

/** The limits this deployment uses. Throws the problem for settings mediaLimitsProblem refuses. */
export function mediaLimits(config: Config): Limits {
  const problem = mediaLimitsProblem(config);
  if (problem !== null) throw new Error(problem);
  return {
    imageMaxBytes: config.mediaImageMaxBytes ?? DEFAULT_MEDIA_LIMITS.imageMaxBytes,
    imageMaxSide: config.mediaImageMaxSide ?? DEFAULT_MEDIA_LIMITS.imageMaxSide,
    clipMaxBytes: config.mediaClipMaxBytes ?? DEFAULT_MEDIA_LIMITS.clipMaxBytes,
  };
}

/** How many parts an item of `bytes` is sent in. */
export function partsOf(bytes: number): number {
  return Math.ceil(bytes / PART_BYTES);
}

/** The length part `n` must have: PART_BYTES for every part but the last, the rest for the last. */
export function partLength(bytes: number, parts: number, n: number): number {
  return n < parts - 1 ? PART_BYTES : bytes - PART_BYTES * (parts - 1);
}

/**
 * The key of one claim's object: a part's, or (n = -1) the preview's of type `ext`. `id` is the item
 * the claim belongs to; a claim a replace moved onto it (migration 0041) keeps its object where it was
 * written, under the id of the replacement that wrote it, its `home`.
 */
export function objectKey(id: string, o: { n: number; claim: string; ext: ImageType | null; home?: string | null }): string {
  const at = o.home ?? id;
  return o.n === PREVIEW ? `m/${at}/preview.${o.claim}.${o.ext ?? "png"}` : partKey(at, o.n, o.claim);
}

/** The path of an item's public page: /i/<link id> for an image, /r/<link id> for a clip. */
export function mediaPath(item: { kind: MediaKind; link_id: string }): string {
  return `${item.kind === "image" ? "/i/" : "/r/"}${item.link_id}`;
}

/**
 * The address of an item's public page: mediaOrigin (the img address when it is set, else
 * the tours address, else SITE_HOST, from the configuration alone) followed by mediaPath.
 * When the configuration names no address the origin is "" and the link is the path, as a
 * tour's link is, for the client to put after the address it was given. Nothing of the
 * request is read, so no Host header can put another site's name into a link. Every
 * answer that carries `link` gets it from this function.
 */
export function mediaLink(config: Config, item: { kind: MediaKind; link_id: string }): string {
  return mediaOrigin({ hosts: config.hosts ?? null, ...(typeof config.siteHost === "string" ? { siteHost: config.siteHost } : {}) }) + mediaPath(item);
}

/** A random token naming one request's claim: 24 hex characters. */
function claimToken(): string {
  return newId("med").slice(4);
}

export type ItemRow = {
  id: string;
  link_id: string;
  kind: MediaKind;
  content_type: string;
  bytes: number;
  parts: number;
  width: number;
  height: number;
  duration_ms: number | null;
  title: string | null;
  state: "uploading" | "online" | "closing";
  created_at: number;
  /** Who may view it (src/media-access.ts), and how many addresses its list holds. */
  access: Access;
  viewers: number;
  /** The current preview's type, its size and its claim, or null when the item has none. */
  preview_type: ImageType | null;
  preview_bytes: number | null;
  preview_claim: string | null;
  /** The current preview claim's home (migration 0041: a claim a replace moved here), or null. */
  preview_home: string | null;
  /** Its file carries the Mythicshot stamp, as its create said (migration 0038, src/stamped.ts): 1 or 0, and 0 on a database before it. */
  stamped: number;
  /** On a replacement (migration 0041), the id of the online item whose file it replaces; null on every other item and on a database before it. */
  replaces: string | null;
  /** On an item (migration 0041), the id of the replace last swapped into it, or null. */
  last_replace: string | null;
};

/**
 * How much of the item's columns a database has: "replace" (migration 0041: the replaced item and the
 * preview's home), "stamped" (0038), or "before" neither.
 */
type ItemLevel = "replace" | "stamped" | "before";

/**
 * A read of item rows at the highest level the database has: the full columns, then on a database
 * migration 0041 has not reached without its columns, then on one 0038 has not reached without the
 * stamp flag too. One call on a database of this build; a failure for any other reason is a failure.
 */
async function atItemLevel<T>(read: (level: ItemLevel) => Promise<T>): Promise<T> {
  try {
    return await read("replace");
  } catch (err) {
    if (!isBeforeReplace(err) && !isBeforeStamped(err)) throw err;
    return beforeStampedToo(() => read("stamped"), () => read("before"));
  }
}

/** The current preview claim of the item row `m` in scope, one column of it. */
const currentPreview = (column: string) => `(SELECT o.${column} FROM media_object o WHERE o.media_id = m.id AND o.n = -1 AND o.current = 1)`;
/**
 * An item's columns. Its link id is its real one: a restricted item's is in private_link_id,
 * and its link_id then holds a name nothing ever gives out (migration 0016), which no answer
 * of this build carries. Below the level "replace" (atItemLevel), null in the place of the replaced
 * item and of the preview's home, and below "stamped" 0 in the place of the flag.
 */
const itemColumns = (level: ItemLevel) => `m.id, coalesce(m.private_link_id, m.link_id) AS link_id, m.kind, m.content_type, m.bytes, m.parts, m.width, m.height, m.duration_ms, m.title, m.state, m.created_at,
  m.access, (SELECT count(*) FROM media_viewer v WHERE v.media_id = m.id) AS viewers,
  ${currentPreview("ext")} AS preview_type, ${currentPreview("bytes")} AS preview_bytes, ${currentPreview("claim")} AS preview_claim, ${level === "before" ? "0" : "m.stamped"} AS stamped,
  ${level === "replace" ? "m.replaces" : "NULL"} AS replaces, ${level === "replace" ? currentPreview("home") : "NULL"} AS preview_home, ${level === "replace" ? "m.last_replace" : "NULL"} AS last_replace`;

/** An item of this workspace that requests may still act on: not closing, and not left unfinished past MEDIA_MAX_AGE_MS. */
export async function loadItem(deps: Deps, auth: Auth, id: string): Promise<ItemRow | null> {
  if (!ITEM_ID.test(id)) return null;
  const read = (level: ItemLevel) => deps.db.first<ItemRow>(`SELECT ${itemColumns(level)} FROM media m WHERE m.id = ? AND m.workspace_id = ?`, [id, auth.workspaceId]);
  const row = await atItemLevel(read);
  if (row === null || row.state === "closing") return null;
  if (row.state === "uploading" && row.created_at < deps.now() - MEDIA_MAX_AGE_MS) return null;
  return row;
}

/** The condition, over an item row `media` in scope, that it is uploading and not past its age. Two parameters: the workspace id, the age floor. */
const OPEN_ITEM = "media.workspace_id = ? AND media.state = 'uploading' AND media.created_at >= ?";
/** The condition, over an item row `media` in scope, that it holds fewer than MAX_LOOSE_CLAIMS claims that are not current. No parameter. */
const FEW_LOOSE = `(SELECT count(*) FROM media_object l WHERE l.media_id = media.id AND l.current = 0) < ${MAX_LOOSE_CLAIMS}`;

const noItem = () => apiError(404, "not_found", "no such item");
const alreadyOnline = () => apiError(409, "already_online", "the item is online and cannot change any more; delete it and start again to change it");
const tooMany = (limit: Limit, what: string, retryAfter: number) => {
  const res = apiError(429, "too_many_items", `this workspace ${what} ${limit.most} times in the last hour; try again later`);
  res.headers.set("retry-after", String(retryAfter));
  return res;
};

/** What every answer about one item says: the fields of the list, from its row. */
function itemOut(deps: Deps, row: ItemRow) {
  const out = {
    id: row.id,
    link_id: row.link_id,
    kind: row.kind,
    title: row.title,
    content_type: row.content_type,
    bytes: row.bytes,
    width: row.width,
    height: row.height,
    duration_ms: row.duration_ms,
    created_at: row.created_at,
    has_preview: row.preview_claim !== null,
    path: mediaPath(row),
    link: mediaLink(deps.config, row),
    access: row.access,
    viewers: row.viewers,
    stamped: row.stamped === 1,
    // Only on a replacement (migration 0041), so every other answer is the one of before.
    ...(row.replaces === null ? {} : { replaces: row.replaces }),
  };
  if (row.replaces === null) return out;
  // A replace is no item of its own: its link is never served, so none is given.
  const { path: _path, link: _link, ...replace } = out;
  return replace;
}

/** A replace's commit answer: the item's, with the replace now its last (last_replace), the same each time it is asked while it is. */
function replacedOut(deps: Deps, row: ItemRow) {
  return { ...committedOut(deps, row), last_replace: row.last_replace };
}

/** The commit's answer, the same each time it is asked. */
function committedOut(deps: Deps, row: ItemRow) {
  return { id: row.id, link_id: row.link_id, kind: row.kind, path: mediaPath(row), link: mediaLink(deps.config, row) };
}

/**
 * One claim row as the clean-ups read it, with migration 0041's two columns: `home`, the replace whose
 * id its key carries (a claim a replace moved), and `retired_at`, when a replace's commit took it out
 * of current. Both null for a claim never moved or swapped out, and on a database before 0041.
 */
type ClaimRow = { n: number; claim: string; ext: ImageType | null; stored_at: number | null; claimed_at: number; home: string | null; retired_at: number | null };

/** The select list of a claim row aliased `o`, with or without migration 0041's columns. */
const claimColumns = (has: boolean) => `o.n, o.claim, o.ext, o.stored_at, o.claimed_at, o.current, ${has ? "o.home, o.retired_at" : "NULL AS home, NULL AS retired_at"}`;

/**
 * The claim rows of an item or of a replace (`id`), `where` holding more conditions on `o`: those
 * whose row is the item's, and those a replace's commit moved off it (their home is `id`), so a send
 * still under way for a replace finds its own claim wherever the commit put it. One call (two on a
 * database before 0041, which has no moved claim). Every key a clean-up derives comes from these rows
 * through objectKey, which reads their home.
 */
function claimRowsOf(deps: Deps, id: string, where: string, params: unknown[]): Promise<(ClaimRow & { current: number })[]> {
  return at0041((has) =>
    deps.db.all<ClaimRow & { current: number }>(`SELECT ${claimColumns(has)} FROM media_object o WHERE (o.media_id = ?${has ? " OR o.home = ?" : ""}) AND ${where}`, [
      id,
      ...(has ? [id] : []),
      ...(params as never[]),
    ]),
  );
}

/** Removes claim rows by claim of an item or a replace (`id`, its own rows and those moved off it), `where` holding more conditions. One call. */
function deleteClaimRows(deps: Deps, id: string, claims: string[], where: string, params: unknown[] = []) {
  return at0041((has) =>
    deps.db.run(`DELETE FROM media_object WHERE (media_id = ?${has ? " OR home = ?" : ""}) AND ${where} AND claim IN (SELECT value FROM json_each(?))`, [
      id,
      ...(has ? [id] : []),
      ...(params as never[]),
      JSON.stringify(claims),
    ]),
  );
}

/**
 * Removes what it can of an item of this workspace that is already closing: deletes the
 * object of every claim row, then removes the claim rows whose object cannot appear any
 * more (stored, or older than CLAIM_LIFETIME_MS when this call began: the one time taken
 * before the read decides, so a claim that was young when its key was deleted keeps its
 * row), and the item row once none is left. Three calls, whatever the number of parts:
 * one store delete takes up to 1,000 keys (src/budget.ts counts it as one call, R2
 * deletes them in one operation, and the Node store deletes them one by one within that
 * call), and an item holds at most parts + 1 + MAX_LOOSE_CLAIMS rows. True when the item
 * is gone.
 */
export async function removeClosing(deps: Deps, workspaceId: string, id: string): Promise<boolean> {
  const floor = deps.now() - CLAIM_LIFETIME_MS;
  const rows = await at0041((has) =>
    deps.db.all<ClaimRow>(
      `SELECT ${claimColumns(has)} FROM media_object o JOIN media m ON m.id = o.media_id WHERE o.media_id = ? AND m.workspace_id = ? AND m.state = 'closing'`,
      [id, workspaceId],
    ),
  );
  if (rows.length > 0) await deps.drafts.delete(rows.map((o) => objectKey(id, o)));
  const done = rows.filter((o) => o.stored_at !== null || o.claimed_at < floor).map((o) => o.claim);
  await deps.db.batch([
    // Its list of who may view it goes at the first try: a closing item is served to nobody,
    // and the row it names can then go with its last object (foreign keys never cascade).
    { sql: "DELETE FROM media_viewer WHERE media_id IN (SELECT id FROM media WHERE id = ? AND workspace_id = ? AND state = 'closing')", params: [id, workspaceId] },
    {
      sql: "DELETE FROM media_object WHERE media_id IN (SELECT id FROM media WHERE id = ? AND workspace_id = ? AND state = 'closing') AND claim IN (SELECT value FROM json_each(?))",
      params: [id, workspaceId, JSON.stringify(done)],
    },
    { sql: "DELETE FROM media WHERE id = ? AND workspace_id = ? AND state = 'closing' AND NOT EXISTS (SELECT 1 FROM media_object WHERE media_id = ?)", params: [id, workspaceId, id] },
  ]);
  return done.length === rows.length;
}

/**
 * The claims of an item that are not current and can no longer become so or see their
 * object written: stored (a newer claim took their place), or older than CLAIM_LIFETIME_MS
 * (their request is gone); a claim a replace swapped out only once SWAP_GRACE_MS has passed
 * since (a download already reading it may still be under way). Of `rows`, the claim rows of
 * one item, at the time `now`.
 */
function looseClaims<T extends ClaimRow & { current: number }>(rows: T[], now: number): T[] {
  const floor = now - CLAIM_LIFETIME_MS;
  return rows.filter((r) => r.current === 0 && (r.stored_at !== null || r.claimed_at < floor) && (r.retired_at === null || r.retired_at < now - SWAP_GRACE_MS));
}

/**
 * The condition, over an item row `m` in scope, that it holds a claim looseClaims would remove now:
 * one parameter (the claim floor) and, with migration 0041's columns (`has`), a second (the grace floor).
 */
const holdsLoose = (has: boolean) =>
  `EXISTS (SELECT 1 FROM media_object o WHERE o.media_id = m.id AND o.current = 0 AND (o.stored_at IS NOT NULL OR o.claimed_at < ?)${has ? " AND (o.retired_at IS NULL OR o.retired_at < ?)" : ""})`;
const holdsLooseParams = (has: boolean, now: number) => [now - CLAIM_LIFETIME_MS, ...(has ? [now - SWAP_GRACE_MS] : [])];

/**
 * Removes the loose claims of an item of this workspace (see looseClaims), in any state but
 * closing (removeClosing takes those): their objects first, then their rows, each row only
 * while it is still loose. Three calls at most. The number removed.
 */
async function pruneClaims(deps: Deps, workspaceId: string, id: string): Promise<number> {
  const now = deps.now();
  const floor = now - CLAIM_LIFETIME_MS;
  const rows = await at0041((has) =>
    deps.db.all<ClaimRow & { current: number }>(
      `SELECT ${claimColumns(has)} FROM media_object o JOIN media m ON m.id = o.media_id
        WHERE o.media_id = ? AND m.workspace_id = ? AND m.state <> 'closing' AND o.current = 0`,
      [id, workspaceId],
    ),
  );
  const loose = looseClaims(rows, now);
  if (loose.length === 0) return 0;
  await deps.drafts.delete(loose.map((o) => objectKey(id, o)));
  await deps.db.run(
    "DELETE FROM media_object WHERE media_id = ? AND current = 0 AND (stored_at IS NOT NULL OR claimed_at < ?) AND claim IN (SELECT value FROM json_each(?))",
    [id, floor, JSON.stringify(loose.map((o) => o.claim))],
  );
  return loose.length;
}

/**
 * An ORDER BY over item rows `m` that starts at a random item id and wraps around: each clean-up pass
 * starts somewhere else, so items whose clean-up keeps failing can never stay at the head and hold up
 * the others. One parameter, the starting id.
 */
const ROTATED = "ORDER BY CASE WHEN m.id >= ? THEN 0 ELSE 1 END, m.id";
const rotationStart = () => newId("med");

/** How many candidates a clean-up looks at for each item it may finish: one that fails does not use up a turn. */
const CANDIDATES_PER_TURN = 4;

/**
 * Removes the loose claims (looseClaims) of up to `limit` online items of the workspace: those a send
 * that died left, and the files a replace swapped out once their grace is over. It looks at up to
 * CANDIDATES_PER_TURN times as many, from a random place (ROTATED), and one that fails does not count,
 * so a stuck item never holds up the rest. One call, and at most three for each item it looks at.
 */
async function pruneOnline(deps: Deps, workspaceId: string, limit: number): Promise<void> {
  const now = deps.now();
  const online = await at0041((has) =>
    deps.db.all<{ id: string }>(`SELECT m.id FROM media m WHERE m.workspace_id = ? AND m.state = 'online' AND ${holdsLoose(has)} ${ROTATED} LIMIT ?`, [
      workspaceId,
      ...holdsLooseParams(has, now),
      rotationStart(),
      limit * CANDIDATES_PER_TURN,
    ]),
  );
  let done = 0;
  for (const item of online) {
    if (done >= limit) return;
    try {
      await pruneClaims(deps, workspaceId, item.id);
      done += 1;
    } catch {
      console.error(`media: could not remove the loose files of an item ${item.id}; will retry later`);
    }
  }
}

/** The most replaces, and the most items, one scheduled pass of mediaHousekeeping takes on, each. */
export const HOUSEKEEPING_LIMIT = 4;

/**
 * The media share of the scheduled storage pass (src/scheduled.ts on the Worker and its tick,
 * storage-sweep on Node), across every workspace, so nothing waits on a workspace coming back:
 * 1. replaces left unfinished past MEDIA_MAX_AGE_MS are closed (one statement);
 * 2. up to `max` closing items are removed, files first (removeClosing): those replaces, and any item
 *    whose delete was cut off and never sent again (a send's own clean-up may have left its row); one
 *    a send still holds a young claim on is left for later;
 * 3. the loose files of up to `max` online items are removed (pruneClaims): what a replace swapped
 *    out once its grace is over, and what a send that died left.
 * Each step looks at up to CANDIDATES_PER_TURN times `max`, from a random place (ROTATED), and one
 * that fails uses no turn, so items whose clean-up keeps failing never hold up the rest. `room(cost)`
 * says whether `cost` more calls fit; every step stops at it, and what is left waits for the next pass
 * or the workspace's next request. On a database migration 0041 has not reached, step 1 finds none.
 * Answers how many closing items and online items it finished.
 */
export async function mediaHousekeeping(deps: Deps, room: (cost: number) => boolean, max = HOUSEKEEPING_LIMIT): Promise<{ closing: number; items: number }> {
  const done = { closing: 0, items: 0 };
  const now = deps.now();
  if (!room(2)) return done;
  await at0041(async (has) => {
    if (has) await deps.db.run("UPDATE media SET state = 'closing' WHERE replaces IS NOT NULL AND state = 'uploading' AND created_at < ? AND NOT EXISTS (SELECT 1 FROM account_removal a WHERE a.workspace_id = media.workspace_id)", [now - MEDIA_MAX_AGE_MS]);
  });
  // A workspace with an account removal recorded is left alone (any state), so nothing changes under an undo.
  const closing = await deps.db.all<{ id: string; workspace_id: string }>(
    `SELECT m.id, m.workspace_id FROM media m WHERE m.state = 'closing'
        AND NOT EXISTS (SELECT 1 FROM media_object o WHERE o.media_id = m.id AND o.stored_at IS NULL AND o.claimed_at >= ?)
        AND NOT EXISTS (SELECT 1 FROM account_removal a WHERE a.workspace_id = m.workspace_id)
      ${ROTATED} LIMIT ?`,
    [now - CLAIM_LIFETIME_MS, rotationStart(), max * CANDIDATES_PER_TURN],
  );
  for (const r of closing) {
    if (done.closing >= max) break;
    if (!room(3)) return done;
    try {
      if (await removeClosing(deps, r.workspace_id, r.id)) done.closing += 1;
    } catch {
      console.error(`media housekeeping: could not remove a closing item ${r.id}; will retry later`);
    }
  }
  if (!room(1)) return done;
  const online = await at0041((has) =>
    deps.db.all<{ id: string; workspace_id: string }>(`SELECT m.id, m.workspace_id FROM media m WHERE m.state = 'online' AND NOT EXISTS (SELECT 1 FROM account_removal a WHERE a.workspace_id = m.workspace_id) AND ${holdsLoose(has)} ${ROTATED} LIMIT ?`, [
      ...holdsLooseParams(has, now),
      rotationStart(),
      max * CANDIDATES_PER_TURN,
    ]),
  );
  for (const item of online) {
    if (done.items >= max) break;
    if (!room(3)) return done;
    try {
      await pruneClaims(deps, item.workspace_id, item.id);
      done.items += 1;
    } catch {
      console.error(`media housekeeping: could not remove the loose files of an item ${item.id}; will retry later`);
    }
  }
  return done;
}

/**
 * The workspace's own tidying on its media requests that do not write (the list, a read of an item):
 * the loose files of up to PRUNE_LIMIT online items, after the answer, so the files a replace swapped
 * out go at the workspace's next request once their grace is over, and a removal that failed is tried
 * again. Never delays or fails the request. One call, and three for each item it finds.
 */
function tidySoon(deps: Deps, workspaceId: string): void {
  deferOf(deps)(
    (async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      try {
        await pruneOnline(deps, workspaceId, PRUNE_LIMIT);
      } catch {
        console.error("media: could not look for loose files; a later request or the scheduled pass removes them");
      }
    })(),
  );
}

/**
 * Closes every item of the workspace still unfinished after MEDIA_MAX_AGE_MS, in one
 * statement, then removes up to SWEEP_LIMIT of its closing items, the oldest first: those
 * just closed, and any whose delete was cut off. An item that still holds a claim younger
 * than CLAIM_LIFETIME_MS is skipped by the LIMIT, so it cannot keep the others waiting.
 * Then it removes the loose claims of up to PRUNE_LIMIT online items (a send that died
 * after the item was finished leaves one). What could not be removed now is tried again
 * by a later sweep. At most 2 + 3 × SWEEP_LIMIT + 1 + 3 × PRUNE_LIMIT calls.
 */
async function sweep(deps: Deps, workspaceId: string): Promise<void> {
  const now = deps.now();
  const floor = now - CLAIM_LIFETIME_MS;
  await deps.db.run("UPDATE media SET state = 'closing' WHERE workspace_id = ? AND state = 'uploading' AND created_at < ?", [workspaceId, now - MEDIA_MAX_AGE_MS]);
  const closing = await deps.db.all<{ id: string }>(
    `SELECT m.id FROM media m WHERE m.workspace_id = ? AND m.state = 'closing'
        AND NOT EXISTS (SELECT 1 FROM media_object o WHERE o.media_id = m.id AND o.stored_at IS NULL AND o.claimed_at >= ?)
      ORDER BY m.created_at, m.id LIMIT ?`,
    [workspaceId, floor, SWEEP_LIMIT],
  );
  for (const item of closing) {
    try {
      await removeClosing(deps, workspaceId, item.id);
    } catch {
      // Fixed text only: the error could carry anything a back end put in its message.
      console.error(`sweep: could not remove a closing item ${item.id}; will retry later`);
    }
  }
  await pruneOnline(deps, workspaceId, PRUNE_LIMIT);
}

/**
 * Stores one object for an item under a new claim of its own: the claim row (one statement
 * that holds the item's conditions and refuses a claim while the item already holds
 * MAX_LOOSE_CLAIMS claims that are not current), the object, then one batch that marks
 * the claim stored and current in place of the claim that was, only while the item is
 * uploading. Then the item's loose claims (the one this replaced, and any of a request
 * that is gone) are removed, objects first. At most seventeen calls, auth included: auth
 * (2), the item (1) and the rate limit (1) before it; the claim (1); when that is refused
 * at the bound of loose claims, a look (1), their removal (3) and a second try (1), or
 * instead of the second try a look (1), the item (1) and, for a preview, the usage (1)
 * before the answer; then the object (1), the batch (1), the read (1) and the removal of
 * what it replaced (2), or, when the claim was not stored, a look at its row (1), its
 * removal (2) and the item (1). Answers 204, or what the item has become meanwhile.
 *
 * Expiry is final: a claim old enough to be taken as dead (older than CLAIM_LIFETIME_MS,
 * which pruneClaims and removeClosing remove, object first) can never be stored. The batch
 * marks a claim stored only while it is younger than CLAIM_LIFETIME_MS less
 * CLAIM_STORE_MARGIN_MS, one value taken once after the object was written, so the two
 * ages never overlap the wrong way even between clocks that differ by up to the margin.
 * A send past it ends in the clean-up, and answers 409 superseded.
 */
async function storeClaim(
  deps: Deps,
  auth: Auth,
  item: ItemRow,
  o: { n: number; ext: ImageType | null; bytes: number; data: Uint8Array; contentType: string },
  claim: (token: string, now: number) => Stmt,
  refused: () => Promise<Response>,
  /** For a claim counted against the allowance (the preview): the storage answer when it does not fit, else null. */
  full: (now: ItemRow) => Promise<Response | null> = async () => null,
): Promise<Response> {
  const token = claimToken();
  const key = objectKey(item.id, { n: o.n, claim: token, ext: o.ext });
  const insert = async () => {
    const stmt = claim(token, deps.now());
    // A claim held against the allowance (USED_SQL) is made again without the workspace's own logo on a database migration 0032 has not reached (beforeBrandBytes); any other is unchanged.
    return beforeBrandBytes(stmt.sql, async (sql) => (await deps.db.run(sql, stmt.params)).changes === 1);
  };
  const loose = () =>
    deps.db.first<{ held: number; oldest: number | null }>(
      "SELECT count(*) AS held, min(CASE WHEN stored_at IS NULL THEN claimed_at END) AS oldest FROM media_object WHERE media_id = ? AND current = 0",
      [item.id],
    );
  if (!(await insert())) {
    // Refused: the item changed, the allowance is full (a preview), or too many sends of it
    // have not finished. Loose claims are removed and the claim is tried once more.
    let held = await loose();
    if ((held?.held ?? 0) < MAX_LOOSE_CLAIMS) return refused();
    // Housekeeping: an error removing them falls through to the answer below, never a 500.
    let pruned = 0;
    try {
      pruned = await pruneClaims(deps, auth.workspaceId, item.id);
    } catch {
      console.error("media: could not remove loose files of an item; a later send, commit or sweep removes them");
    }
    if (pruned > 0 && (await insert())) {
      held = null;
    } else {
      held = await loose();
      if ((held?.held ?? 0) < MAX_LOOSE_CLAIMS) return refused();
      // Still at the bound: what the item has become comes first (finished or gone), then
      // the allowance for a preview, and only then the bound itself.
      const now = await loadItem(deps, auth, item.id);
      if (now === null) return noItem();
      if (now.state === "online") return alreadyOnline();
      const storage = await full(now);
      if (storage !== null) return storage;
      const wait = held?.oldest === null || held?.oldest === undefined ? CLAIM_LIFETIME_MS : held.oldest + CLAIM_LIFETIME_MS - deps.now();
      const res = apiError(429, "too_many_items", `${MAX_LOOSE_CLAIMS} sends of this item have not finished; wait for them, or try again later`);
      res.headers.set("retry-after", String(Math.min(CLAIM_LIFETIME_MS / 1000, Math.max(1, Math.ceil(wait / 1000)))));
      return res;
    }
  }
  // The object goes under this claim's own key: nothing it writes can replace what another
  // claim stored, whatever the order of the two.
  // "claimed": the batch was not sent, so the claim is certainly not stored. "sent": it was
  // sent, and whether it took effect is known only from a successful read of the claim row.
  let phase: "claimed" | "sent" | "stored" = "claimed";
  try {
    await deps.drafts.put(key, o.data, { contentType: o.contentType, cacheControl: NO_CACHE });
    const open = `EXISTS (SELECT 1 FROM media WHERE media.id = ? AND ${OPEN_ITEM})`;
    const floor = deps.now() - MEDIA_MAX_AGE_MS;
    // The youngest a claim may be stored at: one value for both statements.
    const fresh = deps.now() - CLAIM_LIFETIME_MS + CLAIM_STORE_MARGIN_MS;
    phase = "sent";
    await deps.db.batch([
      {
        sql: `UPDATE media_object SET current = 0 WHERE media_id = ? AND n = ? AND current = 1 AND ${open}
                AND EXISTS (SELECT 1 FROM media_object c WHERE c.media_id = ? AND c.claim = ? AND c.stored_at IS NULL AND c.claimed_at >= ?)`,
        params: [item.id, o.n, item.id, auth.workspaceId, floor, item.id, token, fresh],
      },
      {
        sql: `UPDATE media_object SET stored_at = ?, current = 1 WHERE media_id = ? AND claim = ? AND stored_at IS NULL AND claimed_at >= ? AND ${open}`,
        params: [deps.now(), item.id, token, fresh, item.id, auth.workspaceId, floor],
      },
    ]);
    // Read wherever the claim is now: a replace's commit may have moved it onto its item meanwhile
    // (claimRowsOf), stored and current there, the item's file, which must never be removed here.
    const rows = await claimRowsOf(deps, item.id, "(o.n = ? OR o.current = 0)", [o.n]);
    if (rows.some((r) => r.claim === token && r.current === 1)) {
      phase = "stored";
      // What this claim replaced is served no more and can never be served again, and a
      // claim older than its lifetime has no request left: both go. Housekeeping: a failure
      // leaves them to the next touch, and this answer stands.
      try {
        const gone = looseClaims(rows.filter((r) => r.claim !== token), deps.now());
        if (gone.length > 0) {
          await deps.drafts.delete(gone.map((r) => objectKey(item.id, r)));
          await deleteClaimRows(deps, item.id, gone.map((r) => r.claim), "current = 0");
        }
      } catch {
        console.error("media: could not remove replaced files; a later send, commit or sweep removes them");
      }
      return noContent();
    }
  } finally {
    if (phase !== "stored") await dropClaim(deps, auth, item.id, token, key, phase === "sent");
  }
  // Not stored: the item was finished, deleted or swept meanwhile, or this claim's row was
  // removed as too old. A live item is answered as such, so the client does not give it up.
  const after = await loadItem(deps, auth, item.id);
  if (after === null) return noItem();
  if (after.state === "online") return alreadyOnline();
  return apiError(409, "superseded", "this send did not take its place (it took too long, or a newer send replaced it); check the item and send again what is missing");
}

/**
 * Removes the object and row of a claim this request made and did not see stored. When the
 * batch that stores it was sent, the claim row is read first, and the object is deleted
 * only when that read succeeds and shows the row gone or not stored: a batch that took
 * effect although its answer was lost leaves a stored claim, which may be current and
 * served, and is left alone; a read that fails deletes nothing, and the row still names
 * the object for the delete or the sweep. Nothing is thrown from here.
 */
async function dropClaim(deps: Deps, auth: Auth, itemId: string, token: string, key: string, sent: boolean): Promise<void> {
  try {
    if (sent) {
      // Wherever the claim is now: on the item or replace it was made for, or moved onto an item by
      // a replace's commit (its home is this id). Stored there, it may be served: left alone.
      const rows = await claimRowsOf(deps, itemId, "o.claim = ?", [token]);
      if (rows.some((r) => r.stored_at !== null)) return;
    }
    await deps.drafts.delete([key]);
    await deleteClaimRows(deps, itemId, [token], "stored_at IS NULL");
    await deps.db.batch([
      { sql: "DELETE FROM media WHERE id = ? AND workspace_id = ? AND state = 'closing' AND NOT EXISTS (SELECT 1 FROM media_object WHERE media_id = ?)", params: [itemId, auth.workspaceId, itemId] },
    ]);
  } catch {
    console.error("media: could not remove an object that was not stored; the item's delete or sweep removes it");
  }
}

/**
 * The check of part 0 of an item, from the file's own first bytes, never its name or a
 * Content-Type: it must start like a file of the declared type, and a PNG, JPEG or GIF must
 * have the declared width and height. The refusal, or null when it passes. The same check
 * for a part sent through the server and one written straight to the store (src/media-direct.ts).
 */
export function partZeroProblem(item: Pick<ItemRow, "content_type" | "width" | "height">, data: Uint8Array): Response | null {
  const want = TYPE_OF[item.content_type];
  const info = mediaInfo(data);
  if (info === null) return apiError(400, "bad_media", "part 0 does not start like a PNG, JPEG, GIF or MP4 file");
  if (info.type !== want) return apiError(400, "bad_media", `part 0 is not a ${TYPE_NAME[want]} file, which the item was declared as`);
  if (info.width !== null && (info.width !== item.width || info.height !== item.height)) {
    return apiError(400, "bad_media", "the picture's width and height differ from the declared ones");
  }
  return null;
}

/**
 * After a part was stored under `claim` (src/media-direct.ts, as storeClaim does for a part sent
 * through the server): the claims of the item that are loose now (the one it replaced, and any
 * of a request that is gone) are removed, objects first. Housekeeping: never throws, and a
 * failure leaves them to the next send, the commit or the sweep. Three calls at most. Answers how
 * many it removed (0 when it could not).
 */
export async function removeLooseAfterStore(deps: Deps, itemId: string, n: number, claim: string): Promise<number> {
  try {
    const rows = await claimRowsOf(deps, itemId, "(o.n = ? OR o.current = 0)", [n]);
    const gone = looseClaims(rows.filter((r) => r.claim !== claim), deps.now());
    if (gone.length > 0) {
      await deps.drafts.delete(gone.map((r) => objectKey(itemId, r)));
      await deleteClaimRows(deps, itemId, gone.map((r) => r.claim), "current = 0");
    }
    return gone.length;
  } catch {
    console.error("media: could not remove replaced files; a later send, commit or sweep removes them");
    return 0;
  }
}

/** `stamped`: the optional field saying the file carries the Mythicshot stamp (src/stamped.ts), and whether the body stated it. */
type Declared = { kind: MediaKind; contentType: string; bytes: number; width: number; height: number; durationMs: number | null; title: string | null; stamped: { stated: boolean; value: boolean } };

const isWhole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** The create's body checked, or the answer that refuses it. Every detail is fixed text or a number of the site's own, never the request's content. */
function parseCreate(raw: unknown, config: Config): Declared | Response {
  const bad = (detail: string) => apiError(400, "bad_request", detail);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return bad("the body must be a JSON object");
  const b = raw as Record<string, unknown>;
  const kind = b.kind;
  if (kind !== "image" && kind !== "clip") return bad('kind must be "image" or "clip"');
  const contentType = b.content_type;
  const allowed = CONTENT_TYPES[kind];
  if (typeof contentType !== "string" || !allowed.includes(contentType)) return bad(`content_type must be ${allowed.map((t) => `"${t}"`).join(" or ")} for kind "${kind}"`);
  const limits = mediaLimits(config);
  const maxBytes = kind === "image" ? limits.imageMaxBytes : limits.clipMaxBytes;
  const maxSide = kind === "image" ? limits.imageMaxSide : CLIP_MAX_SIDE;
  const tooLarge = (what: string) => json(413, { error: "media_too_large", detail: `${what}: ${kind === "image" ? "an image" : "a clip"} may have at most ${maxBytes} bytes and ${maxSide} pixels on a side`, max_bytes: maxBytes, max_side: maxSide });
  if (!isWhole(b.bytes) || b.bytes < 1) return bad("bytes must be a whole number of bytes from 1");
  if (!isWhole(b.width) || b.width < 1 || !isWhole(b.height) || b.height < 1) return bad("width and height must be whole numbers of pixels from 1");
  if (b.bytes > maxBytes) return tooLarge("the file is too long");
  if (b.width > maxSide || b.height > maxSide) return tooLarge("the picture is too large");
  let durationMs: number | null = null;
  if (kind === "clip") {
    const d = b.duration_ms;
    if (!isWhole(d) || d < 1 || d > CLIP_MAX_DURATION_MS) return bad(`duration_ms must be a whole number of milliseconds from 1 to ${CLIP_MAX_DURATION_MS} for a clip`);
    durationMs = d;
  } else if (Object.hasOwn(b, "duration_ms")) {
    return bad("duration_ms is for a clip only; leave it out for an image");
  }
  let title: string | null = null;
  if (Object.hasOwn(b, "title") && b.title !== null) {
    if (typeof b.title !== "string") return bad("title must be text");
    const t = b.title.trim();
    if (FORBIDDEN_IN_TITLE.test(t)) return bad("title contains a control or format character");
    if ([...t].length > TITLE_MAX) return bad(`title must be at most ${TITLE_MAX} characters`);
    title = t === "" ? null : t;
  }
  const stamped = stampedField(b);
  if (stamped === null) return bad(STAMPED_NEEDS);
  return { kind, contentType, bytes: b.bytes, width: b.width, height: b.height, durationMs, title, stamped };
}

/**
 * The headers a preview picture is answered with: its sniffed type and nothing a browser could run.
 * A browser may keep it but must ask again before each use (a 304 by its ETag, which names the
 * preview's own object): the address stays the same when a replace gives the item a new preview, or
 * none, so a copy kept for a while would show the old one.
 */
function previewHeaders(type: ImageType, etag: string): Record<string, string> {
  return {
    "content-type": PREVIEW_TYPE[type],
    "content-disposition": `inline; filename="preview.${type}"`,
    "cache-control": "private, no-cache",
    etag,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "referrer-policy": "no-referrer",
  };
}

/** An ETag naming one object key: its claim makes it differ for every object an item has had. Nothing of the key can be read back from it. */
async function keyTag(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`preview:${key}`)));
  let hex = "";
  for (const b of digest.subarray(0, 16)) hex += b.toString(16).padStart(2, "0");
  return `"${hex}"`;
}

/** A list cursor: the last item's time and id, in base64url, opaque to the client. */
function encodeCursor(createdAt: number, id: string): string {
  return btoa(`${createdAt}.${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The time and id of a cursor encodeCursor made, or null for anything else. */
function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(cursor)) return null;
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = /^(0|[1-9][0-9]{0,15})\.(med_[0-9a-f]{24})$/.exec(text);
  if (m === null || !Number.isSafeInteger(Number(m[1]))) return null;
  return { createdAt: Number(m[1]), id: m[2] };
}

/** What the public serving routes need of an online item: its fields, and the private store's keys of its parts (in order) and preview. */
export type OnlineItemFiles = {
  id: string;
  /** Its workspace, for the viewer gate's opaque key (src/media-access.ts); never answered. */
  workspaceId: string;
  kind: MediaKind;
  contentType: string;
  bytes: number;
  width: number;
  height: number;
  durationMs: number | null;
  title: string | null;
  /** When the item went online (its commit), for the page's "shared" date. */
  sharedAt: number;
  /** Who may view it: anything but `public` is served only past the viewer check (src/media-page.ts). */
  access: Access;
  /** The keys in `deps.drafts` of parts 0 to parts - 1, in order: read and send them one after another. */
  parts: string[];
  /** The preview's key in `deps.drafts` and its type as read from its bytes, or null. */
  preview: { key: string; type: ImageType } | null;
  /** What its page shows of the credit, creditSql's value (src/credit.ts) of its own workspace, read in the same call; creditOf reads it. Never answered. */
  credit: number;
  /** Its workspace's brand, brandSql's value (src/workspace-brand.ts), read in the same call; brandOf reads it. Never answered. */
  brand: unknown;
  /** Its file carries the Mythicshot stamp (migration 0038, src/stamped.ts), so its page draws no second one (creditFor, src/credit.ts). */
  stamped: boolean;
};

/**
 * The files of the online item with this link id, for the public serving routes: null for
 * a link id no item has, an item that is not online (unfinished, or being deleted), and an
 * item of a workspace with a disabled account (the same condition the token lookup holds,
 * src/auth.ts). Exactly two database calls and no store call for every input, a malformed
 * link id and one no item has included (each is looked up as "", which finds nothing), so
 * the work done does not tell which ids exist. The keys are the item's current claims, read
 * in one statement with the file's fields; they change only by a replace's commit, and an
 * answer that would mix the two files is null.
 * (Three, on a database migration 0031 has not reached: the first again without the credit
 * line's switch, beforeCreditLineToo in src/credit.ts, for every input alike; and on one migration
 * 0038 has not reached, the first again without the item's stamp flag, beforeStampedToo; on one
 * 0041 has not reached, each of the two again without its columns, atItemLevel and withHome.)
 * A part or preview a replace moved onto the item is read with its home, so its key is the one
 * its object was written under.
 */
export async function onlineItemFiles(deps: Deps, linkId: string): Promise<OnlineItemFiles | null> {
  const wellFormed = /^[a-z2-7]{20}$/.test(linkId);
  const asked = wellFormed ? linkId : "";
  // A public item by its link id; a restricted one by its real link id alone, which is in
  // private_link_id (its link_id is a name nobody was given, and finds nothing here).
  // On a database migration 0031 has not reached, the same call without the switch (src/credit.ts).
  // On one 0032 has not reached, without the brand (src/workspace-brand.ts), which comes after the credit.
  // On one 0033 has not reached, without the own stamp (brandLevels, src/brand-db.ts).
  // On one 0038 has not reached, without the item's stamp flag (src/stamped.ts), around all of these.
  const lookup = (level: ItemLevel, column: boolean, brand: boolean | BrandLevel = column) => deps.db.first<ItemRow & { online_at: number | null; workspace_id: string; credit: number | null; brand: unknown }>(
    `SELECT ${itemColumns(level)}, m.online_at, m.workspace_id, ${creditSql(deps.config, "m.workspace_id", column, { now: deps.now(), withEnd })} AS credit, ${brandSql(deps.config, "m.workspace_id", brand, { now: deps.now(), withEnd })} AS brand FROM media m
      WHERE ((m.link_id = ? AND m.access = 'public') OR (m.private_link_id = ? AND m.access <> 'public')) AND m.state = 'online'
        AND NOT EXISTS (SELECT 1 FROM user u WHERE u.status = 'disabled'
                          AND (u.workspace_id = m.workspace_id OR u.id IN (SELECT ms.user_id FROM membership ms WHERE ms.workspace_id = m.workspace_id)))${linksUpSql(deps.config, "m.workspace_id", deps.now(), withEnd)}`,
    [asked, asked],
  );
  const levels = (level: ItemLevel) => beforeCreditLineToo(() => brandLevels((brand) => lookup(level, true, brand)), () => lookup(level, false));
  // A database migration 0044 has not reached has no trial end of its own: all of it again without it (trialEndToo).
  // With migration 0050 the credit and the brand read a plan the admin gave as well (GrantAt).
  let withEnd: WithEnd = true;
  const item = await trialEndToo((w) => {
    withEnd = w;
    return atItemLevel(levels);
  });
  // The second call is made for every input, with "" when there is no item, which finds nothing. It
  // reads the item's file fields, its current parts and its preview in ONE statement, so what it
  // answers is one file: a replace's commit between the two calls changes the fields (and the record
  // of the replace last swapped in), and the answer is then null for this one request, never the old
  // file's type or size with the new file's parts. A part or the preview a replace moved here keeps
  // its object under the replace's id (its home, migration 0041).
  type Files = Pick<ItemRow, "content_type" | "bytes" | "parts" | "width" | "height" | "duration_ms" | "last_replace" | "preview_type" | "preview_claim" | "preview_home"> & { objects: string };
  const files = await at0041((has) =>
    deps.db.first<Files>(
      `SELECT m.content_type, m.bytes, m.parts, m.width, m.height, m.duration_ms, ${has ? "m.last_replace" : "NULL"} AS last_replace,
              ${currentPreview("ext")} AS preview_type, ${currentPreview("claim")} AS preview_claim, ${has ? currentPreview("home") : "NULL"} AS preview_home,
              json((SELECT json_group_array(json_array(o.n, o.claim, o.bytes, ${has ? "o.home" : "NULL"})) FROM media_object o WHERE o.media_id = m.id AND o.current = 1 AND o.n >= 0)) AS objects
         FROM media m WHERE m.id = ?`,
      [item?.id ?? ""],
    ),
  );
  if (item === null || files === null) return null;
  const same = (["content_type", "bytes", "parts", "width", "height", "duration_ms", "last_replace"] as const).every((k) => files[k] === item[k]);
  if (!same) return null;
  const parts = (JSON.parse(files.objects) as [number, string, number, string | null][]).map(([n, claim, bytes, home]) => ({ n, claim, bytes, home })).sort((a, b) => a.n - b.n);
  if (parts.length !== item.parts || parts.some((p, i) => p.n !== i) || parts.reduce((sum, p) => sum + p.bytes, 0) !== item.bytes) return null;
  return {
    id: item.id,
    workspaceId: item.workspace_id,
    kind: item.kind,
    contentType: item.content_type,
    bytes: item.bytes,
    width: item.width,
    height: item.height,
    durationMs: item.duration_ms,
    title: item.title,
    sharedAt: item.online_at ?? item.created_at,
    access: item.access,
    parts: parts.map((p) => objectKey(item.id, { n: p.n, claim: p.claim, ext: null, home: p.home })),
    preview: files.preview_claim === null || files.preview_type === null ? null : { key: objectKey(item.id, { n: PREVIEW, claim: files.preview_claim, ext: files.preview_type, home: files.preview_home }), type: files.preview_type },
    credit: typeof item.credit === "number" ? item.credit : 0,
    brand: item.brand ?? null,
    stamped: item.stamped === 1,
  };
}

/**
 * The commit of a replacement `r` (its parts all stored and adding up, checked by the caller): the
 * files of the item it names are swapped for its own in ONE batch, which takes effect only while the
 * replacement is still open, complete and within its age, and the item is still online in the same
 * workspace, of the same kind, and (when restricted) able to serve a file of that many parts:
 * 1. the item's current claims (its file and preview) stop being current: from that moment no
 *    address serves them, since every serving route reads the current claims on each request;
 * 2. the item's file fields (type, bytes, parts, width, height, duration) and stamp flag become the
 *    replacement's; its id, link ids, title, who may view it, its viewers and its dates stay;
 * 3. every claim row of the replacement moves onto the item, keeping its object where it was written
 *    (`home`, migration 0041), so its current parts and preview are now the item's;
 * 4. the replacement's rows go (it never had viewers; the statement is there for a row someone
 *    gave some), each only once its claims were moved.
 * Then, as housekeeping after the answer is decided: the item's claims that are no longer current are
 * removed, objects first (pruneClaims, as after any replaced send; the sweep finishes what fails), and
 * the replacement's unused upload addresses are claimed and their files removed (forget).
 *
 * The storage allowance: until the batch the item and its replacement are both counted (the
 * replacement's declared bytes); after it, the item's new bytes and its old claims, until those are
 * removed. Nothing is ever counted twice and nothing is left counted once its file is gone.
 *
 * When the batch did not take effect: an item deleted, closed or no longer online answers as no item,
 * and its replacement is closed and removed with it (a deleted item stays deleted); a restricted item
 * that cannot serve that many parts answers too_large_to_restrict and the replacement stays open; a
 * part sent again at that moment answers incomplete, as an item's commit does; with if_last_replace
 * (pre), an item at another version answers 409 changed and the replacement stays open for its sender
 * to give up. Swapped: at most 30 calls with the caller's 4 (the batch, the look, the replace's own loose
 * claims 3, its addresses 3 + FORGET_LIMIT, the item's read), and the low storage mail after the answer.
 * Not swapped: the look, the replacement's read and the item's (replaceTarget, which also gives its
 * version), then at most the removal of a replacement whose item is gone.
 */
async function commitReplace(deps: Deps, auth: Auth, r: ItemRow, itemId: string, pre: CommitPrecondition): Promise<Response> {
  const ws = auth.workspaceId;
  // With if_last_replace (an editor's save), the item must still be at the version the editor opened; or at
  // this replace itself, which the batch's own second statement makes it, so its later statements still hold.
  const stillAt = pre.given ? " AND (it.last_replace IS ? OR it.last_replace = rp.id)" : "";
  const ready = `EXISTS (SELECT 1 FROM media rp WHERE rp.id = ? AND rp.workspace_id = ? AND rp.state = 'uploading' AND rp.created_at >= ? AND rp.replaces = ?
      AND (SELECT count(*) FROM media_object o WHERE o.media_id = rp.id AND o.current = 1 AND o.n BETWEEN 0 AND rp.parts - 1) = rp.parts
      AND (SELECT coalesce(sum(o.bytes), 0) FROM media_object o WHERE o.media_id = rp.id AND o.current = 1 AND o.n >= 0) = rp.bytes
      AND EXISTS (SELECT 1 FROM media it WHERE it.id = rp.replaces AND it.workspace_id = rp.workspace_id AND it.state = 'online' AND it.kind = rp.kind
                    AND (it.access = 'public' OR rp.parts <= ${RESTRICTED_SERVED_PARTS})${stillAt}))`;
  const readyParams: (string | number | null)[] = [r.id, ws, deps.now() - MEDIA_MAX_AGE_MS, itemId, ...(pre.given ? [pre.lastReplace] : [])];
  // True only once this batch (or an earlier one) moved the replacement's current claims onto the item.
  const moved = "EXISTS (SELECT 1 FROM media_object mv WHERE mv.media_id = ? AND mv.home = ? AND mv.current = 1)";
  await deps.db.batch([
    // Out of current, and marked when, so the files are kept SWAP_GRACE_MS before they are removed.
    { sql: `UPDATE media_object SET current = 0, retired_at = ? WHERE media_id = ? AND current = 1 AND ${ready}`, params: [deps.now(), itemId, ...readyParams] },
    {
      sql: `UPDATE media SET (content_type, bytes, parts, width, height, duration_ms, stamped, last_replace) = (SELECT rp.content_type, rp.bytes, rp.parts, rp.width, rp.height, rp.duration_ms, rp.stamped, rp.id FROM media rp WHERE rp.id = ?)
             WHERE id = ? AND workspace_id = ? AND ${ready}`,
      params: [r.id, itemId, ws, ...readyParams],
    },
    { sql: `UPDATE media_object SET media_id = ?, home = ? WHERE media_id = ? AND ${ready}`, params: [itemId, r.id, r.id, ...readyParams] },
    { sql: `DELETE FROM media_viewer WHERE media_id = ? AND ${moved}`, params: [r.id, itemId, r.id] },
    { sql: `DELETE FROM media WHERE id = ? AND workspace_id = ? AND ${moved} AND NOT EXISTS (SELECT 1 FROM media_object WHERE media_id = ?)`, params: [r.id, ws, itemId, r.id, r.id] },
  ]);
  // Swapped by this batch, or by a commit of the same replace at the same moment: its claims are on the
  // item (current, or already swapped out again by a later replace, kept for their grace), or the item
  // records it as its last. So a commit overtaken by another replace's still answers what it did.
  const swapped =
    (await deps.db.first<{ n: number }>("SELECT EXISTS (SELECT 1 FROM media_object mv WHERE mv.media_id = ? AND mv.home = ?) OR EXISTS (SELECT 1 FROM media WHERE id = ? AND last_replace = ?) AS n", [itemId, r.id, itemId, r.id]))?.n === 1;
  if (swapped) {
    // The old file and preview are served by no address any more. They are kept SWAP_GRACE_MS, so a
    // download already reading them can finish, and then removed by the workspace's next media
    // request (tidySoon, the create's sweep) or the scheduled pass (mediaHousekeeping); what the
    // replace's own sends left behind goes now.
    try {
      await pruneClaims(deps, ws, itemId);
    } catch {
      console.error("media: could not remove the replaced files of an item; a later request or the scheduled pass removes them");
    }
    // The replacement's upload addresses: none can be taken any more; those not taken are claimed and their files removed.
    try {
      await forget(deps, ws, { kind: "media", id: r.id });
    } catch {
      console.error("media: could not clean up the upload addresses of a replace; the clean-up removes them");
    }
    storageMailSoon(deps, ws);
    const item = await loadItem(deps, auth, itemId);
    if (item === null || item.state !== "online") return noItem();
    return json(200, replacedOut(deps, item));
  }
  // Not swapped: why, from what the two have become.
  if ((await loadItem(deps, auth, r.id)) === null) return noItem();
  const target = await replaceTarget(deps, auth, itemId);
  if (target === null || target.kind !== r.kind) {
    // The item is gone (or going): the replacement can never be committed, and goes now with its files.
    try {
      await deps.db.run("UPDATE media SET state = 'closing' WHERE id = ? AND workspace_id = ? AND state = 'uploading'", [r.id, ws]);
      await forget(deps, ws, { kind: "media", id: r.id });
      await removeClosing(deps, ws, r.id);
    } catch {
      console.error("media: could not remove the replace of a deleted item; the sweep removes it");
    }
    return noItem();
  }
  if (pre.given && target.last_replace !== pre.lastReplace) return changedSince();
  if (isRestricted(target.access) && r.parts > RESTRICTED_SERVED_PARTS) return tooLargeRestricted();
  return apiError(409, "incomplete", "a part was being sent again while finishing; finish it once more");
}

/**
 * A commit's optional precondition (an editor's save): the item's last_replace as the editor read it
 * when it opened the item, null for an item never replaced. Given, a replace's commit swaps only while
 * the item is still at that version; otherwise 409 changed, nothing swapped, the replace left open for
 * its sender to give up. Left out, a commit is as it always was.
 */
type CommitPrecondition = { given: false } | { given: true; lastReplace: string | null };

const changedSince = () => apiError(409, "changed", "the item's file was replaced since this version was read (if_last_replace); nothing was swapped. Read the item again, and give this replace up");

/** How much of a commit's body is read for if_last_replace: far more than it needs. */
const COMMIT_BODY_READ = 65_536;

/** The name of the commit's one field, as its bytes, to find in a body that cannot be read as JSON. */
const PRECONDITION_NAME = new TextEncoder().encode("if_last_replace");

/** Whether `bytes` holds `name` (byte for byte). */
function holds(bytes: Uint8Array, name: Uint8Array): boolean {
  outer: for (let i = 0; i + name.length <= bytes.length; i++) {
    for (let k = 0; k < name.length; k++) if (bytes[i + k] !== name[k]) continue outer;
    return true;
  }
  return false;
}

/**
 * The body of a commit, up to COMMIT_BODY_READ bytes. A longer body is read no further than that plus
 * the few bytes that finish a name begun inside it, then the rest is cancelled unread, as every route
 * caps what it reads: of an over-long body only whether those bytes name if_last_replace is kept.
 */
export async function readCommitBytes(req: Request): Promise<{ raw: Uint8Array } | { over: true; names: boolean }> {
  if (req.body === null) return { raw: new Uint8Array(0) };
  const most = COMMIT_BODY_READ + PRECONDITION_NAME.length - 1;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > COMMIT_BODY_READ) break;
  }
  const kept = new Uint8Array(Math.min(total, most));
  let at = 0;
  for (const c of chunks) {
    if (at >= kept.length) break;
    const part = c.subarray(0, kept.length - at);
    kept.set(part, at);
    at += part.byteLength;
  }
  if (total <= COMMIT_BODY_READ) return { raw: kept };
  // Over the cap: more of a name begun inside the cap may still be on its way; read only what finishes it.
  let have = total;
  let extra = kept;
  if (have < most) {
    const tail: Uint8Array[] = [kept];
    while (have < most) {
      const { done, value } = await reader.read();
      if (done) break;
      tail.push(value.subarray(0, most - have));
      have += Math.min(value.byteLength, most - have);
    }
    extra = new Uint8Array(have);
    let k = 0;
    for (const c of tail) {
      extra.set(c, k);
      k += c.byteLength;
    }
  }
  await reader.cancel().catch(() => {});
  return { over: true, names: holds(extra, PRECONDITION_NAME) };
}

const UNREADABLE_PRECONDITION = "the body names if_last_replace but is no JSON object of at most 65536 bytes (of a longer body, only a name starting within its first 65536 bytes is seen), so it cannot be honoured; send {\"if_last_replace\": <the item's last_replace or null>}";

/**
 * The body of a commit, read only for its optional if_last_replace. Before it the commit read no body
 * at all, so a body that does not name that field is ignored as it always was: an empty body, one that
 * is no JSON object, any other field, a nested key of that name in a JSON object. Of a longer body only
 * the first COMMIT_BODY_READ bytes are looked at, and the few that finish a name starting in them: the
 * name written as is starting there is refused; otherwise (escaped, or later) the body is ignored, and
 * what lies past the cap is never read. A body that names it is honoured or refused, never dropped: if_last_replace must be a replace's
 * id or null, in a JSON object of at most COMMIT_BODY_READ bytes, else 400 before anything changes.
 * "Names" is the field's name in the body as sent (in a body read as JSON, after its escapes).
 */
async function readCommitBody(req: Request): Promise<CommitPrecondition | Response> {
  const read = await readCommitBytes(req);
  if ("over" in read) return read.names ? apiError(400, "bad_request", UNREADABLE_PRECONDITION) : { given: false };
  const raw = read.raw;
  if (raw.byteLength === 0) return { given: false };
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    // Not JSON: refused when it names the field anyway, escaped or not.
    const text = new TextDecoder("utf-8").decode(raw).replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    return holds(raw, PRECONDITION_NAME) || text.includes("if_last_replace") ? apiError(400, "bad_request", UNREADABLE_PRECONDITION) : { given: false };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    // A JSON value that is no object but names the field (a string or a list holding it) is refused too.
    return JSON.stringify(body).includes("if_last_replace") ? apiError(400, "bad_request", UNREADABLE_PRECONDITION) : { given: false };
  }
  if (!Object.hasOwn(body, "if_last_replace")) return { given: false };
  const v = (body as { if_last_replace: unknown }).if_last_replace;
  if (v !== null && (typeof v !== "string" || !ITEM_ID.test(v))) return apiError(400, "bad_request", "if_last_replace must be the item's last_replace as read (a replace's id) or null");
  return { given: true, lastReplace: v };
}

/**
 * The commit of an id that is no item of the workspace any more: when it is the replace last swapped
 * into one of the workspace's online items (migration 0041, last_replace), that item's answer, so a
 * commit sent again after a lost answer gets it again; else no item, as for any id. One call, none
 * for a malformed id, and the item's read when found.
 */
async function swappedAnswer(deps: Deps, auth: Auth, id: string): Promise<Response> {
  if (!ITEM_ID.test(id)) return noItem();
  const into = await at0041((has) => (has ? deps.db.first<{ id: string }>("SELECT id FROM media WHERE workspace_id = ? AND last_replace = ? AND state = 'online'", [auth.workspaceId, id]) : Promise.resolve(null)));
  if (into === null) return noItem();
  const item = await loadItem(deps, auth, into.id);
  return item === null || item.state !== "online" ? noItem() : json(200, replacedOut(deps, item));
}

/** The online item of the caller's workspace a replace names: its kind and who may view it. */
type ReplaceTarget = { id: string; kind: MediaKind; access: Access; last_replace: string | null };

/** The fields a replace never takes: the item keeps its title and who may view it. */
const KEPT_FIELDS = ["title", "access", "viewers"] as const;

/**
 * The most replaces of one item open at once (uploading and within MEDIA_MAX_AGE_MS); one more is
 * refused with 409 too_many_replaces until one is finished, deleted or past its age. It keeps an
 * item's delete within the call budget: it removes every open replace of the item in the same
 * request, three calls each (removeClosing).
 */
export const MAX_OPEN_REPLACES = 3;

/** The most bytes an item may have while it is restricted: RESTRICTED_SERVED_PARTS parts. */
const RESTRICTED_BYTES = RESTRICTED_SERVED_PARTS * PART_BYTES;
const tooLargeRestricted = () =>
  apiError(409, "too_large_to_restrict", `a restricted item may have at most ${RESTRICTED_BYTES} bytes on this site; send a smaller file, or make the item public before replacing its file`);

/**
 * The online item of this workspace with this id, for a replace: null for a malformed id, an id no
 * item has, another workspace's item and an item that is not online (unfinished, a replacement,
 * closing), all alike. One call, none for a malformed id.
 */
async function replaceTarget(deps: Deps, auth: Auth, id: string): Promise<ReplaceTarget | null> {
  if (!ITEM_ID.test(id)) return null;
  return at0041((has) => deps.db.first<ReplaceTarget>(`SELECT id, kind, access, ${has ? "last_replace" : "NULL AS last_replace"} FROM media WHERE id = ? AND workspace_id = ? AND state = 'online'`, [id, auth.workspaceId]));
}

/**
 * The create of an item (POST /api/v1/media, `replacing` null) or of the replacement of an online
 * item's file (POST /api/v1/media/:id/replace, `replacing` its id). One path for both: the same
 * checks of the declared file, the same rate limit, sweep and storage allowance, the same rule for
 * the stamp flag; a replacement is an item row in state 'uploading' that names the item in
 * `replaces` (migration 0041), and is sent and committed through the item routes as any other.
 *
 * A replace differs in what it takes and where it is decided: the item is looked up first (another
 * workspace's answers as one that never existed, before the body is read); the body is the file's
 * fields alone (`kind` may be left out and is the item's; title, access and viewers are refused, the
 * item keeps them); a restricted item takes no more parts than one restricted answer may read; and
 * its insert holds the item online and of the same kind in the same statement, so a replace can never
 * be started for an item deleted at that moment.
 */
async function startItem(req: Request, deps: Deps, replacing: string | null): Promise<Response> {
  const auth = await requireAuth(req, deps);
  if (auth instanceof Response) return auth;
  // Billing (src/billing.ts): a read-only workspace cannot start this; no call without billing.
  let healed = false;
  const ended = await readOnlyRefusal(deps, auth.workspaceId, undefined, () => (healed = true));
  if (ended !== null) return ended;
  let target: ReplaceTarget | null = null;
  if (replacing !== null) {
    target = await replaceTarget(deps, auth, replacing);
    if (target === null) return noItem();
  }
  // A body that states who may view the item may carry up to MAX_VIEWERS addresses, so it
  // may be longer than CREATE_BODY_BYTES by up to ACCESS_BODY_BYTES; every other body is
  // held to CREATE_BODY_BYTES exactly as before, with the same answer.
  const overCap = () => apiError(413, "too_large", `the request is over ${CREATE_BODY_BYTES} bytes`);
  const raw = await readCapped(req, CREATE_BODY_BYTES + ACCESS_BODY_BYTES);
  if (raw === "too_large") return overCap();
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return raw.byteLength > CREATE_BODY_BYTES ? overCap() : apiError(400, "bad_request", "the body is not JSON");
  }
  if (raw.byteLength > CREATE_BODY_BYTES && (target !== null || !hasAccessFields(body))) return overCap();
  if (target !== null && body !== null && typeof body === "object" && !Array.isArray(body)) {
    const b = body as Record<string, unknown>;
    if (KEPT_FIELDS.some((f) => Object.hasOwn(b, f))) return apiError(400, "bad_request", "a replace keeps the item's title and who may view it; leave out title, access and viewers");
    if (Object.hasOwn(b, "kind") && b.kind !== target.kind) return apiError(400, "bad_request", `kind must be "${target.kind}", the kind of the item it replaces`);
    body = { ...b, kind: target.kind };
  }
  const d = parseCreate(body, deps.config);
  if (d instanceof Response) return d;
  const asked = target === null ? creationAccess(body as Record<string, unknown>, "an item's") : null;
  if (asked instanceof Response) return asked;
  const parts = partsOf(d.bytes);
  // Decided before anything is counted or written: a restricted setting this site or this
  // item cannot have refuses the create, and nothing of it exists.
  const stated = itemCreationAccess(deps, asked, parts);
  if (stated instanceof Response) return stated;
  // A restricted item is served only while it has at most RESTRICTED_SERVED_PARTS parts: its new
  // file is held to that too (and checked again at the commit, for an access changed meanwhile).
  if (target !== null && isRestricted(target.access) && parts > RESTRICTED_SERVED_PARTS) return tooLargeRestricted();

  // A replace has a count of its own (LIMITS_MEDIA.replace), larger than the creates', so a bulk
  // replace after an upgrade neither waits on nor holds up new items.
  const rule = target === null ? LIMITS_MEDIA.create : LIMITS_MEDIA.replace;
  const limit = await hitLimit(deps, rule, await workspaceKey(auth.workspaceId));
  if (limit.over) return tooMany(rule, target === null ? "started items" : "started replaces", limit.retryAfterSeconds);

  // Housekeeping only: whatever goes wrong in it, this request carries on.
  try {
    await sweep(deps, auth.workspaceId);
  } catch {
    console.error("sweep: could not look for unfinished items; will retry later");
  }
  // And the workspace's unused upload addresses (src/direct-record.ts): at most 3 + CREATE_SWEEP_PUTS
  // calls, none on a site whose files are on disk, and none on a request whose billing check had to
  // ask Stripe; it never throws.
  if (!healed) await sweepDirectOnCreate(deps, auth.workspaceId);

  // One statement checks the allowance and writes the row, whose bytes are then counted
  // as used: a create at the same moment sees this one's, so two can never pass together.
  // The row is written only when the workspace has no limit, or what it uses plus this
  // item's bytes is within its allowance. Parameters, in the order they stand in the
  // text: the row's values; the workspace id of USED_SQL; ALLOWANCE_OF_SQL's three; the
  // item's bytes once more; for a replace, the item, its workspace and kind. With a stated
  // setting the row is written with it (and, when restricted, its link id kept apart), and the
  // audit row and the list follow in the same batch: the audit row fails the batch unless the
  // row was written. A replace's row names the item, and is written only while the item is still
  // online and of its kind: the item and its replacement are then both counted until the commit
  // removes the old file, so a replace needs room for both.
  const now = deps.now();
  // The stamp flag goes into the statement only when the request says true, so every other
  // create writes the statement of before. Even then it is stored true only while the
  // workspace's pages show the trial stamp at this moment: the pages' own rule (creditSql of
  // the item's own workspace, src/credit.ts), in this same statement, and RETURNING says what
  // was stored, so the answer gives exactly that (src/stamped.ts). With who may view it stated
  // the row goes in a batch, which tells nothing back: one read of the row's flag after it, for
  // such a create only. On a database migration 0038 (or 0031) has not reached the flag is left
  // out and the answer says false, which is what is stored. A replace's commit gives the item
  // the flag its replacement stored, absent being false.
  let mark = d.stamped.value;
  // With a plan the admin gave read at this moment: its clauses are marked, so beforeBrandBytes makes the statement again without them on a database before migration 0050.
  const stampNow = `coalesce(${creditSql(deps.config, "q.workspace_id", true, { now, withEnd: true })} & 1, 0)`;
  const onTarget =
    target === null
      ? ""
      : ` AND EXISTS (SELECT 1 FROM media t WHERE t.id = ? AND t.workspace_id = ? AND t.state = 'online' AND t.kind = ?)
          AND (SELECT count(*) FROM media o WHERE o.workspace_id = ? AND o.replaces = ? AND o.state = 'uploading' AND o.created_at >= ?) < ${MAX_OPEN_REPLACES}`;
  for (let attempt = 1; ; attempt++) {
    const id = newId("med");
    const access = stated === null ? null : attempt === 1 ? stated : itemCreationAccess(deps, asked, parts);
    if (access instanceof Response) return access; // cannot happen: decided above, and nothing it reads changed
    const linkId = access === null ? newLinkId() : access.rowLinkId;
    let stored = false;
    const insertOf = (flag: boolean): Stmt => ({
      sql: `INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at${access === null ? "" : ", access, private_link_id"}${flag ? ", stamped" : ""}${target === null ? "" : ", replaces"})
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?${access === null ? "" : ", ?, ?"}${flag ? `, ${stampNow}` : ""}${target === null ? "" : ", ?"}
           FROM (SELECT ${USED_SQL} AS used, ${allowanceOfSqlFor(deps)} AS allowance) r${flag ? ", (SELECT ? AS workspace_id) q" : ""}
          WHERE ${target === null ? "r.allowance IS NULL OR r.used + ? <= r.allowance" : `(r.allowance IS NULL OR r.used + ? <= r.allowance)${onTarget}`}`,
      params: [
        id, auth.workspaceId, linkId, d.kind, d.contentType, d.bytes, parts, d.width, d.height, d.durationMs, d.title, now,
        ...(access === null ? [] : [access.access, access.privateLinkId]),
        ...(target === null ? [] : [target.id]),
        auth.workspaceId, ...allowanceParams(deps, auth.workspaceId), ...(flag ? [auth.workspaceId] : []), d.bytes,
        ...(target === null ? [] : [target.id, auth.workspaceId, target.kind, auth.workspaceId, target.id, now - MEDIA_MAX_AGE_MS]),
      ],
    });
    // On a database migration 0032 has not reached, the same statement without the workspace's own logo (beforeBrandBytes).
    const write = (flag: boolean) => {
      const insert = insertOf(flag);
      return beforeBrandBytes(insert.sql, async (sql) => {
        if (access === null) {
          if (!flag) return (await deps.db.run(sql, insert.params)).changes === 1;
          const row = await deps.db.first<{ stamped: number }>(`${sql} RETURNING stamped`, insert.params);
          stored = row?.stamped === 1;
          return row !== null;
        }
        await deps.db.batch([{ sql, params: insert.params }, ...access.after(deps, auth, id, now)]);
        if (flag) stored = (await deps.db.first<{ stamped: number }>("SELECT stamped FROM media WHERE id = ? AND workspace_id = ?", [id, auth.workspaceId]))?.stamped === 1;
        return true;
      });
    };
    let made: boolean;
    try {
      made = await beforeStampedToo(
        () => write(mark),
        () => {
          mark = false;
          return write(false);
        },
        isBeforeCreditLine,
      );
    } catch (err) {
      // A link id (or, far less likely, an id) another item has: try again with fresh ones.
      if (isUniqueViolation(err) && attempt < LINK_ATTEMPTS) continue;
      // The audit row's guard: the allowance refused the row, so nothing was written.
      if (access !== null && isNotNullViolation(err)) made = false;
      // A replace on a database migration 0041 has not reached: nothing was written.
      else if (target !== null && isBeforeReplace(err)) return apiError(409, "replace_unavailable", REPLACE_UNAVAILABLE);
      else throw err;
    }
    // `stamped` only when the request stated it, after everything else, so every other answer is the one of before.
    if (made) {
      if (target !== null) return json(201, { id, parts, part_bytes: PART_BYTES, replaces: target.id, ...(d.stamped.stated ? { stamped: stored } : {}) });
      return json(201, { id, parts, part_bytes: PART_BYTES, ...(access === null ? (asked === null ? {} : { access: "public", viewers: 0 }) : { access: access.access, viewers: access.viewers }), ...(d.stamped.stated ? { stamped: stored } : {}) });
    }
    // A replace's item deleted (or closed) at that moment: as one that never existed.
    if (target !== null) {
      if ((await replaceTarget(deps, auth, target.id)) === null) return noItem();
      // The item's open replaces at their bound, at the moment of the look.
      const open = await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE workspace_id = ? AND replaces = ? AND state = 'uploading' AND created_at >= ?", [auth.workspaceId, target.id, deps.now() - MEDIA_MAX_AGE_MS]);
      if ((open?.n ?? 0) >= MAX_OPEN_REPLACES) return apiError(409, "too_many_replaces", `this item has ${MAX_OPEN_REPLACES} replaces open; finish or delete one of them first`);
    }
    // A refused statement does not say why, so the usage is read. The storage answer is
    // given only when the item does not fit at the moment of the look; otherwise room
    // appeared in between (something was deleted at that moment) and the statement is
    // tried again. Three refusals with room every time is not a state the site can
    // reach; it is an error then, never a storage answer that would not be true.
    const usage = await usageOf(deps, auth.workspaceId);
    if (usage.allowance !== null && usage.used + d.bytes > usage.allowance) return storageFull(usage, d.bytes, d.kind);
    if (attempt >= 3) throw new Error("media create refused with room to spare");
  }
}

export function mediaRoutes(app: Hono, deps: Deps): void {
  // Start an item. 201 {id, parts, part_bytes}, and, when the request stated who may view
  // it, `access` and `viewers` (how many addresses; never the addresses) after them.
  app.post("/api/v1/media", (c) => startItem(c.req.raw, deps, null));

  // Start a replace of an online item's file (Plan 7d, card P7): an upload of its own, sent and
  // finished exactly as an item, whose commit swaps the item's files. 201 {id, parts, part_bytes,
  // replaces}, the id being the replacement's.
  app.post("/api/v1/media/:id/replace", (c) => startItem(c.req.raw, deps, c.req.param("id")));

  // Store part n. 204 once it is stored.
  app.put("/api/v1/media/:id/parts/:n", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const item = await loadItem(deps, auth, c.req.param("id"));
    if (item === null) return noItem();
    if (item.state === "online") return alreadyOnline();
    const nText = c.req.param("n");
    const n = PART_NUMBER.test(nText) ? Number(nText) : -1;
    if (n < 0 || n >= item.parts) return apiError(404, "not_found", "no such part");
    const length = partLength(item.bytes, item.parts, n);

    const wrongLength = () => apiError(400, "bad_part", `part ${n} must be exactly ${length} bytes`);
    const declared = c.req.header("content-length");
    if (declared !== undefined && Number(declared) <= PART_BYTES && Number(declared) !== length) {
      await c.req.raw.body?.cancel().catch(() => {});
      return wrongLength();
    }
    const data = await readCapped(c.req.raw, PART_BYTES);
    if (data === "too_large") return apiError(413, "too_large", `a part is at most ${PART_BYTES} bytes`);
    if (data.byteLength !== length) return wrongLength();
    if (n === 0) {
      const problem = partZeroProblem(item, data);
      if (problem !== null) return problem;
    }
    // A replace's parts have a count of their own (LIMITS_MEDIA.replacePart), so a bulk replace and new items never hold each other up.
    const partRule = item.replaces === null ? LIMITS_MEDIA.part : LIMITS_MEDIA.replacePart;
    const limit = await hitLimit(deps, partRule, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(partRule, "sent parts", limit.retryAfterSeconds);

    return storeClaim(
      deps,
      auth,
      item,
      { n, ext: null, bytes: data.byteLength, data, contentType: item.content_type },
      (token, now) => ({
        sql: `INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, current) SELECT id, ?, ?, NULL, ?, ?, 0 FROM media WHERE id = ? AND ${OPEN_ITEM} AND ${FEW_LOOSE}`,
        params: [n, token, data.byteLength, now, item.id, auth.workspaceId, now - MEDIA_MAX_AGE_MS],
      }),
      async () => {
        const now = await loadItem(deps, auth, item.id);
        return now?.state === "online" ? alreadyOnline() : noItem();
      },
    );
  });

  // Store the preview picture. 204 once it is stored.
  app.put("/api/v1/media/:id/preview", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const item = await loadItem(deps, auth, c.req.param("id"));
    if (item === null) return noItem();
    if (item.state === "online") return alreadyOnline();
    const data = await readCapped(c.req.raw, PREVIEW_RULE.maxBytes);
    if (data === "too_large") return apiError(413, "too_large", `the preview is over ${PREVIEW_RULE.maxBytes} bytes`);
    const checked = checkImage(data, PREVIEW_RULE);
    if (!checked.ok) return apiError(400, "bad_image", `preview: ${checked.error}`);
    const type = checked.info.type;
    const previewRule = item.replaces === null ? LIMITS_MEDIA.preview : LIMITS_MEDIA.replacePreview;
    const limit = await hitLimit(deps, previewRule, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(previewRule, "sent previews", limit.retryAfterSeconds);

    // The claim row is written in one statement with the allowance: its size counts as used
    // from here on (src/usage.ts counts every preview claim), and it is let in when what is
    // used, less the preview it would replace, plus its size is within the allowance.
    // Parameters, in the order they stand in the text: the row's four values; the item and
    // its conditions; the size once more; the workspace id of USED_SQL; ALLOWANCE_OF_SQL's three.
    return storeClaim(
      deps,
      auth,
      item,
      { n: PREVIEW, ext: type, bytes: data.byteLength, data, contentType: PREVIEW_TYPE[type] },
      (token, now) => ({
        sql: `INSERT INTO media_object (media_id, n, claim, ext, bytes, claimed_at, current)
              SELECT id, -1, ?, ?, ?, ?, 0 FROM media WHERE id = ? AND ${OPEN_ITEM} AND ${FEW_LOOSE}
                AND (SELECT r.allowance IS NULL
                            OR r.used - coalesce((SELECT o.bytes FROM media_object o WHERE o.media_id = media.id AND o.n = -1 AND o.current = 1), 0) + ? <= r.allowance
                       FROM (SELECT ${USED_SQL} AS used, ${allowanceOfSqlFor(deps)} AS allowance) r)`,
        params: [token, type, data.byteLength, now, item.id, auth.workspaceId, now - MEDIA_MAX_AGE_MS, data.byteLength, auth.workspaceId, ...allowanceParams(deps, auth.workspaceId)],
      }),
      async () => {
        const now = await loadItem(deps, auth, item.id);
        if (now === null) return noItem();
        if (now.state === "online") return alreadyOnline();
        const usage = await usageOf(deps, auth.workspaceId);
        return storageFull(usage, Math.max(0, data.byteLength - (now.preview_bytes ?? 0)), "preview");
      },
      async (now) => {
        const usage = await usageOf(deps, auth.workspaceId);
        const needed = Math.max(0, data.byteLength - (now.preview_bytes ?? 0));
        return usage.allowance !== null && usage.used + needed > usage.allowance ? storageFull(usage, needed, "preview") : null;
      },
    );
  });

  // Put the item online. 200 {id, link_id, kind, path, link}, the same again when repeated.
  app.post("/api/v1/media/:id/commit", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const pre = await readCommitBody(c.req.raw);
    if (pre instanceof Response) return pre;
    const item = await loadItem(deps, auth, c.req.param("id"));
    if (item === null) return swappedAnswer(deps, auth, c.req.param("id"));
    if (item.state === "online") return json(200, committedOut(deps, item));
    const incomplete = (detail: string) => apiError(409, "incomplete", detail);
    const rows = await deps.db.all<{ n: number; bytes: number }>(
      "SELECT o.n, o.bytes FROM media_object o JOIN media m ON m.id = o.media_id WHERE o.media_id = ? AND m.workspace_id = ? AND o.current = 1 AND o.n >= 0",
      [item.id, auth.workspaceId],
    );
    const stored = new Map(rows.map((r) => [r.n, r.bytes]));
    for (let n = 0; n < item.parts; n++) if (!stored.has(n)) return incomplete(`part ${n} has not been sent, or is still being sent`);
    let sum = 0;
    for (let n = 0; n < item.parts; n++) sum += stored.get(n) ?? 0;
    if (sum !== item.bytes) return incomplete(`the parts add up to ${sum} bytes, not the ${item.bytes} declared`);
    // A replacement (migration 0041) does not go online itself: its commit swaps the item's files.
    if (item.replaces !== null) return commitReplace(deps, auth, item, item.replaces, pre);

    // Only while the item is uploading and within its age, every part has a current stored
    // claim, and those add up to the declared bytes: checked again in the statement itself.
    // A send still under way after this lands under its own key, finds the item online, and
    // removes its own object: what the item serves stays as committed.
    const done = await deps.db.run(
      `UPDATE media SET state = 'online', online_at = ?
        WHERE id = ? AND ${OPEN_ITEM}
          AND (SELECT count(*) FROM media_object o WHERE o.media_id = media.id AND o.current = 1 AND o.n BETWEEN 0 AND media.parts - 1) = media.parts
          AND (SELECT coalesce(sum(o.bytes), 0) FROM media_object o WHERE o.media_id = media.id AND o.current = 1 AND o.n >= 0) = media.bytes`,
      [deps.now(), item.id, auth.workspaceId, deps.now() - MEDIA_MAX_AGE_MS],
    );
    const now = await loadItem(deps, auth, item.id);
    if (now === null) return noItem();
    if (now.state === "online") {
      // An online item keeps no claim that is not current and older than its lifetime, nor
      // one that was replaced: they go now (housekeeping; a failure leaves them to the
      // sweep). A send still under way removes its own when it finds the item online.
      try {
        await pruneClaims(deps, auth.workspaceId, item.id);
      } catch {
        console.error("media: could not remove replaced files of a finished item; the sweep removes them");
      }
      // The low storage mail, after the answer: it never delays or fails this request.
      storageMailSoon(deps, auth.workspaceId);
      return json(200, committedOut(deps, now));
    }
    if (done.changes === 0) return incomplete("a part was being sent again while finishing; finish it once more");
    return json(200, committedOut(deps, now));
  });

  // Delete an item in any state. 204 once nothing of it is left; 500 cleanup_pending when it
  // is deleted but some of its files are still to go (a store that failed, or a send still
  // under way that may yet write one): send it again.
  app.delete("/api/v1/media/:id", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!ITEM_ID.test(id)) return noItem();
    // The item, and how many replaces of its file it has in any state (migration 0041; on a database
    // before it there are none, and the same read is made without the column).
    let withReplaces = true;
    const read = (w: boolean) =>
      deps.db.first<{ id: string; state: string; replaces: number }>(
        `SELECT id, state, ${w ? "(SELECT count(*) FROM media r WHERE r.workspace_id = media.workspace_id AND r.replaces = media.id)" : "0"} AS replaces FROM media WHERE id = ? AND workspace_id = ?`,
        [id, auth.workspaceId],
      );
    let item: { id: string; state: string; replaces: number } | null;
    try {
      item = await read(true);
    } catch (err) {
      if (!isBeforeReplace(err)) throw err;
      withReplaces = false;
      item = await read(false);
    }
    if (item === null) return noItem();
    // Closing first: from here on nothing can change it, and no request finds it. Its bytes
    // count until its row goes, which removeClosing does with its last object. Its open replaces
    // close in the same statement: a replace started after it finds the item closing and is
    // refused (its insert holds the item online), and no commit can swap a file into a closing
    // item, so a deleted item stays deleted.
    // The statement's own count tells whether a replace was started between the read and the close
    // (its insert held the item online, so it ran before the close, and the close took it too): the
    // item's row is always one of the rows, so any more were replaces. After the close no replace can
    // start, so the read's count and this one together know every replace there is.
    let closedReplaces = 0;
    // This request deletes the item (it was not closing yet): counted once for the account's notice
    // after many deletions (src/deletion-notice.ts), whose calls after the answer are kept in hand below.
    // Only an item that was online: the cancel of one still uploading is no deletion a person made.
    const deletesNow = item.state === "online";
    if (item.state !== "closing" || item.replaces > 0) {
      const closed = await deps.db.run(`UPDATE media SET state = 'closing' WHERE workspace_id = ? AND (id = ?${withReplaces ? " OR (replaces = ? AND state = 'uploading')" : ""})`, [
        auth.workspaceId,
        item.id,
        ...(withReplaces ? [item.id] : []),
      ]);
      closedReplaces = Math.max(0, closed.changes - 1);
    }
    if (deletesNow) itemDeleted(deps, auth, "media", item.id);
    const pending = () => apiError(500, "cleanup_pending", "the item is deleted, but some of its files could not be removed yet; delete it again to retry");
    // What this request may still spend, after auth (up to 3), the read, the close and the low
    // storage mail after the answer (2), so the request stays within SUBREQUEST_BUDGET. On object
    // storage an upload address clean-up (forget) costs 3 + FORGET_LIMIT calls at most, and it is
    // charged only to an item or replace that has address rows; without any it is two calls for the
    // item, none for a replace.
    const direct = directObjectsOf(deps) !== undefined;
    const forgetCost = (puts: number) => (!direct ? 0 : puts === 1 ? 3 + FORGET_LIMIT : 0);
    // And the notice's job after the answer (NOTICE_CALLS, 7) in the request that deletes the item, on a site with mail.
    let room = SUBREQUEST_BUDGET - 3 - 1 - 1 - 2 - (deletesNow ? noticeCalls(deps) : 0);
    let itemPuts = direct ? 1 : 0;
    // Its replaces first, every one of them while the budget holds (one read, then for each its
    // addresses and its files): the item's row is removed only once none is left, so a delete that
    // answers 204 leaves nothing of the item counted, and one cut short answers cleanup_pending and
    // finishes when it is sent again (the item, closing, is still found by it). On a site whose files
    // are on disk that is ten replaces a request; with object storage as many, but one for each replace
    // that holds upload addresses.
    if (item.replaces > 0 || closedReplaces > 0) {
      room -= 1;
      const putsOf = (owner: string) =>
        `EXISTS (SELECT 1 FROM direct_put d WHERE d.workspace_id = m.workspace_id AND d.owner_kind = 'media' AND d.owner_id = ${owner} AND d.removed_at IS NULL)`;
      const rows = await deps.db.all<{ id: string; puts: number; item_puts: number }>(
        `SELECT m.id, ${direct ? putsOf("m.id") : "0"} AS puts, ${direct ? putsOf("m.replaces") : "0"} AS item_puts
           FROM media m WHERE m.workspace_id = ? AND m.replaces = ? AND m.state = 'closing' ORDER BY m.created_at DESC, m.id LIMIT 30`,
        [auth.workspaceId, item.id],
      );
      itemPuts = rows[0]?.item_puts ?? itemPuts;
      let left = rows.length;
      for (const r of rows) {
        const cost = forgetCost(r.puts) + 3;
        if (room < cost) break;
        room -= cost;
        try {
          if (r.puts === 1) await forget(deps, auth.workspaceId, { kind: "media", id: r.id });
          if (await removeClosing(deps, auth.workspaceId, r.id)) left -= 1;
        } catch {
          console.error("delete: could not remove a replace of a deleted item; the next delete call retries");
        }
      }
      if (left > 0) return pending();
    }
    if (room < (direct ? (itemPuts === 1 ? 3 + FORGET_LIMIT : 2) : 0) + 3) return pending();
    // Its upload addresses (src/direct-record.ts, src/media-direct.ts): closing, it takes no new
    // one and no write lands for it any more; each one not taken is claimed and its file removed
    // now, and the ones taken are forgotten (their files are its claims', removed just below).
    // At most 3 + FORGET_LIMIT calls, none on a site whose files are on disk. Housekeeping: what
    // is left is still counted, and the clean-up removes it.
    try {
      await forget(deps, auth.workspaceId, { kind: "media", id: item.id });
    } catch {
      console.error("delete: could not clean up the upload addresses of a deleted item; the clean-up removes them");
    }
    let gone: boolean;
    try {
      // When a send still holds a young claim, the row stays (closing, and counted) until
      // that send's own clean-up, a later delete or a sweep: the item is deleted for everyone already.
      gone = await removeClosing(deps, auth.workspaceId, item.id);
    } catch {
      console.error("delete: could not remove some files of a deleted item; the next delete call retries");
      return pending();
    }
    // What it freed may arm the low storage mail again, after the answer.
    if (gone) storageMailSoon(deps, auth.workspaceId);
    return gone ? noContent() : pending();
  });

  // The workspace's online items of one kind, newest first, a page at a time.
  app.get("/api/v1/media", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const kind = c.req.query("kind");
    if (kind !== "image" && kind !== "clip") return apiError(400, "bad_request", 'kind must be "image" or "clip"');
    const cursorText = c.req.query("cursor");
    const cursor = cursorText === undefined || cursorText === "" ? null : decodeCursor(cursorText);
    if (cursor === null && cursorText !== undefined && cursorText !== "") return apiError(400, "bad_cursor", "the cursor is not one this list gave");
    const after = cursor === null ? "" : " AND (m.created_at < ? OR (m.created_at = ? AND m.id < ?))";
    const read = (level: ItemLevel) =>
      deps.db.all<ItemRow>(
        `SELECT ${itemColumns(level)} FROM media m WHERE m.workspace_id = ? AND m.kind = ? AND m.state = 'online'${after} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
        [auth.workspaceId, kind, ...(cursor === null ? [] : [cursor.createdAt, cursor.createdAt, cursor.id]), LIST_PAGE + 1],
      );
    const rows = await atItemLevel(read);
    const page = rows.slice(0, LIST_PAGE);
    const last = page.at(-1);
    const next = rows.length > LIST_PAGE && last !== undefined ? encodeCursor(last.created_at, last.id) : null;
    // After the answer: the files a replace swapped out, once their grace is over (tidySoon).
    tidySoon(deps, auth.workspaceId);
    return json(200, { items: page.map((r) => itemOut(deps, r)), next });
  });

  // One item, unless it is closing or was left unfinished past its age.
  app.get("/api/v1/media/:id", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const item = await loadItem(deps, auth, c.req.param("id"));
    if (item === null) return noItem();
    tidySoon(deps, auth.workspaceId);
    // Its last replace (migration 0041; null before it, and for an item never replaced) only here, to its
    // own workspace: proof after a lost commit answer that the item holds exactly that replace's file.
    return json(200, { ...itemOut(deps, item), state: item.state, last_replace: item.last_replace });
  });

  // The preview picture, to its own workspace only.
  app.get("/api/v1/media/:id/preview", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const item = await loadItem(deps, auth, c.req.param("id"));
    if (item === null) return noItem();
    if (item.preview_type === null || item.preview_claim === null) return apiError(404, "not_found", "this item has no preview");
    const key = objectKey(item.id, { n: PREVIEW, claim: item.preview_claim, ext: item.preview_type, home: item.preview_home });
    const headers = previewHeaders(item.preview_type, await keyTag(key));
    if (matchesEtag(c.req.header("if-none-match") ?? null, headers.etag)) return new Response(null, { status: 304, headers });
    const file = await deps.drafts.get(key);
    if (file === null) return apiError(404, "not_found", "this item has no preview");
    return new Response(file.body, { status: 200, headers: { ...headers, "content-length": String(file.size) } });
  });
}
