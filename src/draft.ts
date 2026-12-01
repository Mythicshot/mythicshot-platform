// Editing a tour's draft in place: the server half of the web editor (Plan 18, piece W1).
//
//   GET   /api/v1/tours/:id/draft                         -> 200 {revision, title, logo, settings, chapters: [{id, title, steps}]}
//   PATCH /api/v1/tours/:id/steps/:step_id                {revision, ...step fields}     -> 200 {revision, step}
//   PATCH /api/v1/tours/:id/settings                      {revision, ...settings}        -> 200 {revision, settings}
//   PUT   /api/v1/tours/:id/chapters/:chapter_id/steps    {revision, steps: [ids to keep, in order]} -> 200 {revision, chapter}
//   POST  /api/v1/tours/:id/steps/:step_id/duplicate      {revision}                     -> 201 {revision, step, chapter}
//
// Only the draft changes. The public snapshot is never touched, so visitors see a change once
// the tour is published again (src/publish.ts, unchanged); until then the tour list says
// unpublished_changes.
//
// The fields are those of the upload manifest (src/manifest.ts) that the player uses and that
// are not the picture: per step click (where the pulse is), spotlight, notes, card, advance and
// zoom; for the tour spotlight_dim, theme, zoom, cover, cta, end and autoplay. A change names
// the fields it changes. card, theme, zoom, cover, end and autoplay are merged one level into
// the value the draft has (a card or cover the draft lacks starts empty, so its defaults and
// required fields apply as in an upload); every other field, and every object inside those,
// is replaced whole; null clears a field that may be null. The result is checked whole by the
// manifest's own rules (parseStepFields, parseTourSettings) and stored normalised, exactly as an
// upload stores it. A field the editor does not know is refused (unknownField), at any depth.
// Two rules span a step and the tour, as in a manifest: a spotlight needs the tour's
// spotlight_dim, and a cover's logo can only be the tour's own (an upload brings the logo; the
// editor cannot).
//
// Revisions. `revision` is the tour's draft_version: the number GET .../chapters answers, which
// every upload's commit, chapter replace and change of the chapters raises (src/replace.ts,
// src/chapters.ts), and now every change made here. Each change carries the revision it was
// read at and takes effect only while the draft is still there, in ONE batch whose first
// statement sets draft_version to NULL otherwise (NOT NULL fails, the batch rolls back): 409
// tour_changed, nothing changed. So another tab's change, the app's replace and the Chapters
// box all refuse each other's stale writes the same way, and the app's "this tour has other
// changes" answer (replaceAnswer's other_changes) and the list's unpublished_changes see web
// edits with no change of their own. A change that changes nothing answers at the same revision
// and writes nothing.
//
// Removing steps follows the clean-up of a removed chapter (src/chapters.ts): their pictures go
// to replaced_object at the new version unless another step of the tour still uses the same
// file, and are deleted by clearReplaced, which leaves a row while a publish of an older draft
// still copies from it. A replace of the chapter still being uploaded is closed in the same
// batch: it may reuse a picture that is now going (its commit then answers 404 upload). A
// chapter keeps at least one step (400 last_step). Published pictures are copies with names of
// their own, so nothing a snapshot shows is ever removed here.
//
// Duplicating a step (card W1c) puts a copy right after it in its chapter, with an id of its own
// and every field of its source copied: its card, notes, pulse, spotlight, advance and zoom, the
// recording's click, and its picture's key, type, size, bytes and confirmed hash. The copy shares
// its source's picture FILE: nothing is written to storage, but the copy counts its picture's bytes
// against the allowance as every step does (src/usage.ts: a publish copies one live file per step,
// and published copies are not counted), so it needs room for them (413 storage_full, checked before
// and again inside its batch) and removing it frees them. A removal above keeps a file while
// another step uses it (and any future replace of one step's picture, card W3, must keep the same
// "no step still uses this key" rule before it queues the old key, see clearReplaced), a publish keeps the live file for one of the two and copies the picture for
// the other (each live file is kept by at most one step, src/publish.ts), and a replace of the
// chapter treats the copy as any step of it. The copy stays in its source's chapter, so a picture's
// key still belongs to one chapter only (src/replace.ts relies on it). A tour never has more steps
// than a publish takes (400 too_many_steps). The copy's row is inserted by this batch, so migration
// 0039's trigger records its click as its recorded click; the next statement of the batch gives it
// its source's recorded click instead (on a database 0039 has not reached, neither exists).
//
// Who may call: a token or a session (with the anti-forgery header for a change), as the
// Chapters box takes either. On a site with billing only a workspace with a paid plan may
// (editorStanding in src/billing.ts, the one rule): every route answers 402
// editor_not_in_plan to any other, and a change answers 402 subscription_ended while the
// workspace is read-only. The plan is asked once the tour (and the step or chapter named) is
// found to be the caller's own and, for a change, its revision is the draft's, so the answer
// for another workspace's tour, chapter or step is exactly the one for an id that does not
// exist, whatever the caller's plan.
//
// Draft pictures are never given an address of their own: each step names the app's existing
// GET /api/v1/tours/:id/steps/:step_id/image (src/tours.ts), which checks the caller's
// workspace on every request and answers private, no-store; the tour's logo, the same way,
// GET /api/v1/tours/:id/logo (logo_image).
//
// Each step also reads `recorded_click`, where the recording's click was (migration 0039 records
// it as a step is inserted; nothing here writes it), so the editor can put the pulse back there.
//
// A workspace makes at most LIMITS_DRAFT.change changes an hour (src/rate.ts), counted for a
// change about to be made (one that passed every check): 429 too_many_changes with retry-after.
import type { Hono } from "hono";
import { newId, requireAuth, type Auth } from "./auth.ts";
import { SUBSCRIPTION_ENDED, editorStanding } from "./billing.ts";
import { apiError, json, readCapped } from "./http.ts";
import { LIMITS, legacySettings, parseStepFields, parseTourSettings, unknownField, type Box, type Card, type Note, type Point, type StepFields, type TourSettings } from "./manifest.ts";
import { isNotNullViolation, type Deps, type Stmt } from "./ports.ts";
import { MAX_PUBLISH_STEPS } from "./publish.ts";
import { LIMITS_DRAFT, hitLimit, workspaceKey } from "./rate.ts";
import { REPLACED_FILES_PER_CALL, clearReplaced } from "./replace.ts";
import { storageMailSoon } from "./storage-alert.ts";
import { removeClosedReplaces } from "./uploads.ts";
import { USED_SQL, allowanceOfSqlFor, allowanceParams, beforeBrandBytes, storageFull, usageOf } from "./usage.ts";

const TOUR_ID = /^tour_[0-9a-f]{24}$/;
const STEP_ID = /^st_[0-9a-f]{24}$/;
const CHAPTER_ID = /^ch_[0-9a-f]{24}$/;

/** A change of a step or of the settings: never more than one whole manifest, which holds every step's fields at once. */
export const EDIT_BODY_BYTES = LIMITS.manifestBytes;
/** The steps of one chapter, listed: MAX_PUBLISH_STEPS ids of 27 characters, quoted and separated, and the revision. */
export const STEPS_BODY_BYTES = 16_384;
/** A duplicate's body: the revision alone. */
export const DUPLICATE_BODY_BYTES = 256;
/** Pages of removed pictures' files one change of a chapter's steps deletes; later requests delete the rest. */
const CLEAR_PAGES = 2;
/** Closed replaces one change of a chapter's steps removes; the sweep removes any others once they are old. */
const CLOSED_REMOVED = 2;

/**
 * One step as the editor reads it. `image` is the app's own address for the draft picture, checked
 * on every request. `recorded_click` is the click the upload gave for this step (migration 0039),
 * which no change made here alters, so "where I clicked" can put the pulse (`click`) back on it;
 * null for a step whose upload gave no click, and on a database that migration has not reached.
 */
export type DraftStep = { id: string; width: number; height: number; image: string; picture: string; recorded_click: Point | null } & StepFields;

/**
 * A step's picture as the editor tells pictures apart (card W3): 16 hex characters made one way from
 * the picture's draft key, the same for steps that share one file and new whenever a step's picture is
 * replaced. Never the key itself, which is never answered.
 */
export function pictureId(key: string): string {
  let h = 0xcbf29ce484222325n;
  for (const ch of "demo-platform picture:" + key) {
    h ^= BigInt(ch.codePointAt(0) as number);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}
export type DraftChapter = { id: string; title: string; steps: DraftStep[] };
/** `logo_image` is the app's own address for the tour's draft logo (GET /api/v1/tours/:id/logo, src/tours.ts), null when it has none. */
export type Draft = { revision: number; title: string; logo: "logo.png" | "logo.jpg" | null; logo_image: string | null; settings: TourSettings; chapters: DraftChapter[] };

const noSuchTour = () => apiError(404, "not_found", "no such tour");
const noSuchStep = () => apiError(404, "not_found", "no such step");
const noSuchChapter = () => apiError(404, "not_found", "no such chapter");
const changed = () => apiError(409, "tour_changed", "the tour's draft changed since it was read (another change, an upload, a replace or a change of its chapters); read it again");
const badField = (detail: string) => apiError(400, "bad_field", detail);

/** The refusal of the paid-plan rule, or null to go on (src/draft-view.ts asks it too). */
export async function planRefusal(deps: Deps, auth: Auth, change: boolean): Promise<Response | null> {
  const standing = await editorStanding(deps, auth.workspaceId, change);
  if (standing === "not_in_plan") return apiError(402, "editor_not_in_plan", "editing a tour in the browser is part of a paid plan; this workspace has none (it is on its trial, or its subscription has ended)");
  if (standing === "read_only") return apiError(402, "subscription_ended", SUBSCRIPTION_ENDED.detail);
  return null;
}

function parse<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** The tour's columns a draft read takes. */
type TourCols = { spotlight_dim: number | null; theme: string | null; t_zoom: string | null; cover: string | null; cta: string | null; end_card: string | null; autoplay: string | null; logo_key: string | null; logo_type: "png" | "jpg" | null };
const TOUR_COLS = "t.spotlight_dim, t.theme, t.zoom AS t_zoom, t.cover, t.cta, t.end_card, t.autoplay, t.logo_key, t.logo_type";
/** A step's columns a draft read takes. */
export type StepCols = { s_id: string | null; s_key: string | null; width: number; height: number; click_x: number | null; click_y: number | null; recorded_x: number | null; recorded_y: number | null; spotlight: string | null; notes: string | null; card: string | null; advance: string | null; s_zoom: number | null };
/** The step's columns; `recorded` false, on a database migration 0039 has not reached, reads its recorded click as null (beforeRecordedToo). */
export const stepCols = (recorded: boolean) =>
  `s.id AS s_id, s.image_key AS s_key, s.width, s.height, s.click_x, s.click_y, ${recorded ? "s.recorded_x, s.recorded_y" : "NULL AS recorded_x, NULL AS recorded_y"}, s.spotlight, s.notes, s.card, s.advance, s.zoom AS s_zoom`;

const BEFORE_RECORDED = /(?:(?:^|: )no such column: (?:s\.)?recorded_[xy])(?:$|:| at offset |\s)/;

/**
 * A read with the recorded click, and on a database migration 0039 has not reached (the code
 * started before its migrations ran) the same read without it. Any other failure is a failure.
 */
export async function beforeRecordedToo<T>(read: (recorded: boolean) => Promise<T>): Promise<T> {
  try {
    return await read(true);
  } catch (err) {
    let before = false;
    for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) if (BEFORE_RECORDED.test(e.message)) before = true;
    if (!before) throw err;
    return read(false);
  }
}

/** The settings as stored, with the defaults a publish gives a tour that has none (buildSnapshot, src/publish.ts). */
function settingsOf(t: TourCols): TourSettings {
  const legacy = legacySettings();
  return {
    spotlight_dim: t.spotlight_dim,
    theme: parse(t.theme) ?? legacy.theme,
    zoom: parse(t.t_zoom) ?? legacy.zoom,
    cover: parse(t.cover),
    cta: parse(t.cta),
    end: parse(t.end_card),
    autoplay: parse(t.autoplay) ?? legacy.autoplay,
  };
}

const logoOf = (t: TourCols): Draft["logo"] => (t.logo_key !== null && (t.logo_type === "png" || t.logo_type === "jpg") ? `logo.${t.logo_type}` : null);

export function fieldsOf(s: StepCols): StepFields {
  return {
    click: s.click_x === null || s.click_y === null ? null : { x: s.click_x, y: s.click_y },
    spotlight: parse<Box>(s.spotlight),
    notes: parse<Note[]>(s.notes) ?? [],
    card: parse<Card>(s.card),
    advance: s.advance === "anywhere" ? "anywhere" : "hotspot",
    zoom: s.s_zoom === null ? null : s.s_zoom === 1,
  };
}

const imagePath = (tourId: string, stepId: string) => `/api/v1/tours/${tourId}/steps/${stepId}/image`;
export const stepOf = (tourId: string, s: StepCols & { s_id: string }): DraftStep => ({
  id: s.s_id,
  width: s.width,
  height: s.height,
  image: imagePath(tourId, s.s_id),
  picture: pictureId(s.s_key ?? ""),
  recorded_click: s.recorded_x === null || s.recorded_y === null ? null : { x: s.recorded_x, y: s.recorded_y },
  ...fieldsOf(s),
});

/**
 * The whole draft in ONE statement, for a tour of this workspace; null for any other. Chapters
 * and steps in the order a publish reads them (position, then id).
 */
export async function readDraft(deps: Deps, auth: Auth, tourId: string): Promise<Draft | null> {
  type Row = TourCols & StepCols & { revision: number; title: string; c_id: string | null; c_title: string | null };
  const rows = await beforeRecordedToo((recorded) =>
    deps.db.all<Row>(
      `SELECT t.draft_version AS revision, t.title, ${TOUR_COLS}, c.id AS c_id, c.title AS c_title, ${stepCols(recorded)}
         FROM tour t LEFT JOIN chapter c ON c.tour_id = t.id LEFT JOIN step s ON s.chapter_id = c.id AND s.tour_id = t.id
        WHERE t.id = ? AND t.workspace_id = ?
        ORDER BY c.position, c.id, s.position, s.id`,
      [tourId, auth.workspaceId],
    ),
  );
  if (rows.length === 0) return null;
  const chapters: DraftChapter[] = [];
  for (const r of rows) {
    if (r.c_id === null) continue;
    let ch = chapters[chapters.length - 1];
    if (ch === undefined || ch.id !== r.c_id) {
      ch = { id: r.c_id, title: r.c_title ?? "", steps: [] };
      chapters.push(ch);
    }
    if (r.s_id !== null) ch.steps.push(stepOf(tourId, { ...r, s_id: r.s_id }));
  }
  const t = rows[0];
  const logo = logoOf(t);
  return { revision: t.revision, title: t.title, logo, logo_image: logo === null ? null : `/api/v1/tours/${tourId}/logo`, settings: settingsOf(t), chapters };
}

/** A body as JSON text, at most `max` bytes, that is an object; or the refusal. */
export async function bodyObject(req: Request, max: number, example: string): Promise<Record<string, unknown> | Response> {
  const raw = await readCapped(req, max);
  if (raw === "too_large") return apiError(413, "too_large", `the request is over ${max} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return apiError(400, "bad_request", `the body must be JSON such as ${example}`);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return apiError(400, "bad_request", `the body must be JSON such as ${example}`);
  return body as Record<string, unknown>;
}

/** The revision a change was read at, or null when it is missing or not a whole number. */
function revisionOf(b: Record<string, unknown>): number | null {
  const r = Object.hasOwn(b, "revision") ? b.revision : undefined;
  return typeof r === "number" && Number.isSafeInteger(r) && r >= 0 ? r : null;
}

/** A change of a step or of the settings: its revision and the fields it names, checked for known names only; or the refusal. */
async function readChange(req: Request, of: "step" | "settings"): Promise<{ revision: number; change: Record<string, unknown> } | Response> {
  const example = of === "step" ? '{"revision": 3, "card": {"title": "New title"}}' : '{"revision": 3, "theme": {"accent": "#0f766e"}}';
  const body = await bodyObject(req, EDIT_BODY_BYTES, example);
  if (body instanceof Response) return body;
  const revision = revisionOf(body);
  if (revision === null) return apiError(400, "bad_request", "revision must be the whole number GET /api/v1/tours/{id}/draft answered");
  // With no prototype, so a field named __proto__ is a field like any other (refused below), never the object's prototype.
  const change: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(body)) if (key !== "revision") change[key] = body[key];
  const unknown = unknownField(change, of);
  if (unknown !== null) return badField(unknown);
  return { revision, change };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The draft's values with a change applied: each field named replaces the draft's, but the
 * `merged` ones, given as an object, are merged one level into the draft's object (or into an
 * empty one when the draft has none).
 */
function applyChange(current: Record<string, unknown>, change: Record<string, unknown>, merged: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const key of Object.keys(change)) {
    const value = change[key];
    const base = current[key];
    out[key] = merged.includes(key) && isPlainObject(value) ? { ...(isPlainObject(base) ? base : {}), ...value } : value;
  }
  return out;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const json01 = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

/** The guard and the new version, first in every change's batch: NULL, which fails NOT NULL and rolls everything back, unless the draft is still at `revision`. */
export function guard(ws: string, tourId: string, revision: number, now: number): Stmt {
  return { sql: "UPDATE tour SET draft_version = CASE WHEN draft_version = ? THEN draft_version + 1 END, updated_at = ? WHERE id = ? AND workspace_id = ?", params: [revision, now, tourId, ws] };
}

/**
 * Runs a change's batch, whose first statement is `guard`, and answers what happened: "done";
 * "changed" when the guard found the draft at another revision (NOT NULL failed, nothing took
 * effect); or "gone" when the tour was deleted between the change's read and its batch. Every
 * statement of a batch is held to the tour row, so on a deleted tour the batch changes nothing,
 * and an UPDATE that finds no row fails on neither runtime; the tour's row is therefore looked at
 * once after the batch (one call), and a tour that is not there answers as no tour. A tour
 * deleted just after a change that was made answers so too, which tells the editor the truth:
 * there is no tour any more.
 */
export async function guarded(deps: Deps, ws: string, tourId: string, stmts: Stmt[]): Promise<"done" | "changed" | "gone"> {
  try {
    await deps.db.batch(stmts);
  } catch (err) {
    if (!isNotNullViolation(err)) throw err;
    return "changed";
  }
  const still = await deps.db.first<{ x: number }>("SELECT 1 AS x FROM tour WHERE id = ? AND workspace_id = ?", [tourId, ws]);
  return still === null ? "gone" : "done";
}

/**
 * The refusal of a workspace past its count of changes in the hour (LIMITS_DRAFT), or null; one
 * call. Each route asks it once per change that has passed every check (whose the tour is, its
 * revision, the plan, the values) and is about to be made, so a refusal or a change that changes
 * nothing counts nothing. A change whose batch then finds the draft moved on has been counted.
 */
export async function overLimit(deps: Deps, ws: string): Promise<Response | null> {
  const hit = await hitLimit(deps, LIMITS_DRAFT.change, await workspaceKey(ws));
  if (!hit.over) return null;
  const res = apiError(429, "too_many_changes", `this workspace changed tour drafts ${LIMITS_DRAFT.change.most} times in the last hour; try again later`);
  res.headers.set("retry-after", String(hit.retryAfterSeconds));
  return res;
}

/** The answer when a change's batch did not take effect, or null when it did. */
export const notDone = (r: "done" | "changed" | "gone"): Response | null => (r === "done" ? null : r === "changed" ? changed() : noSuchTour());

/** The PUT body of a chapter's steps, checked for its shape alone; or the refusal. */
async function readSteps(req: Request): Promise<{ revision: number; steps: string[] } | Response> {
  const body = await bodyObject(req, STEPS_BODY_BYTES, '{"revision": 3, "steps": ["st_...", "st_..."]}');
  if (body instanceof Response) return body;
  const bad = (detail: string) => apiError(400, "bad_request", detail);
  for (const key of Object.keys(body)) if (key !== "revision" && key !== "steps") return bad("the body holds only revision and steps");
  const revision = revisionOf(body);
  if (revision === null) return bad("revision must be the whole number GET /api/v1/tours/{id}/draft answered");
  const list = Object.hasOwn(body, "steps") ? body.steps : undefined;
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) return bad("steps must be a list of step ids");
  if (list.length === 0) return apiError(400, "last_step", "a chapter keeps at least one step; to remove them all, remove the chapter");
  if (list.length > MAX_PUBLISH_STEPS) return bad(`steps lists more than ${MAX_PUBLISH_STEPS} ids`);
  if (new Set(list).size !== list.length) return bad("steps lists a step more than once");
  return { revision, steps: list as string[] };
}

export function draftRoutes(app: Hono, deps: Deps): void {
  // The draft. 2 calls for the credential, 1 read, 1 for the plan: 4.
  app.get("/api/v1/tours/:id/draft", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!TOUR_ID.test(id)) return noSuchTour();
    const draft = await readDraft(deps, auth, id);
    if (draft === null) return noSuchTour();
    const refused = await planRefusal(deps, auth, false);
    return refused ?? json(200, draft);
  });

  // One step's fields. 2 calls for the credential, 1 read, 1 for the plan, 1 for the limit, 1
  // batch, 1 look: 7; the plan's check makes the few more readOnlyRefusal makes only when it must
  // read a stale subscription back from Stripe, as for any upload.
  app.patch("/api/v1/tours/:id/steps/:step_id", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const body = await readChange(c.req.raw, "step");
    if (body instanceof Response) return body;
    const tourId = c.req.param("id");
    const stepId = c.req.param("step_id");
    if (!TOUR_ID.test(tourId)) return noSuchTour();
    const ws = auth.workspaceId;
    const row = await beforeRecordedToo((recorded) =>
      deps.db.first<StepCols & { revision: number; dim: number | null }>(
        `SELECT t.draft_version AS revision, t.spotlight_dim AS dim, ${stepCols(recorded)}
           FROM tour t LEFT JOIN step s ON s.id = ? AND s.tour_id = t.id
          WHERE t.id = ? AND t.workspace_id = ?`,
        [stepId, tourId, ws],
      ),
    );
    if (row === null) return noSuchTour();
    if (row.revision !== body.revision) return changed();
    if (!STEP_ID.test(stepId) || row.s_id === null) return noSuchStep();
    const refused = await planRefusal(deps, auth, true);
    if (refused !== null) return refused;
    const current = stepOf(tourId, { ...row, s_id: row.s_id });
    const fields = fieldsOf(row);
    const parsed = parseStepFields(applyChange(fields, body.change, ["card"]));
    if (!parsed.ok) return badField(parsed.error);
    const next = parsed.value;
    if (Object.hasOwn(body.change, "spotlight") && next.spotlight !== null && row.dim === null) {
      return badField("spotlight: needs the tour's spotlight_dim, as in an upload; set it in the tour's settings first");
    }
    if (same(next, fields)) return json(200, { revision: row.revision, step: current });
    const limited = await overLimit(deps, ws);
    if (limited !== null) return limited;
    const done = await guarded(deps, ws, tourId, [
      guard(ws, tourId, body.revision, deps.now()),
      {
        sql: `UPDATE step SET click_x = ?, click_y = ?, spotlight = ?, notes = ?, card = ?, advance = ?, zoom = ?
               WHERE id = ? AND tour_id IN (SELECT id FROM tour WHERE id = ? AND workspace_id = ?)`,
        params: [
          next.click?.x ?? null, next.click?.y ?? null, json01(next.spotlight), JSON.stringify(next.notes), json01(next.card), next.advance,
          next.zoom === null ? null : next.zoom ? 1 : 0, stepId, tourId, ws,
        ],
      },
    ]);
    const refusal = notDone(done);
    if (refusal !== null) return refusal;
    return json(200, { revision: body.revision + 1, step: { ...current, ...next } });
  });

  // The tour's settings. The same calls as a step's fields: 7, and the plan's read-back when due.
  app.patch("/api/v1/tours/:id/settings", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const body = await readChange(c.req.raw, "settings");
    if (body instanceof Response) return body;
    const tourId = c.req.param("id");
    if (!TOUR_ID.test(tourId)) return noSuchTour();
    const ws = auth.workspaceId;
    const row = await deps.db.first<TourCols & { revision: number; spotlights: number }>(
      `SELECT t.draft_version AS revision, ${TOUR_COLS}, EXISTS (SELECT 1 FROM step s WHERE s.tour_id = t.id AND s.spotlight IS NOT NULL) AS spotlights
         FROM tour t WHERE t.id = ? AND t.workspace_id = ?`,
      [tourId, ws],
    );
    if (row === null) return noSuchTour();
    if (row.revision !== body.revision) return changed();
    const refused = await planRefusal(deps, auth, true);
    if (refused !== null) return refused;
    const current = settingsOf(row);
    const parsed = parseTourSettings(applyChange(current, body.change, ["theme", "zoom", "cover", "end", "autoplay"]));
    if (!parsed.ok) return badField(parsed.error);
    const next = parsed.value;
    if (Object.hasOwn(body.change, "spotlight_dim") && next.spotlight_dim === null && row.spotlights === 1) {
      return badField("spotlight_dim: is required while a step of the tour has a spotlight");
    }
    const logo = logoOf(row);
    if (Object.hasOwn(body.change, "cover") && next.cover !== null && next.cover.logo !== null && next.cover.logo !== logo) {
      return badField(logo === null ? "cover.logo: must be null: the tour has no logo" : `cover.logo: must be null or ${logo}, the tour's own logo`);
    }
    if (same(next, current)) return json(200, { revision: row.revision, settings: current });
    const limited = await overLimit(deps, ws);
    if (limited !== null) return limited;
    const done = await guarded(deps, ws, tourId, [
      guard(ws, tourId, body.revision, deps.now()),
      {
        sql: "UPDATE tour SET spotlight_dim = ?, theme = ?, zoom = ?, cover = ?, cta = ?, end_card = ?, autoplay = ? WHERE id = ? AND workspace_id = ?",
        params: [next.spotlight_dim, JSON.stringify(next.theme), JSON.stringify(next.zoom), json01(next.cover), json01(next.cta), json01(next.end), JSON.stringify(next.autoplay), tourId, ws],
      },
    ]);
    const refusal = notDone(done);
    if (refusal !== null) return refusal;
    return json(200, { revision: body.revision + 1, settings: next });
  });

  // Reorder and remove a chapter's steps. 2 calls for the credential, 1 read, 1 for the plan, 1
  // for the limit, 1 batch, 1 look, 1 + 3 x CLOSED_REMOVED for closed replaces, 3 x CLEAR_PAGES
  // for the files, 1 read: 21, the plan's read-back when due, and the storage check after the answer.
  app.put("/api/v1/tours/:id/chapters/:chapter_id/steps", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const body = await readSteps(c.req.raw);
    if (body instanceof Response) return body;
    const tourId = c.req.param("id");
    const chapterId = c.req.param("chapter_id");
    if (!TOUR_ID.test(tourId)) return noSuchTour();
    const ws = auth.workspaceId;
    const rows = await deps.db.all<{ revision: number; c_id: string | null; s_id: string | null }>(
      `SELECT t.draft_version AS revision, c.id AS c_id, s.id AS s_id
         FROM tour t LEFT JOIN chapter c ON c.id = ? AND c.tour_id = t.id LEFT JOIN step s ON s.chapter_id = c.id AND s.tour_id = t.id
        WHERE t.id = ? AND t.workspace_id = ?
        ORDER BY s.position, s.id`,
      [chapterId, tourId, ws],
    );
    if (rows.length === 0) return noSuchTour();
    if (rows[0].revision !== body.revision) return changed();
    if (!CHAPTER_ID.test(chapterId) || rows[0].c_id === null) return noSuchChapter();
    const have = rows.flatMap((r) => (r.s_id === null ? [] : [r.s_id]));
    for (const stepId of body.steps) if (!have.includes(stepId)) return noSuchStep();
    const refused = await planRefusal(deps, auth, true);
    if (refused !== null) return refused;
    const keep = new Set(body.steps);
    const removed = have.filter((stepId) => !keep.has(stepId));
    const unchanged = removed.length === 0 && body.steps.every((stepId, i) => have[i] === stepId);

    if (!unchanged) {
      const limited = await overLimit(deps, ws);
      if (limited !== null) return limited;
      const now = deps.now();
      const owned = "tour_id IN (SELECT id FROM tour WHERE id = ? AND workspace_id = ?)";
      const gone = JSON.stringify(removed);
      const kept = JSON.stringify(body.steps);
      const stmts: Stmt[] = [guard(ws, tourId, body.revision, now)];
      if (removed.length > 0) {
        stmts.push(
          // A replace of this chapter still being uploaded may reuse a picture that goes now: it can never commit.
          { sql: "UPDATE upload SET closing_at = ? WHERE workspace_id = ? AND tour_id = ? AND closing_at IS NULL AND replaces_chapter_id = ?", params: [now, ws, tourId, chapterId] },
          // At the new version (the guard ran first), so a publish job of an older draft holds them; never a file another step uses.
          {
            sql: `INSERT OR IGNORE INTO replaced_object (tour_id, image_key, draft_version, created_at)
                  SELECT s.tour_id, s.image_key, t.draft_version, ? FROM step s JOIN tour t ON t.id = s.tour_id
                   WHERE s.tour_id = ? AND t.workspace_id = ? AND s.chapter_id = ? AND s.id IN (SELECT value FROM json_each(?))
                     AND NOT EXISTS (SELECT 1 FROM step k WHERE k.tour_id = s.tour_id AND k.image_key = s.image_key AND k.id NOT IN (SELECT value FROM json_each(?)))`,
            params: [now, tourId, ws, chapterId, gone, gone],
          },
          { sql: `DELETE FROM step WHERE id IN (SELECT value FROM json_each(?)) AND chapter_id = ? AND ${owned}`, params: [gone, chapterId, tourId, ws] },
        );
      }
      stmts.push({
        sql: `UPDATE step SET position = (SELECT CAST(j.key AS INTEGER) FROM json_each(?) j WHERE j.value = step.id)
               WHERE id IN (SELECT value FROM json_each(?)) AND chapter_id = ? AND ${owned}`,
        params: [kept, kept, chapterId, tourId, ws],
      });
      const refusal = notDone(await guarded(deps, ws, tourId, stmts));
      if (refusal !== null) return refusal;
      if (removed.length > 0) {
        // Housekeeping only: neither throws, and what is left is done by later requests.
        await removeClosedReplaces(deps, ws, tourId, [chapterId], CLOSED_REMOVED);
        for (let page = 0; page < CLEAR_PAGES; page++) {
          if ((await clearReplaced(deps, ws, tourId)) < REPLACED_FILES_PER_CALL) break;
        }
        // Removed pictures free room, which may arm the low storage mail again, after the answer.
        storageMailSoon(deps, ws);
      }
    }
    // The chapter as it is now; the revision is the one this request made (or, for a list that
    // changed nothing, the one it was sent with), never one a later change made meanwhile.
    const draft = await readDraft(deps, auth, tourId);
    const chapter = draft?.chapters.find((ch) => ch.id === chapterId);
    if (draft === null) return noSuchTour();
    if (chapter === undefined) return noSuchChapter();
    return json(200, { revision: unchanged ? body.revision : body.revision + 1, chapter });
  });

  // A copy of one step, right after it. 2 calls for the credential, 1 read, 1 for the plan, 1 for
  // the room, 1 for the limit, 1 batch (more on a database before migrations 0032, 0034 or 0039),
  // 1 look, 1 read: 9, and the plan's read-back when due; 2 more when the room went meanwhile.
  app.post("/api/v1/tours/:id/steps/:step_id/duplicate", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const body = await bodyObject(c.req.raw, DUPLICATE_BODY_BYTES, '{"revision": 3}');
    if (body instanceof Response) return body;
    for (const key of Object.keys(body)) if (key !== "revision") return apiError(400, "bad_request", "the body holds only revision");
    const revision = revisionOf(body);
    if (revision === null) return apiError(400, "bad_request", "revision must be the whole number GET /api/v1/tours/{id}/draft answered");
    const tourId = c.req.param("id");
    const stepId = c.req.param("step_id");
    if (!TOUR_ID.test(tourId)) return noSuchTour();
    const ws = auth.workspaceId;
    const row = await deps.db.first<{ revision: number; s_id: string | null; chapter_id: string | null; position: number | null; bytes: number | null; steps: number }>(
      `SELECT t.draft_version AS revision, s.id AS s_id, s.chapter_id, s.position, s.bytes, (SELECT count(*) FROM step k WHERE k.tour_id = t.id) AS steps
         FROM tour t LEFT JOIN step s ON s.id = ? AND s.tour_id = t.id
        WHERE t.id = ? AND t.workspace_id = ?`,
      [stepId, tourId, ws],
    );
    if (row === null) return noSuchTour();
    if (row.revision !== revision) return changed();
    if (!STEP_ID.test(stepId) || row.s_id === null || row.chapter_id === null || row.position === null) return noSuchStep();
    const refused = await planRefusal(deps, auth, true);
    if (refused !== null) return refused;
    if (row.steps >= MAX_PUBLISH_STEPS) return apiError(400, "too_many_steps", `the tour has ${MAX_PUBLISH_STEPS} steps, the most a tour can publish`);
    // The copy counts its picture's bytes as every step does (src/usage.ts): room for them first, as
    // a step upload needs, checked again inside the batch below.
    const bytes = row.bytes ?? 0;
    const full = async (): Promise<Response | null> => {
      const u = await usageOf(deps, ws);
      return u.allowance !== null && u.used + bytes > u.allowance ? storageFull(u, bytes, "copy") : null;
    };
    const noRoom = await full();
    if (noRoom !== null) return noRoom;
    const limited = await overLimit(deps, ws);
    if (limited !== null) return limited;
    const copyId = newId("st");
    const chapterId = row.chapter_id;
    const owned = "tour_id IN (SELECT id FROM tour WHERE id = ? AND workspace_id = ?)";
    const allowance = allowanceOfSqlFor(deps);
    // Fails NOT NULL, rolling the batch back, unless the workspace still has room for the copy.
    const roomSql = `UPDATE tour SET draft_version = CASE WHEN ${allowance} IS NULL OR ${USED_SQL} + ? <= ${allowance} THEN draft_version END WHERE id = ? AND workspace_id = ?`;
    const roomParams = [...allowanceParams(deps, ws), ws, bytes, ...allowanceParams(deps, ws), tourId, ws];
    const statements = (recorded: boolean, room: string): Stmt[] => [
      guard(ws, tourId, revision, deps.now()),
      { sql: room, params: roomParams },
      // Room right after the source: the steps after it in its chapter move one place on.
      { sql: `UPDATE step SET position = position + 1 WHERE chapter_id = ? AND position > ? AND ${owned}`, params: [chapterId, row.position, tourId, ws] },
      {
        sql: `INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, click_x, click_y, click_size, caption, spotlight, notes, card, advance, zoom, sha256)
              SELECT ?, s.tour_id, s.chapter_id, s.position + 1, s.image_key, s.image_type, s.width, s.height, s.bytes, s.click_x, s.click_y, s.click_size, s.caption, s.spotlight, s.notes, s.card, s.advance, s.zoom, s.sha256
                FROM step s JOIN tour t ON t.id = s.tour_id WHERE s.id = ? AND s.tour_id = ? AND t.workspace_id = ?`,
        params: [copyId, stepId, tourId, ws],
      },
      ...(recorded
        ? [{
            sql: `UPDATE step SET recorded_x = (SELECT r.recorded_x FROM step r WHERE r.id = ? AND r.tour_id = step.tour_id), recorded_y = (SELECT r.recorded_y FROM step r WHERE r.id = ? AND r.tour_id = step.tour_id)
                   WHERE id = ? AND ${owned}`,
            params: [stepId, stepId, copyId, tourId, ws],
          }]
        : []),
    ];
    const done = await beforeRecordedToo((recorded) => beforeBrandBytes(roomSql, (room) => guarded(deps, ws, tourId, statements(recorded, room))));
    if (done === "changed") {
      // The draft still at its revision: what failed was the room, taken since the check above.
      const now = await deps.db.first<{ v: number }>("SELECT draft_version AS v FROM tour WHERE id = ? AND workspace_id = ?", [tourId, ws]);
      if (now !== null && now.v === revision) {
        const noRoomNow = await full();
        if (noRoomNow !== null) return noRoomNow;
      }
      // Otherwise (the room is back, or the draft moved on) the answer is the one any change gets: tour_changed.
    }
    const refusal = notDone(done);
    if (refusal !== null) return refusal;
    const draft = await readDraft(deps, auth, tourId);
    if (draft === null) return noSuchTour();
    const chapter = draft.chapters.find((ch) => ch.id === chapterId);
    const step = chapter?.steps.find((s) => s.id === copyId);
    // Made, but a change made by someone else in the moment after it already removed it: the editor
    // is told the draft moved on, and reads it again, which shows the draft as it is.
    if (chapter === undefined || step === undefined) return changed();
    return json(201, { revision: revision + 1, step, chapter });
  });
}
