// The ideas board (Plan 22, part 1): ideas people suggest for the product, their votes, and the admin's
// review of them. The data, the rules and the API; the screens are part 2. No platform API.
//
// What holds for every route here:
// - The board exists only on an install whose settings switch it on (IDEAS_BOARD=on, config.ideasBoard). Without
//   it no route here is registered, so each answers exactly as any unknown address does (the app's own 404, or
//   421 on a host the install does not serve) and nothing is read or written. Other installs only show a link to
//   the board named by IDEAS_URL (config.ideasUrl), which the session's answer hands to the dashboard.
// - Every route lives on the app address (src/host-gate.ts), where the session cookie does.
// - Ideas belong to the whole install, not to a workspace. No answer ever names who posted an idea or who voted:
//   no account id, username, email address, workspace id or workspace name of anyone. An author sees their own
//   ideas through "mine" only, which is keyed by the session's own account and answers nothing of it.
// - Reading the public board needs no sign-in. With a session (one that may use the dashboard), each idea also
//   says whether that account voted for it; a session that waits for the site's terms reads as no session.
// - Posting, voting and "mine" take a session alone (requireAuth, so the anti-forgery header and the origin check
//   for a change, and the terms gate), counted per account: LIMITS_IDEAS (src/rate.ts).
// - The admin's routes take an admin's session alone (requireAuth with admin), and everyone else gets the one 404.
//   Every change an admin makes is one batch of the change and its one audit row, the row the batch's guard (as
//   src/admin-edit.ts): the write takes effect only while the idea still holds what was just read, and the row
//   records who (the admin's id and username), when, and the values before and after. Text values longer than an
//   audit row may hold (a title, a description, a decline reason) go to idea_change rows named by the audit row's
//   id, in the same batch (migration 0052). Nothing here deletes an idea; declining, hiding and merging change its
//   state only.
// - Text is stored as it was sent and answered as JSON strings: a title and a decline reason are one line with no
//   control, invisible or reordering character (src/workspace-name.ts, hasHidden); a description may also hold
//   line breaks (\n). The pages escape it when they show it.
import type { Hono } from "hono";
import { auditStatement, newAuditId } from "./audit.ts";
import { actorDetail, actorOf, type Actor } from "./admin-edit.ts";
import { newId, requireAuth } from "./auth.ts";
import { apiError, json, ownJsonBody } from "./http.ts";
import { isNotNullViolation, type Deps, type Stmt, type Value } from "./ports.ts";
import { LIMITS_IDEAS, accountKey, hitLimit } from "./rate.ts";
import { sessionHost } from "./sessions.ts";
import { hasHidden } from "./workspace-name.ts";

export { IDEAS_BOARD_UNUSABLE, IDEAS_URL_DEFAULT, IDEAS_URL_MAX, IDEAS_URL_UNUSABLE, ideasBoardSetting, ideasUrlSetting } from "./ideas-settings.ts";


/** Whether this install runs the board. */
export function ideasBoardOn(config: { ideasBoard?: true }): boolean {
  return config.ideasBoard === true;
}

// ---- The words ----

/** The areas an idea can be about, by code. */
export const IDEA_AREAS = ["windows_app", "dashboard", "tours", "images", "gifs", "other"] as const;
export type IdeaArea = (typeof IDEA_AREAS)[number];

/**
 * The areas' labels, for part 2's pages. Approved wording (the owner, 2026-12-18); the API answers codes only.
 */
export const IDEA_AREA_LABELS: Readonly<Record<IdeaArea, string>> = {
  windows_app: "Windows app",
  dashboard: "Dashboard",
  tours: "Tours",
  images: "Images",
  gifs: "GIFs",
  other: "Other",
};

/** Who may see an idea. */
export const IDEA_STATES = ["waiting", "public", "declined", "hidden", "merged"] as const;
export type IdeaState = (typeof IDEA_STATES)[number];

/** Where an idea is on the roadmap. */
export const IDEA_STATUSES = ["under_review", "planned", "in_progress", "shipped"] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];

/** The longest title, description and decline reason, in characters (UTF-16 code units, as a browser's maxlength counts). */
export const TITLE_MAX = 100;
export const BODY_MAX = 2000;
export const REASON_MAX = 300;
/** A version: digits and dots, starting and ending with a digit, no two dots together, at most VERSION_MAX characters. */
export const VERSION_MAX = 20;
const VERSION = /^[0-9]+(?:\.[0-9]+)*$/;

/** Ideas a page of a list holds, and the most pages a list goes to: a list never reaches past IDEAS_PAGE × IDEAS_MAX_PAGES ideas. */
export const IDEAS_PAGE = 25;
export const IDEAS_MAX_PAGES = 40;
/** The most of one's own ideas "mine" answers, newest first. Posting is 5 a day, so this is more than a month's. */
export const MINE_MAX = 200;
/** The most ideas the roadmap answers. */
export const ROADMAP_MAX = 300;
/** The longest body any request here reads, in bytes: a description of 2,000 characters written as \u escapes is 12,000. */
export const IDEAS_BODY_BYTES = 16_384;

/** The id of an idea: "idea_" and 24 lowercase hex characters. */
export const IDEA_ID = /^idea_[0-9a-f]{24}$/;
/** The path parameter of an idea's id, so "mine" and "roadmap" are never taken for one. */
const ID_PARAM = ":id{idea_[0-9a-f]{24}}";

// ---- Checking text ----

/**
 * Characters an idea's text refuses beyond the workspace name's hidden set (hasHidden, src/workspace-name.ts, which
 * is left as it is so existing names keep validating): the tag characters (U+E0000 to U+E007F), the variation
 * selectors U+FE00 to U+FE0D and U+E0100 to U+E01EF, the interlinear annotation characters (U+FFF9 to U+FFFB) and
 * the musical formatting characters that show as nothing (U+1D173 to U+1D17A). Text shown to everyone on the board
 * may hold nothing a reader cannot see. The text and emoji selectors (U+FE0E, U+FE0F) are kept apart: see
 * ideaTextHidden.
 */
const IDEA_HIDDEN_RANGES: readonly [number, number][] = [
  [0xe0000, 0xe007f],
  [0xfe00, 0xfe0d],
  [0xe0100, 0xe01ef],
  [0xfff9, 0xfffb],
  [0x1d173, 0x1d17a],
];

/** True for one character the board refuses wherever it stands: hasHidden's set, or IDEA_HIDDEN_RANGES. */
function boardHidden(ch: string): boolean {
  if (hasHidden(ch)) return true;
  const c = ch.codePointAt(0) as number;
  for (const [lo, hi] of IDEA_HIDDEN_RANGES) if (c >= lo && c <= hi) return true;
  return false;
}

/**
 * True when the text holds a character the board refuses. The text and emoji selectors (U+FE0E, U+FE0F), which a
 * keyboard writes by itself after an ordinary emoji ("❤️", "©️", "1️⃣"), are taken only directly after a visible
 * character: never first, never after white space, another selector or a refused character, never two in a row.
 * `lineBreaks`: a description, where a line break (\n) is taken too.
 */
export function ideaTextHidden(s: string, lineBreaks = false): boolean {
  let prev: string | null = null;
  for (const ch of s) {
    if (lineBreaks && ch === "\n") {
      // A line break, in a description only: white space, so no selector may follow it.
    } else if (ch === "\ufe0e" || ch === "\ufe0f") {
      if (prev === null || prev === "\ufe0e" || prev === "\ufe0f" || /\s/u.test(prev) || boardHidden(prev)) return true;
    } else if (boardHidden(ch)) {
      return true;
    }
    prev = ch;
  }
  return false;
}

/** True when the text shows nothing: only white space and the blank Braille pattern (U+2800). */
export function ideaTextBlank(s: string): boolean {
  return s.replace(/[\s\u2800]/gu, "") === "";
}

/** A title: text of 1 to TITLE_MAX characters, not blank, one line, nothing hidden. */
export function titleOk(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= TITLE_MAX && !ideaTextBlank(v) && !ideaTextHidden(v);
}

/** A description: text of 1 to BODY_MAX characters, not blank, nothing hidden but line breaks (\n). */
export function bodyOk(v: unknown): v is string {
  return typeof v === "string" && v.length >= 1 && v.length <= BODY_MAX && !ideaTextBlank(v) && !ideaTextHidden(v, true);
}

/** A decline reason as sent: null or "" for none; else one line of at most REASON_MAX characters, not blank, nothing hidden. Answers the reason to store, or undefined when it is not one. */
export function reasonOf(v: unknown): string | null | undefined {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.length > REASON_MAX || ideaTextBlank(v) || ideaTextHidden(v)) return undefined;
  return v;
}

/** A version as sent: null or "" for none; else digits and dots (VERSION). Answers the version to store, or undefined when it is not one. */
export function versionOf(v: unknown): string | null | undefined {
  if (v === null || v === "") return null;
  if (typeof v !== "string" || v.length > VERSION_MAX || !VERSION.test(v)) return undefined;
  return v;
}

const isArea = (v: unknown): v is IdeaArea => (IDEA_AREAS as readonly unknown[]).includes(v);
const isStatus = (v: unknown): v is IdeaStatus => (IDEA_STATUSES as readonly unknown[]).includes(v);
const isState = (v: unknown): v is IdeaState => (IDEA_STATES as readonly unknown[]).includes(v);

/** True when the object has exactly these keys. */
function exactly(body: Record<string, unknown>, keys: readonly string[]): boolean {
  const have = Object.keys(body);
  return have.length === keys.length && keys.every((k) => Object.hasOwn(body, k));
}

/** The version text the audit record takes for a version: VERSION's shape, or null (src/audit.ts holds the same rule). */
export function versionShapeOk(v: unknown): boolean {
  return v === null || (typeof v === "string" && v.length <= VERSION_MAX && VERSION.test(v));
}

// ---- Reading ----

/** One idea's row with its vote count (and, for a signed-in reader, whether that account voted). */
type Row = {
  id: string;
  title: string;
  body: string;
  area: IdeaArea;
  state: IdeaState;
  status: IdeaStatus;
  version: string | null;
  decline_reason: string | null;
  merged_into: string | null;
  created_at: number;
  updated_at: number;
  votes: number;
  voted?: number;
};

const COLUMNS = "i.id, i.title, i.body, i.area, i.state, i.status, i.version, i.decline_reason, i.merged_into, i.created_at, i.updated_at, (SELECT count(*) FROM idea_vote v WHERE v.idea_id = i.id) AS votes";
/** The same with whether the account (the statement's first parameter) voted. */
const COLUMNS_VOTED = `${COLUMNS}, EXISTS (SELECT 1 FROM idea_vote v WHERE v.idea_id = i.id AND v.user_id = ?) AS voted`;

/** A public idea as everyone reads it; `voted` only for a signed-in reader. Never its author. */
function publicView(r: Row, signedIn: boolean) {
  return { id: r.id, title: r.title, body: r.body, area: r.area, status: r.status, version: r.version, votes: r.votes, created_at: r.created_at, ...(signedIn ? { voted: r.voted === 1 } : {}) };
}

/** One's own idea: its state too, the decline reason only while declined, and where it was merged. Never the author: it is the reader. */
function mineView(r: Row) {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    area: r.area,
    state: r.state,
    status: r.status,
    version: r.version,
    votes: r.votes,
    created_at: r.created_at,
    decline_reason: r.state === "declined" ? r.decline_reason : null,
    merged_into: r.merged_into,
  };
}

/** An idea as the admin reads it: everything but its author, whom no answer names. */
function adminView(r: Row) {
  return {
    id: r.id,
    title: r.title,
    body: r.body,
    area: r.area,
    state: r.state,
    status: r.status,
    version: r.version,
    votes: r.votes,
    created_at: r.created_at,
    updated_at: r.updated_at,
    decline_reason: r.decline_reason,
    merged_into: r.merged_into,
  };
}

async function rowOf(deps: Deps, id: string): Promise<Row | null> {
  if (!IDEA_ID.test(id)) return null;
  return deps.db.first<Row>(`SELECT ${COLUMNS} FROM idea i WHERE i.id = ?`, [id]);
}

/** The account a public read is made for: the session's, when it may use the dashboard now; else nobody. Never refuses. */
async function readerOf(req: Request, deps: Deps): Promise<string | null> {
  const auth = await requireAuth(req, deps, { only: "session" });
  return auth instanceof Response ? null : (auth.session?.userId ?? null);
}

/** The order of two versions, part by part as numbers ("1.10" after "1.9"). */
export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? -1) - (y[i] ?? -1);
    if (d !== 0) return d;
  }
  return 0;
}

/** A page number from the query: absent is 1; else a whole number from 1 to IDEAS_MAX_PAGES written plainly. */
function pageOf(raw: string | undefined): number | null {
  if (raw === undefined) return 1;
  if (!/^[1-9][0-9]{0,2}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= IDEAS_MAX_PAGES ? n : null;
}

/** One page of rows (one more is read to know whether there is a next page). */
function pageOfRows<T>(rows: T[], page: number): { rows: T[]; next_page: number | null } {
  const more = rows.length > IDEAS_PAGE;
  return { rows: rows.slice(0, IDEAS_PAGE), next_page: more && page < IDEAS_MAX_PAGES ? page + 1 : null };
}

const notFound = () => json(404, { error: "not_found" });
const tooOften = (detail: string, retryAfterSeconds: number) => {
  const res = apiError(429, "rate_limited", detail);
  res.headers.set("retry-after", String(retryAfterSeconds));
  return res;
};

// ---- The roadmap ----

/** One group of the roadmap: the ideas planned or in progress for a version (or with none yet), or shipped in one. */
export type RoadmapGroup = { kind: "upcoming" | "shipped"; version: string | null; ideas: ReturnType<typeof publicView>[] };

/**
 * The public ideas on the roadmap, grouped: first those planned or in progress, by version from the lowest, then
 * those planned or in progress with no version yet; then those shipped, by version from the newest, and those
 * shipped with no version last. Ideas under review are not on it. Within a group, most votes first.
 */
export function roadmapOf(rows: Row[], signedIn: boolean): RoadmapGroup[] {
  const groups = new Map<string, RoadmapGroup>();
  for (const r of rows) {
    if (r.status === "under_review") continue;
    const kind = r.status === "shipped" ? "shipped" : "upcoming";
    const key = `${kind} ${r.version ?? ""}`;
    let g = groups.get(key);
    if (g === undefined) groups.set(key, (g = { kind, version: r.version, ideas: [] }));
    g.ideas.push(publicView(r, signedIn));
  }
  const rank = (g: RoadmapGroup) => (g.kind === "upcoming" ? (g.version === null ? 1 : 0) : g.version === null ? 3 : 2);
  return [...groups.values()].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r !== 0) return r;
    if (a.version === null || b.version === null) return 0;
    return a.kind === "upcoming" ? compareVersions(a.version, b.version) : compareVersions(b.version, a.version);
  });
}

// ---- The admin's changes ----

/** Why an admin's change is refused. */
export type IdeaRefusal = "not_found" | "bad_state" | "already_merged" | "same_idea" | "into_not_public";

/** How often a change is tried when another change of the same idea lands between its read and its write. */
const SET_TRIES = 3;

/** What one admin change writes. */
type Plan = { update: Stmt; audit: { event: Parameters<typeof auditStatement>[1]["event"]; detail: Record<string, number | string | null> }; texts?: { field: "title" | "body" | "decline_reason"; before: string | null; after: string | null }[]; after?: Stmt[] };

/** One admin change: the guarded update, then its audit row (the guard), then what follows it. Retried when the idea changed meanwhile. */
async function guarded(deps: Deps, make: (row: Row) => Plan | IdeaRefusal | "unchanged" | Promise<Plan | IdeaRefusal | "unchanged">, id: string, actor: Actor): Promise<{ ok: true; row: Row; changed: boolean } | { ok: false; refusal: IdeaRefusal }> {
  for (let attempt = 1; ; attempt++) {
    const row = await rowOf(deps, id);
    if (row === null) return { ok: false, refusal: "not_found" };
    const plan = await make(row);
    if (plan === "unchanged") return { ok: true, row, changed: false };
    if (typeof plan === "string") return { ok: false, refusal: plan };
    const auditId = newAuditId();
    const now = deps.now();
    const texts = plan.texts ?? [];
    try {
      await deps.db.batch([
        plan.update,
        auditStatement(deps, { event: plan.audit.event, userId: actor.id, subject: id, detail: { ...plan.audit.detail, ...actorDetail(actor, plan.audit.event) } }, { onlyAfterOneChange: true, id: auditId }),
        ...texts.map((t) => ({ sql: "INSERT INTO idea_change (audit_id, idea_id, field, before, after, at) VALUES (?, ?, ?, ?, ?, ?)", params: [auditId, id, t.field, t.before, t.after, now] as Value[] })),
        ...(plan.after ?? []),
      ]);
    } catch (err) {
      if (!isNotNullViolation(err) || attempt >= SET_TRIES) throw err;
      continue;
    }
    const after = await rowOf(deps, id);
    return { ok: true, row: after ?? row, changed: true };
  }
}

/** The update of an idea's columns, only while it still holds every value just read. */
function updateWhile(row: Row, set: Record<string, Value>, now: number): Stmt {
  const cols = Object.keys(set);
  return {
    sql: `UPDATE idea SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_at = ? WHERE id = ? AND title = ? AND body = ? AND area = ? AND state = ? AND status = ? AND version IS ? AND decline_reason IS ? AND merged_into IS ?`,
    params: [...cols.map((c) => set[c]!), now, row.id, row.title, row.body, row.area, row.state, row.status, row.version, row.decline_reason, row.merged_into],
  };
}

/** Approves a waiting or declined idea: public, its decline reason cleared (kept in idea_change). */
export function approveIdea(deps: Deps, id: string, actor: Actor) {
  return guarded(
    deps,
    (row) => {
      if (row.state === "public") return "unchanged";
      if (row.state !== "waiting" && row.state !== "declined") return "bad_state";
      return {
        update: updateWhile(row, { state: "public", decline_reason: null }, deps.now()),
        audit: { event: "idea_approved", detail: { state_before: row.state, state_after: "public", reason_cleared: row.decline_reason === null ? 0 : 1 } },
        texts: row.decline_reason === null ? [] : [{ field: "decline_reason", before: row.decline_reason, after: null }],
      };
    },
    id,
    actor,
  );
}

/** Declines a waiting idea, or changes a declined idea's reason: declined, with the reason (or none). */
export function declineIdea(deps: Deps, id: string, reason: string | null, actor: Actor) {
  return guarded(
    deps,
    (row) => {
      if (row.state !== "waiting" && row.state !== "declined") return "bad_state";
      if (row.state === "declined" && row.decline_reason === reason) return "unchanged";
      const changed = row.decline_reason !== reason;
      return {
        update: updateWhile(row, { state: "declined", decline_reason: reason }, deps.now()),
        audit: { event: "idea_declined", detail: { state_before: row.state, state_after: "declined", reason_changed: changed ? 1 : 0, reason: reason === null ? 0 : 1 } },
        texts: changed ? [{ field: "decline_reason", before: row.decline_reason, after: reason }] : [],
      };
    },
    id,
    actor,
  );
}

/** Hides a public idea (`hide` true), or shows a hidden one again. */
export function hideIdea(deps: Deps, id: string, hide: boolean, actor: Actor) {
  const from: IdeaState = hide ? "public" : "hidden";
  const to: IdeaState = hide ? "hidden" : "public";
  return guarded(
    deps,
    (row) => {
      if (row.state === to) return "unchanged";
      if (row.state !== from) return "bad_state";
      return { update: updateWhile(row, { state: to }, deps.now()), audit: { event: hide ? "idea_hidden" : "idea_unhidden", detail: { state_before: from, state_after: to } } };
    },
    id,
    actor,
  );
}

/** Changes an idea's title, description and area (any idea but a merged one). */
export function editIdea(deps: Deps, id: string, want: { title: string; body: string; area: IdeaArea }, actor: Actor) {
  return guarded(
    deps,
    (row) => {
      if (row.state === "merged") return "already_merged";
      if (row.title === want.title && row.body === want.body && row.area === want.area) return "unchanged";
      const texts: { field: "title" | "body"; before: string; after: string }[] = [];
      if (row.title !== want.title) texts.push({ field: "title", before: row.title, after: want.title });
      if (row.body !== want.body) texts.push({ field: "body", before: row.body, after: want.body });
      return {
        update: updateWhile(row, { title: want.title, body: want.body, area: want.area }, deps.now()),
        audit: { event: "idea_edited", detail: { area_before: row.area, area_after: want.area, title_changed: row.title !== want.title ? 1 : 0, body_changed: row.body !== want.body ? 1 : 0 } },
        texts,
      };
    },
    id,
    actor,
  );
}

/** Sets an idea's roadmap status and version (any idea but a merged one). */
export function setIdeaRoadmap(deps: Deps, id: string, want: { status: IdeaStatus; version: string | null }, actor: Actor) {
  return guarded(
    deps,
    (row) => {
      if (row.state === "merged") return "already_merged";
      if (row.status === want.status && row.version === want.version) return "unchanged";
      return {
        update: updateWhile(row, { status: want.status, version: want.version }, deps.now()),
        audit: { event: "idea_status_set", detail: { status_before: row.status, status_after: want.status, version_before: row.version, version_after: want.version } },
      };
    },
    id,
    actor,
  );
}

/**
 * Merges idea `id` (A) into `into` (B), which must be public: A becomes merged, pointing at B; A's votes move to B,
 * at most one per account (an account that voted for both keeps its one vote on B); ideas merged into A before now
 * point at B, so there is never a chain. Refused: A merged already, A and B the same, B not public. One batch: A's
 * change only while A still holds what was read, B is still public, and A's votes and the ideas merged into it are
 * still the counts read (so the audit row's counts are exact); its audit row as the guard; then the votes copied to
 * B, A's deleted, and the ideas merged into A pointed at B.
 */
export function mergeIdea(deps: Deps, id: string, into: string, actor: Actor): Promise<{ ok: true; row: Row; changed: boolean } | { ok: false; refusal: IdeaRefusal }> {
  if (id === into) return Promise.resolve({ ok: false, refusal: "same_idea" });
  return guarded(
    deps,
    async (row) => {
      if (row.state === "merged") return "already_merged";
      if (!IDEA_ID.test(into) || (await deps.db.first<{ id: string }>("SELECT id FROM idea WHERE id = ? AND state = 'public'", [into])) === null) return "into_not_public";
      const repointed = (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM idea WHERE merged_into = ?", [id]))?.n ?? 0;
      const now = deps.now();
      const update = updateWhile(row, { state: "merged", merged_into: into }, now);
      update.sql +=
        " AND EXISTS (SELECT 1 FROM idea b WHERE b.id = ? AND b.state = 'public') AND (SELECT count(*) FROM idea_vote v WHERE v.idea_id = idea.id) = ? AND (SELECT count(*) FROM idea m WHERE m.merged_into = idea.id) = ?";
      update.params = [...(update.params ?? []), into, row.votes, repointed];
      return {
        update,
        audit: { event: "idea_merged", detail: { state_before: row.state, state_after: "merged", into, votes_from_merged: row.votes, repointed } },
        after: [
          { sql: "INSERT INTO idea_vote (idea_id, user_id, at) SELECT ?, v.user_id, v.at FROM idea_vote v WHERE v.idea_id = ? ON CONFLICT (idea_id, user_id) DO NOTHING", params: [into, id] },
          { sql: "DELETE FROM idea_vote WHERE idea_id = ?", params: [id] },
          { sql: "UPDATE idea SET merged_into = ?, updated_at = ? WHERE merged_into = ? AND id <> ?", params: [into, now, id, id] },
        ],
      };
    },
    id,
    actor,
  );
}

// ---- The routes ----

const POST_BODY = 'the body must be JSON such as {"title": "...", "body": "...", "area": "dashboard"}: title 1 to 100 characters on one line, body 1 to 2000 characters, area one of windows_app, dashboard, tours, images, gifs or other, and nothing else';
const DECLINE_BODY = 'the body must be JSON such as {"reason": "..."}: reason null, or one line of at most 300 characters, and nothing else';
const MERGE_BODY = 'the body must be JSON such as {"into": "idea_..."}, naming the public idea to merge this one into, and nothing else';
const ROADMAP_BODY = 'the body must be JSON such as {"status": "planned", "version": "1.4"}: status one of under_review, planned, in_progress or shipped, version digits and dots of at most 20 characters, or null, and nothing else';
const EMPTY_BODY = "the body must be empty or {}";
const QUERY = "sort is votes or newest, status one of under_review, planned, in_progress or shipped, page a whole number from 1 to 40";

/** A refusal of an admin change as the API answers it. */
function refusalAnswer(refusal: IdeaRefusal): Response {
  switch (refusal) {
    case "not_found":
      return notFound();
    case "bad_state":
      return apiError(409, "bad_state", "this idea is not in a state this change applies to");
    case "already_merged":
      return apiError(409, "already_merged", "this idea was merged into another one and cannot change");
    case "same_idea":
      return apiError(409, "same_idea", "an idea cannot be merged into itself");
    case "into_not_public":
      return apiError(409, "into_not_public", "an idea can be merged only into a public idea");
  }
}

/** The admin of a request that passed requireAuth with admin. */
function adminIdOf(auth: { session?: { userId: string } }): string | null {
  return auth.session?.userId ?? null;
}

export function ideasRoutes(app: Hono, deps: Deps): void {
  // Only on an install that runs the board: without it, no route here exists.
  if (!ideasBoardOn(deps.config)) return;

  /**
   * GET /api/v1/ideas?sort=votes|newest&status=<status>&page=<n>: the public ideas, most votes first (or newest
   * first), of one roadmap status or all, IDEAS_PAGE a page up to IDEAS_MAX_PAGES. No sign-in; with one, `voted`.
   */
  app.get("/api/v1/ideas", async (c) => {
    const sort = c.req.query("sort") ?? "votes";
    const status = c.req.query("status");
    const page = pageOf(c.req.query("page"));
    if ((sort !== "votes" && sort !== "newest") || (status !== undefined && !isStatus(status)) || page === null) return apiError(400, "bad_request", QUERY);
    const reader = await readerOf(c.req.raw, deps);
    const order = sort === "votes" ? "votes DESC, i.created_at DESC, i.id DESC" : "i.created_at DESC, i.id DESC";
    const params: Value[] = [...(reader === null ? [] : [reader]), ...(status === undefined ? [] : [status]), IDEAS_PAGE + 1, (page - 1) * IDEAS_PAGE];
    const rows = await deps.db.all<Row>(`SELECT ${reader === null ? COLUMNS : COLUMNS_VOTED} FROM idea i WHERE i.state = 'public'${status === undefined ? "" : " AND i.status = ?"} ORDER BY ${order} LIMIT ? OFFSET ?`, params);
    const shown = pageOfRows(rows, page);
    return json(200, { ideas: shown.rows.map((r) => publicView(r, reader !== null)), next_page: shown.next_page });
  });

  /** GET /api/v1/ideas/roadmap: the public ideas planned, in progress or shipped, grouped by version (roadmapOf), at most ROADMAP_MAX. */
  app.get("/api/v1/ideas/roadmap", async (c) => {
    const reader = await readerOf(c.req.raw, deps);
    const rows = await deps.db.all<Row>(
      `SELECT ${reader === null ? COLUMNS : COLUMNS_VOTED} FROM idea i WHERE i.state = 'public' AND i.status IN ('planned', 'in_progress', 'shipped') ORDER BY votes DESC, i.created_at DESC, i.id DESC LIMIT ?`,
      [...(reader === null ? [] : [reader]), ROADMAP_MAX],
    );
    return json(200, { groups: roadmapOf(rows, reader !== null) });
  });

  /** GET /api/v1/ideas/mine: the session's own ideas, newest first, at most MINE_MAX, with their state. A session alone. */
  app.get("/api/v1/ideas/mine", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const rows = await deps.db.all<Row>(`SELECT ${COLUMNS} FROM idea i WHERE i.author_id = ? ORDER BY i.created_at DESC, i.id DESC LIMIT ?`, [auth.session.userId, MINE_MAX]);
    return json(200, { ideas: rows.map(mineView) });
  });

  /**
   * GET /api/v1/ideas/:id: one public idea; a merged idea's id answers where it was merged to ({id, merged_into}),
   * while that idea is public. Every other id (waiting, declined, hidden, unknown) is the one 404.
   */
  app.get(`/api/v1/ideas/${ID_PARAM}`, async (c) => {
    const id = c.req.param("id");
    const reader = await readerOf(c.req.raw, deps);
    const row = await deps.db.first<Row>(`SELECT ${reader === null ? COLUMNS : COLUMNS_VOTED} FROM idea i WHERE i.id = ?`, [...(reader === null ? [] : [reader]), id]);
    if (row === null) return notFound();
    if (row.state === "merged" && row.merged_into !== null) {
      const into = await deps.db.first<{ id: string }>("SELECT id FROM idea WHERE id = ? AND state = 'public'", [row.merged_into]);
      return into === null ? notFound() : json(200, { id: row.id, merged_into: into.id });
    }
    return row.state === "public" ? json(200, publicView(row, reader !== null)) : notFound();
  });

  /**
   * POST /api/v1/ideas {"title", "body", "area"}: a new idea of the session's account, waiting for review, with its
   * author's vote as its first. A session alone, counted per account (LIMITS_IDEAS.post, 5 a day) once its body
   * passes. 201 with the idea as "mine" shows it.
   */
  app.post("/api/v1/ideas", async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const body = await ownJsonBody(req, deps, POST_BODY, sessionHost, IDEAS_BODY_BYTES);
    if (body instanceof Response) return body;
    if (!exactly(body, ["title", "body", "area"])) return apiError(400, "bad_request", POST_BODY);
    if (!titleOk(body.title)) return apiError(400, "bad_title", "title must be 1 to 100 characters on one line, with no hidden characters");
    if (!bodyOk(body.body)) return apiError(400, "bad_body", "body must be 1 to 2000 characters, with no hidden characters but line breaks");
    if (!isArea(body.area)) return apiError(400, "bad_area", "area must be one of windows_app, dashboard, tours, images, gifs or other");
    const userId = auth.session.userId;
    const limit = await hitLimit(deps, LIMITS_IDEAS.post, await accountKey(userId));
    if (limit.over) return tooOften("this account posted the most ideas a day allows; try again tomorrow", limit.retryAfterSeconds);
    const id = newId("idea");
    const now = deps.now();
    await deps.db.batch([
      { sql: "INSERT INTO idea (id, title, body, area, state, status, author_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'waiting', 'under_review', ?, ?, ?)", params: [id, body.title, body.body, body.area, userId, now, now] },
      { sql: "INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, ?)", params: [id, userId, now] },
    ]);
    const row = await rowOf(deps, id);
    if (row === null) return notFound();
    return json(201, mineView(row));
  });

  /** PUT and DELETE /api/v1/ideas/:id/vote: the session's account votes for a public idea, or takes its vote back. Both idempotent; counted per account (LIMITS_IDEAS.vote). */
  const vote = (on: boolean) => async (c: { req: { raw: Request; param(name: string): string } }) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const id = c.req.param("id");
    const userId = auth.session.userId;
    // The refusal that changes nothing comes before the count, so it never uses it up.
    const exists = await deps.db.first<{ id: string }>("SELECT id FROM idea WHERE id = ? AND state = 'public'", [id]);
    if (exists === null) return notFound();
    const limit = await hitLimit(deps, LIMITS_IDEAS.vote, await accountKey(userId));
    if (limit.over) return tooOften("this account voted too often in the last hour; try again later", limit.retryAfterSeconds);
    const isPublic = "EXISTS (SELECT 1 FROM idea WHERE id = ? AND state = 'public')";
    if (on) await deps.db.run(`INSERT INTO idea_vote (idea_id, user_id, at) SELECT ?, ?, ? WHERE ${isPublic} ON CONFLICT (idea_id, user_id) DO NOTHING`, [id, userId, deps.now(), id]);
    else await deps.db.run(`DELETE FROM idea_vote WHERE idea_id = ? AND user_id = ? AND ${isPublic}`, [id, userId, id]);
    const row = await deps.db.first<Row>(`SELECT ${COLUMNS_VOTED} FROM idea i WHERE i.id = ? AND i.state = 'public'`, [userId, id]);
    return row === null ? notFound() : json(200, { id, voted: row.voted === 1, votes: row.votes });
  };
  app.put(`/api/v1/ideas/${ID_PARAM}/vote`, vote(true));
  app.delete(`/api/v1/ideas/${ID_PARAM}/vote`, vote(false));

  // ---- The admin's ----

  /**
   * GET /api/v1/admin/ideas?state=<state>&page=<n>: the ideas of one state (waiting unless asked), newest first,
   * IDEAS_PAGE a page, and how many ideas each state has.
   */
  app.get("/api/v1/admin/ideas", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const state = c.req.query("state") ?? "waiting";
    const page = pageOf(c.req.query("page"));
    if (!isState(state) || page === null) return apiError(400, "bad_request", "state is one of waiting, public, declined, hidden or merged, page a whole number from 1 to 40");
    const rows = await deps.db.all<Row>(`SELECT ${COLUMNS} FROM idea i WHERE i.state = ? ORDER BY i.created_at DESC, i.id DESC LIMIT ? OFFSET ?`, [state, IDEAS_PAGE + 1, (page - 1) * IDEAS_PAGE]);
    const counted = await deps.db.all<{ state: IdeaState; n: number }>("SELECT state, count(*) AS n FROM idea GROUP BY state");
    const counts = Object.fromEntries(IDEA_STATES.map((s) => [s, counted.find((r) => r.state === s)?.n ?? 0]));
    const shown = pageOfRows(rows, page);
    return json(200, { state, counts, ideas: shown.rows.map(adminView), next_page: shown.next_page });
  });

  /** The admin routes that change one idea: the admin, the idea's id, the body read; then the change and its answer. */
  const change = (read: (body: Record<string, unknown> | null) => unknown | Response, act: (id: string, ask: any, actor: Actor) => Promise<{ ok: true; row: Row; changed: boolean } | { ok: false; refusal: IdeaRefusal }>, needs: string) => async (c: { req: { raw: Request; param(name: string): string } }) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const adminId = adminIdOf(auth);
    if (adminId === null) return notFound();
    const id = c.req.param("id");
    let body: Record<string, unknown> | null = null;
    if (req.body !== null || (req.headers.get("content-type") ?? "") !== "") {
      const got = await ownJsonBody(req, deps, needs, sessionHost, IDEAS_BODY_BYTES);
      if (got instanceof Response) return got;
      body = got;
    }
    const ask = read(body);
    if (ask instanceof Response) return ask;
    if (!IDEA_ID.test(id)) return notFound();
    const done = await act(id, ask, await actorOf(deps, adminId));
    if (!done.ok) return refusalAnswer(done.refusal);
    return json(200, { idea: adminView(done.row), changed: done.changed });
  };
  const empty = (body: Record<string, unknown> | null) => (body === null || Object.keys(body).length === 0 ? null : apiError(400, "bad_request", EMPTY_BODY));

  app.post("/api/v1/admin/ideas/:id/approve", change(empty, (id, _ask, actor) => approveIdea(deps, id, actor), EMPTY_BODY));
  app.post("/api/v1/admin/ideas/:id/hide", change(empty, (id, _ask, actor) => hideIdea(deps, id, true, actor), EMPTY_BODY));
  app.post("/api/v1/admin/ideas/:id/unhide", change(empty, (id, _ask, actor) => hideIdea(deps, id, false, actor), EMPTY_BODY));
  app.post(
    "/api/v1/admin/ideas/:id/decline",
    change(
      (body) => {
        if (body === null || !exactly(body, ["reason"])) return apiError(400, "bad_request", DECLINE_BODY);
        const reason = reasonOf(body.reason);
        return reason === undefined ? apiError(400, "bad_reason", "reason must be null, or one line of at most 300 characters with no hidden characters") : { reason };
      },
      (id, ask: { reason: string | null }, actor) => declineIdea(deps, id, ask.reason, actor),
      DECLINE_BODY,
    ),
  );
  app.post(
    "/api/v1/admin/ideas/:id/merge",
    change(
      (body) => (body === null || !exactly(body, ["into"]) || typeof body.into !== "string" ? apiError(400, "bad_request", MERGE_BODY) : { into: body.into }),
      (id, ask: { into: string }, actor) => mergeIdea(deps, id, ask.into, actor),
      MERGE_BODY,
    ),
  );
  app.put(
    "/api/v1/admin/ideas/:id",
    change(
      (body) => {
        if (body === null || !exactly(body, ["title", "body", "area"])) return apiError(400, "bad_request", POST_BODY);
        if (!titleOk(body.title)) return apiError(400, "bad_title", "title must be 1 to 100 characters on one line, with no hidden characters");
        if (!bodyOk(body.body)) return apiError(400, "bad_body", "body must be 1 to 2000 characters, with no hidden characters but line breaks");
        if (!isArea(body.area)) return apiError(400, "bad_area", "area must be one of windows_app, dashboard, tours, images, gifs or other");
        return { title: body.title, body: body.body, area: body.area };
      },
      (id, ask: { title: string; body: string; area: IdeaArea }, actor) => editIdea(deps, id, ask, actor),
      POST_BODY,
    ),
  );
  app.put(
    "/api/v1/admin/ideas/:id/roadmap",
    change(
      (body) => {
        if (body === null || !exactly(body, ["status", "version"]) || !isStatus(body.status)) return apiError(400, "bad_request", ROADMAP_BODY);
        const version = versionOf(body.version);
        return version === undefined ? apiError(400, "bad_version", "version must be digits and dots of at most 20 characters, such as 1.4 or 0.2.10, or null") : { status: body.status, version };
      },
      (id, ask: { status: IdeaStatus; version: string | null }, actor) => setIdeaRoadmap(deps, id, ask, actor),
      ROADMAP_BODY,
    ),
  );
}
