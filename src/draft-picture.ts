// Picture edits in the web editor (Plan 18, card W3): the server half.
//
//   PUT  /api/v1/tours/:id/steps/:step_id/image?revision=N&sha256=H[&hide=1][&crop=x,y,w,h]   body: the picture -> 200 {revision, steps}
//   POST /api/v1/tours/:id/chapters/:chapter_id/steps?revision=N&sha256=H[&after=STEP_ID]     body: the picture -> 201 {revision, step, chapter}
//
// The browser makes the picture (it draws arrows, rectangles, highlights and hidden parts, or crops,
// at the picture's own size; or the author chooses a file) and sends its bytes as the body, with the
// draft's revision and the picture's SHA-256 in the query. The server never opens a picture: it
// checks the file exactly as an uploaded step picture is checked (src/uploads.ts): its type, width
// and height from its own header (src/sniff.ts), at most STEP_IMAGE_RULE's bytes and pixels a side,
// and the hash it computes from the bytes, which must be the one sent. The picture is stored under a
// key of its own (`u/<a fresh id>/step-000.<type>`, the shape of an upload's key under an id no upload
// row ever has, so every clean-up that takes draft keys from rows takes it, and no other), and the
// change is one batch, revision-checked as every change of the draft (src/draft.ts: the guard first,
// 409 tour_changed otherwise), paid-gated (editorStanding), and counted as a change (LIMITS_DRAFT).
//
// Replacing a step's picture: the step keeps its id, card, pulse, spotlight, notes, advance and zoom
// and takes the new picture's key, type, width, height, bytes and hash. A step and its duplicate share
// one file (src/draft.ts); a plain replace changes the one step, and the old file is queued for
// removal (replaced_object, deleted by clearReplaced) only while no other step uses it. With `hide`
// (the author obfuscated part of it) or `crop`, the change hides what the picture showed, and hidden
// means gone: every step of the tour that shows the same file takes the new picture, so the original
// is no step's any more and its file is removed at once (or once a publish of an older draft that
// still copies from it is done); the original's key goes on the tour's list of hidden pictures
// (migration 0043, src/hidden.ts) while a live file came from it, and the publish that puts the new
// picture live retires those live files with no grace: their addresses answer as unknown at once.
// Until that publish, visitors see the live version, as with every change of a draft. A crop gives
// the picture the crop's size, and every step that takes it has its pulse, spotlight, notes, card
// point and recorded click moved onto the same content (src/crop.ts, the editor's own rule), what
// falls outside dropped or held to the edge. An app replace of the chapter still being uploaded is
// cancelled (its commit answers 404 upload), as a removal of steps cancels it: it may reuse the
// picture that goes. The chapter loses its stamp flag (migration 0038): its pictures no longer all
// carry the stamp the upload said they did.
//
// Adding a step: a new step with no card, no pulse, no spotlight and no notes, right after the step
// named by `after` in the chapter (or at its end), with the picture's size. A tour never has more
// steps than a publish takes (400 too_many_steps).
//
// Storage: every step counts its picture's bytes (src/usage.ts), so a change needs room for what it
// adds: the new picture's bytes for each step that takes it, less the bytes those steps held (413
// storage_full, checked before and again inside the batch); a picture no larger always fits. The old
// file's bytes are freed with the last step that used it, as for every replaced picture.
//
// A file is stored before the batch that names it, and a request can be cut off in between. So a row
// for the new file is written to replaced_object first, timed PENDING_PICTURE_MS ahead: clearReplaced
// takes no row before its time, the batch takes effect only while that row is still there and still
// ahead, and removes it. A request cut off after storing leaves a row that names its file, and the
// clean-up deletes both once the moment has passed. Nothing is ever found by listing the store.
//
// Isolation: every read is held to the caller's workspace; another workspace's tour, chapter or step
// answers exactly as one that does not exist, and the plan is asked only once the tour (and the step
// or chapter) is found to be the caller's own, at its revision. No storage address is ever answered:
// a step names the app's own checked picture route (GET /api/v1/tours/:id/steps/:step_id/image).
import type { Hono } from "hono";
import { newId, requireAuth } from "./auth.ts";
import { cropOk, cropPoint, cropStep, type Crop } from "./crop.ts";
import { beforeRecordedToo, fieldsOf, guard, guarded, notDone, overLimit, pictureId, planRefusal, readDraft, stepCols, type DraftStep, type StepCols } from "./draft.ts";
import { HIDDEN_ADD_SQL, hiddenToo, isBeforeHidden } from "./hidden.ts";
import { discardKeptStatements, forgetStatement, isBeforeKept } from "./kept.ts";
import { apiError, json, readCapped } from "./http.ts";
import { parseStepFields, type Point } from "./manifest.ts";
import { stepKey } from "./object-keys.ts";
import type { Deps, Stmt } from "./ports.ts";
import { MAX_PUBLISH_STEPS } from "./publish.ts";
import { clearReplaced } from "./replace.ts";
import { STEP_IMAGE_RULE, checkImage, type ImageInfo } from "./sniff.ts";
import { isBeforeStamped } from "./stamped.ts";
import { storageMailSoon } from "./storage-alert.ts";
import { removeClosedReplaces } from "./uploads.ts";
import { USED_SQL, allowanceOfSqlFor, allowanceParams, beforeBrandBytes, storageFull, usageOf } from "./usage.ts";

const TOUR_ID = /^tour_[0-9a-f]{24}$/;
const STEP_ID = /^st_[0-9a-f]{24}$/;
const CHAPTER_ID = /^ch_[0-9a-f]{24}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const WHOLE = /^(?:0|[1-9][0-9]{0,14})$/;
const CROP = /^(0|[1-9][0-9]{0,4}),(0|[1-9][0-9]{0,4}),([1-9][0-9]{0,4}),([1-9][0-9]{0,4})$/;

/** How far ahead the row for a file being stored is timed: a request takes far less, and a cut-off one's file is removed after it. */
export const PENDING_PICTURE_MS = 10 * 60 * 1000;

const noSuchTour = () => apiError(404, "not_found", "no such tour");
const noSuchStep = () => apiError(404, "not_found", "no such step");
const noSuchChapter = () => apiError(404, "not_found", "no such chapter");
const changed = () => apiError(409, "tour_changed", "the tour's draft changed since it was read (another change, an upload, a replace or a change of its chapters); read it again");
const badQuery = (detail: string) => apiError(400, "bad_request", detail);
const badImage = (detail: string) => apiError(400, "bad_image", `picture: ${detail}`);

type Query = { revision: number; sha256: string; hide: boolean; crop: Crop | null; after: string | null };

/** The query of a picture change: only the names `allowed`, each at most once; or the refusal. */
function readQuery(url: string, allowed: readonly ("revision" | "sha256" | "hide" | "crop" | "after")[]): Query | Response {
  const q = new URL(url).searchParams;
  const names = [...q.keys()];
  const shape = `the query holds ${allowed.join(", ")}: revision the whole number GET /api/v1/tours/{id}/draft answered, sha256 the picture's SHA-256 (64 lowercase hex characters)`;
  for (const name of names) if (!(allowed as readonly string[]).includes(name) || q.getAll(name).length !== 1) return badQuery(shape);
  const revision = q.get("revision") ?? "";
  const sha256 = q.get("sha256") ?? "";
  if (!WHOLE.test(revision) || !SHA256.test(sha256)) return badQuery(shape);
  const hide = q.get("hide");
  if (hide !== null && hide !== "1") return badQuery("hide: must be 1, or left out");
  const cropText = q.get("crop");
  let crop: Crop | null = null;
  if (cropText !== null) {
    const m = CROP.exec(cropText);
    if (m === null) return badQuery("crop: must be x,y,w,h in whole pixels of the picture as it is now");
    crop = { x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) };
  }
  return { revision: Number(revision), sha256, hide: hide === "1", crop, after: q.get("after") };
}

/** The lowercase hex SHA-256 of `bytes`. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let s = "";
  for (const b of digest) s += b.toString(16).padStart(2, "0");
  return s;
}

/** The query, then the body: a picture checked as an uploaded step picture is, whose hash is the one sent; or the refusal. */
async function readPicture(req: Request, allowed: Parameters<typeof readQuery>[1]): Promise<{ q: Query; data: Uint8Array; info: ImageInfo } | Response> {
  const q = readQuery(req.url, allowed);
  if (q instanceof Response) {
    await req.body?.cancel().catch(() => {});
    return q;
  }
  const data = await readCapped(req, STEP_IMAGE_RULE.maxBytes);
  if (data === "too_large") return apiError(413, "too_large", `the picture is over ${STEP_IMAGE_RULE.maxBytes} bytes`);
  const checked = checkImage(data, STEP_IMAGE_RULE);
  if (!checked.ok) return badImage(checked.error);
  if ((await sha256Hex(data)) !== q.sha256) return badImage("its SHA-256 is not the one sent in sha256");
  return { q, data, info: checked.info };
}

const OWNED = "tour_id IN (SELECT id FROM tour WHERE id = ? AND workspace_id = ?)";

/** The statement that fails NOT NULL, rolling the batch back, unless the workspace still has room for `delta` more bytes. */
function roomStatement(deps: Deps, ws: string, tourId: string, delta: number): Stmt {
  const allowance = allowanceOfSqlFor(deps);
  return {
    sql: `UPDATE tour SET draft_version = CASE WHEN ${allowance} IS NULL OR ${USED_SQL} + ? <= ${allowance} THEN draft_version END WHERE id = ? AND workspace_id = ?`,
    params: [...allowanceParams(deps, ws), ws, delta, ...allowanceParams(deps, ws), tourId, ws],
  };
}

/** The refusal when the workspace has no room for `delta` more bytes now, or null. */
async function noRoom(deps: Deps, ws: string, delta: number): Promise<Response | null> {
  if (delta <= 0) return null;
  const u = await usageOf(deps, ws);
  return u.allowance !== null && u.used + delta > u.allowance ? storageFull(u, delta, "picture") : null;
}

/**
 * Stores a checked picture under a new key, after the row that names it for the clean-up (timed
 * ahead, see the head of this file). Answers the key, or the refusal when the tour went meanwhile.
 * Two calls.
 */
async function store(deps: Deps, ws: string, tourId: string, data: Uint8Array, info: ImageInfo): Promise<string | Response> {
  // Step number 000, which no upload gives: the list of changes tells a picture the editor made by it (src/draft-view.ts).
  const key = stepKey(newId("up"), 0, info.type);
  // The row carries the file's size, which counts against the allowance until the row goes (src/usage.ts);
  // on a database migration 0043 has not reached, the row without it, as a replaced picture's.
  const marked = await hiddenToo((has) =>
    deps.db.run(
      `INSERT INTO replaced_object (tour_id, image_key, draft_version, created_at${has ? ", pending_bytes" : ""}) SELECT t.id, ?, t.draft_version, ?${has ? ", ?" : ""} FROM tour t WHERE t.id = ? AND t.workspace_id = ?`,
      [key, deps.now() + PENDING_PICTURE_MS, ...(has ? [data.byteLength] : []), tourId, ws],
    ),
  );
  if (marked.changes !== 1) return noSuchTour();
  try {
    await deps.drafts.put(key, data, { contentType: info.type === "png" ? "image/png" : "image/jpeg", cacheControl: "private, no-store" });
  } catch (err) {
    await forgetStored(deps, ws, tourId, key);
    throw err;
  }
  // A tour deleted while the file was being written: its delete may have missed the row, so the file goes now.
  const still = await deps.db.first<{ x: number }>("SELECT 1 AS x FROM tour WHERE id = ? AND workspace_id = ?", [tourId, ws]);
  if (still === null) {
    await forgetStored(deps, ws, tourId, key);
    return noSuchTour();
  }
  return key;
}

/** How long before its time the row of a file being stored stops letting its change land: a change cut that fine is refused, never raced with the clean-up. */
export const PENDING_MARGIN_MS = 60_000;

/** A stored picture no step came to name: its file, then its row. Housekeeping: a failure leaves the row, and the clean-up takes both later. */
async function forgetStored(deps: Deps, ws: string, tourId: string, key: string): Promise<void> {
  try {
    await deps.drafts.delete([key]);
    await deps.db.run(`DELETE FROM replaced_object WHERE image_key = ? AND ${OWNED}`, [key, tourId, ws]);
  } catch {
    console.error("picture: could not remove a picture no step uses; the clean-up removes it later");
  }
}

/**
 * The statements every picture change's batch starts with: the guard, the row of the new file still
 * there and more than PENDING_MARGIN_MS ahead, that row gone (so its size is no longer counted), and
 * the room.
 */
function head(deps: Deps, ws: string, tourId: string, revision: number, key: string, delta: number, room: string | null): Stmt[] {
  const now = deps.now();
  const stmts: Stmt[] = [
    guard(ws, tourId, revision, now),
    {
      sql: "UPDATE tour SET draft_version = CASE WHEN EXISTS (SELECT 1 FROM replaced_object r WHERE r.tour_id = tour.id AND r.image_key = ? AND r.created_at > ?) THEN draft_version END WHERE id = ? AND workspace_id = ?",
      params: [key, now + PENDING_MARGIN_MS, tourId, ws],
    },
    { sql: `DELETE FROM replaced_object WHERE image_key = ? AND ${OWNED}`, params: [key, tourId, ws] },
  ];
  if (delta > 0 && room !== null) stmts.push({ sql: room, params: roomStatement(deps, ws, tourId, delta).params });
  return stmts;
}

/** The pictures of every chapter that has a step of `ids` (a JSON list) no longer all carry the stamp (migration 0038); left out on a database before it. */
const unstamped = (ws: string, tourId: string, ids: string, stamped: boolean): Stmt[] =>
  stamped
    ? [{ sql: `UPDATE chapter SET stamped = 0 WHERE id IN (SELECT chapter_id FROM step WHERE tour_id = ? AND id IN (SELECT value FROM json_each(?))) AND ${OWNED}`, params: [tourId, ids, tourId, ws] }]
    : [];

/** A publish of the tour in progress is cancelled, as an access switch cancels one: its rows retired and due now, its job dropped, so it never commits. */
const cancelPublish = (ws: string, tourId: string, now: number): Stmt[] => [
  { sql: `UPDATE public_object SET state = 'retired', delete_after = ? WHERE state = 'pending' AND ${OWNED}`, params: [now, tourId, ws] },
  { sql: `DELETE FROM publish_job WHERE ${OWNED}`, params: [tourId, ws] },
];

/**
 * A change's batch, with the database's optional columns as far as it has them: the stamp flag (0038),
 * the recorded click (0039, when `recorded` is asked for), the workspace's logo in the count (0032).
 */
async function runChange(make: (stamped: boolean, recorded: boolean, room: string) => Promise<"done" | "changed" | "gone">, roomSql: string): Promise<"done" | "changed" | "gone"> {
  const stampedToo = async (recorded: boolean) => {
    try {
      return await beforeBrandBytes(roomSql, (room) => make(true, recorded, room));
    } catch (err) {
      if (!isBeforeStamped(err)) throw err;
      return beforeBrandBytes(roomSql, (room) => make(false, recorded, room));
    }
  };
  return beforeRecordedToo(stampedToo);
}

/** After a batch that did not take effect: storage_full when the draft is still at its revision and the room went; else the answer any change gets. */
async function whyNot(deps: Deps, ws: string, tourId: string, revision: number, delta: number, done: "changed" | "gone"): Promise<Response> {
  if (done === "changed") {
    const now = await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ? AND workspace_id = ?", [tourId, ws]);
    if (now !== null && now.v === revision) {
      const full = await noRoom(deps, ws, delta);
      if (full !== null) return full;
    }
  }
  return notDone(done) ?? changed();
}

type Sharer = { id: string; bytes: number; position: number };

export function pictureRoutes(app: Hono, deps: Deps): void {
  // Replace one step's picture. 2 calls for the credential, 1 read (2 with a crop), 1 for the plan,
  // 1 for the room, 1 for the limit, 2 to store, 1 batch (more on a database before migrations 0032,
  // 0038 or 0039), 1 look, 4 for a closed replace, 3 for the files, 1 read: 19 (20), the plan's
  // read-back when due, and the storage check after the answer.
  app.put("/api/v1/tours/:id/steps/:step_id/image", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const got = await readPicture(c.req.raw, ["revision", "sha256", "hide", "crop"]);
    if (got instanceof Response) return got;
    const { q, data, info } = got;
    const tourId = c.req.param("id");
    const stepId = c.req.param("step_id");
    if (!TOUR_ID.test(tourId)) return noSuchTour();
    const ws = auth.workspaceId;
    const row = await deps.db.first<{ revision: number; s_id: string | null; chapter_id: string | null; image_key: string | null; width: number | null; height: number | null; sharers: string | null }>(
      `SELECT t.draft_version AS revision, s.id AS s_id, s.chapter_id, s.image_key, s.width, s.height,
              (SELECT json_group_array(json_object('id', k.id, 'bytes', k.bytes, 'position', k.position)) FROM step k WHERE k.tour_id = t.id AND k.image_key = s.image_key) AS sharers
         FROM tour t LEFT JOIN step s ON s.id = ? AND s.tour_id = t.id
        WHERE t.id = ? AND t.workspace_id = ?`,
      [stepId, tourId, ws],
    );
    if (row === null) return noSuchTour();
    if (row.revision !== q.revision) return changed();
    if (!STEP_ID.test(stepId) || row.s_id === null || row.chapter_id === null || row.image_key === null || row.width === null || row.height === null) return noSuchStep();
    const refused = await planRefusal(deps, auth, true);
    if (refused !== null) return refused;
    const crop = q.crop;
    if (crop !== null) {
      if (!cropOk(crop, row.width, row.height)) return badQuery(`crop: must be whole pixels inside the picture, which is ${row.width} x ${row.height}`);
      if (info.width !== crop.w || info.height !== crop.h) return badImage("its size is not the crop's");
    }
    // Hiding (or cropping) changes every step that shows the file; a plain replace, the one step.
    const hiding = q.hide || crop !== null;
    const all = (JSON.parse(row.sharers ?? "[]") as Sharer[]).sort((a, b) => (a.id === stepId ? -1 : b.id === stepId ? 1 : a.position - b.position || (a.id < b.id ? -1 : 1)));
    const affected = hiding ? all : all.filter((s) => s.id === stepId);
    const ids = JSON.stringify(affected.map((s) => s.id));
    const delta = affected.length * data.byteLength - affected.reduce((n, s) => n + s.bytes, 0);
    // A crop moves each step's marks onto the same content (src/crop.ts), on the server as in the editor.
    const moved = new Map<string, StepCols & { recorded_click: Point | null }>();
    if (crop !== null) {
      const rows = await beforeRecordedToo((recorded) =>
        deps.db.all<StepCols>(`SELECT ${stepCols(recorded)} FROM step s WHERE s.tour_id = ? AND s.id IN (SELECT value FROM json_each(?))`, [tourId, ids]),
      );
      for (const r of rows) {
        const recorded = r.recorded_x === null || r.recorded_y === null ? null : { x: r.recorded_x, y: r.recorded_y };
        const out = cropStep({ ...fieldsOf(r), recorded_click: recorded }, crop, row.width, row.height).fields;
        const parsed = parseStepFields({ click: out.click, spotlight: out.spotlight, notes: out.notes, card: out.card, advance: r.advance ?? "hotspot", zoom: r.s_zoom === null ? null : r.s_zoom === 1 });
        if (!parsed.ok) return badQuery(`crop: ${parsed.error}`);
        const f = parsed.value;
        moved.set(r.s_id as string, {
          ...r,
          click_x: f.click?.x ?? null,
          click_y: f.click?.y ?? null,
          spotlight: f.spotlight === null ? null : JSON.stringify(f.spotlight),
          notes: JSON.stringify(f.notes),
          card: f.card === null ? null : JSON.stringify(f.card),
          recorded_click: out.recorded_click ?? null,
        });
      }
    }
    const full = await noRoom(deps, ws, delta);
    if (full !== null) return full;
    const limited = await overLimit(deps, ws);
    if (limited !== null) return limited;
    const key = await store(deps, ws, tourId, data, info);
    if (key instanceof Response) return key;

    const oldKey = row.image_key;
    const chapterId = row.chapter_id;
    const now = deps.now();
    const roomSql = roomStatement(deps, ws, tourId, delta).sql;
    const statements = (stamped: boolean, recorded: boolean, room: string): Stmt[] => {
      const stmts = head(deps, ws, tourId, q.revision, key, delta, room);
      stmts.push(
        // An app replace of this chapter still being uploaded may reuse the picture that goes: it can never commit.
        { sql: "UPDATE upload SET closing_at = ? WHERE workspace_id = ? AND tour_id = ? AND closing_at IS NULL AND replaces_chapter_id = ?", params: [now, ws, tourId, chapterId] },
        // The old file goes once no step but the ones changed here uses it (the guard ran first: at the new version).
        {
          sql: `INSERT OR IGNORE INTO replaced_object (tour_id, image_key, draft_version, created_at)
                SELECT t.id, ?, t.draft_version, ? FROM tour t WHERE t.id = ? AND t.workspace_id = ?
                   AND NOT EXISTS (SELECT 1 FROM step k WHERE k.tour_id = t.id AND k.image_key = ? AND k.id NOT IN (SELECT value FROM json_each(?)))`,
          params: [oldKey, now, tourId, ws, oldKey, ids],
        },
      );
      if (hiding) {
        stmts.push({ sql: `UPDATE tour SET hidden_keys = ${HIDDEN_ADD_SQL} WHERE id = ? AND workspace_id = ?`, params: [JSON.stringify([oldKey]), tourId, ws] });
        // A publish begun before this change copies from the original: it is cancelled, so it can never put it live.
        stmts.push(...cancelPublish(ws, tourId, now));
        // The version kept for going back (migration 0042, src/kept.ts) holds the original: it goes now, so going back
        // can never put it live again, its own files due at once; and every step that takes the new picture is marked,
        // so the next publish keeps nothing and removes any version kept by then.
        stmts.push(...discardKeptStatements(`SELECT id FROM tour WHERE id = ? AND workspace_id = ?`, [tourId, ws], now));
        for (const s of affected) stmts.push(forgetStatement(ws, tourId, s.id));
      }
      const picture = [key, info.type, info.width, info.height, data.byteLength, q.sha256];
      if (crop === null) {
        stmts.push({ sql: `UPDATE step SET image_key = ?, image_type = ?, width = ?, height = ?, bytes = ?, sha256 = ? WHERE id IN (SELECT value FROM json_each(?)) AND ${OWNED}`, params: [...picture, ids, tourId, ws] });
      } else {
        for (const [id, m] of moved) {
          const rec = recorded ? ", recorded_x = ?, recorded_y = ?" : "";
          stmts.push({
            sql: `UPDATE step SET image_key = ?, image_type = ?, width = ?, height = ?, bytes = ?, sha256 = ?, click_x = ?, click_y = ?, spotlight = ?, notes = ?, card = ?${rec} WHERE id = ? AND ${OWNED}`,
            params: [...picture, m.click_x, m.click_y, m.spotlight, m.notes, m.card, ...(recorded ? [m.recorded_click?.x ?? null, m.recorded_click?.y ?? null] : []), id, tourId, ws],
          });
        }
      }
      stmts.push(...unstamped(ws, tourId, ids, stamped));
      return stmts;
    };
    let done: "done" | "changed" | "gone";
    try {
      done = await runChange((stamped, recorded, room) => guarded(deps, ws, tourId, statements(stamped, recorded, room)), roomSql);
    } catch (err) {
      // On a database migration 0043 (or 0042) has not reached a picture cannot be hidden yet: said, and nothing kept.
      if (!isBeforeHidden(err) && !isBeforeKept(err)) throw err;
      await forgetStored(deps, ws, tourId, key);
      return apiError(503, "upgrade_pending", "this server cannot hide part of a picture until its database is upgraded; try again later");
    }
    if (done !== "done") {
      await forgetStored(deps, ws, tourId, key);
      return whyNot(deps, ws, tourId, q.revision, delta, done);
    }
    // Housekeeping only: none throws, and what is left is done by later requests.
    await removeClosedReplaces(deps, ws, tourId, [chapterId], 1);
    await clearReplaced(deps, ws, tourId);
    storageMailSoon(deps, ws);
    const draft = await readDraft(deps, auth, tourId);
    if (draft === null) return noSuchTour();
    const byId = new Map(draft.chapters.flatMap((ch) => ch.steps.map((s) => [s.id, s] as const)));
    // Made: the steps that took the picture and still exist (a change made by someone else in the moment
    // after it may already have removed one), never a refusal for a change that was made.
    const steps = affected.flatMap((s) => {
      const st = byId.get(s.id);
      return st === undefined ? [] : [st];
    });
    return json(200, { revision: q.revision + 1, steps: steps satisfies DraftStep[] });
  });

  // Add a step from a picture. 2 calls for the credential, 1 read, 1 for the plan, 1 for the room, 1
  // for the limit, 2 to store, 1 batch (more on a database before migrations 0032 or 0038), 1 look,
  // 3 for the files, 1 read: 14, and the plan's read-back when due.
  app.post("/api/v1/tours/:id/chapters/:chapter_id/steps", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const got = await readPicture(c.req.raw, ["revision", "sha256", "after"]);
    if (got instanceof Response) return got;
    const { q, data, info } = got;
    const tourId = c.req.param("id");
    const chapterId = c.req.param("chapter_id");
    if (!TOUR_ID.test(tourId)) return noSuchTour();
    const ws = auth.workspaceId;
    const after = q.after ?? "";
    const row = await deps.db.first<{ revision: number; c_id: string | null; steps: number; last: number | null; a_id: string | null; a_position: number | null }>(
      `SELECT t.draft_version AS revision, c.id AS c_id, (SELECT count(*) FROM step k WHERE k.tour_id = t.id) AS steps,
              (SELECT max(k.position) FROM step k WHERE k.chapter_id = c.id AND k.tour_id = t.id) AS last, a.id AS a_id, a.position AS a_position
         FROM tour t LEFT JOIN chapter c ON c.id = ? AND c.tour_id = t.id LEFT JOIN step a ON a.id = ? AND a.chapter_id = c.id AND a.tour_id = t.id
        WHERE t.id = ? AND t.workspace_id = ?`,
      [chapterId, after, tourId, ws],
    );
    if (row === null) return noSuchTour();
    if (row.revision !== q.revision) return changed();
    if (!CHAPTER_ID.test(chapterId) || row.c_id === null) return noSuchChapter();
    if (q.after !== null && (!STEP_ID.test(after) || row.a_id === null || row.a_position === null)) return noSuchStep();
    const refused = await planRefusal(deps, auth, true);
    if (refused !== null) return refused;
    if (row.steps >= MAX_PUBLISH_STEPS) return apiError(400, "too_many_steps", `the tour has ${MAX_PUBLISH_STEPS} steps, the most a tour can publish`);
    const delta = data.byteLength;
    const full = await noRoom(deps, ws, delta);
    if (full !== null) return full;
    const limited = await overLimit(deps, ws);
    if (limited !== null) return limited;
    const key = await store(deps, ws, tourId, data, info);
    if (key instanceof Response) return key;

    const newIdOf = newId("st");
    const position = row.a_position !== null ? row.a_position + 1 : (row.last ?? -1) + 1;
    const roomSql = roomStatement(deps, ws, tourId, delta).sql;
    const statements = (stamped: boolean, room: string): Stmt[] => {
      const stmts = head(deps, ws, tourId, q.revision, key, delta, room);
      // Room right after the step named: the steps after it in its chapter move one place on.
      if (row.a_position !== null) stmts.push({ sql: `UPDATE step SET position = position + 1 WHERE chapter_id = ? AND position > ? AND ${OWNED}`, params: [chapterId, row.a_position, tourId, ws] });
      stmts.push({
        sql: `INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, notes, sha256)
              SELECT ?, t.id, ?, ?, ?, ?, ?, ?, ?, '[]', ? FROM tour t WHERE t.id = ? AND t.workspace_id = ?`,
        params: [newIdOf, chapterId, position, key, info.type, info.width, info.height, data.byteLength, q.sha256, tourId, ws],
      });
      stmts.push(...unstamped(ws, tourId, JSON.stringify([newIdOf]), stamped));
      return stmts;
    };
    const done = await runChange((stamped, _recorded, room) => guarded(deps, ws, tourId, statements(stamped, room)), roomSql);
    if (done !== "done") {
      await forgetStored(deps, ws, tourId, key);
      return whyNot(deps, ws, tourId, q.revision, delta, done);
    }
    await clearReplaced(deps, ws, tourId);
    storageMailSoon(deps, ws);
    const draft = await readDraft(deps, auth, tourId);
    if (draft === null) return noSuchTour();
    const chapter = draft.chapters.find((ch) => ch.id === chapterId);
    const step = chapter?.steps.find((s) => s.id === newIdOf);
    // Made, but removed by someone else in the moment after (with its chapter, perhaps): the step as it was
    // made, and the chapter as it is now; never a refusal for a change that was made.
    if (chapter === undefined || step === undefined) {
      const made: DraftStep = {
        id: newIdOf, width: info.width, height: info.height, image: `/api/v1/tours/${tourId}/steps/${newIdOf}/image`, picture: pictureId(key),
        recorded_click: null, click: null, spotlight: null, notes: [], card: null, advance: "hotspot", zoom: null,
      };
      return json(201, { revision: q.revision + 1, step: made, chapter: chapter ?? { id: chapterId, title: "", steps: [] } });
    }
    return json(201, { revision: q.revision + 1, step, chapter });
  });
}
