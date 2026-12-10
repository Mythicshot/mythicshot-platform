// What the web editor shows of a tour's draft without changing it (Plan 18, card W1c):
//
//   GET /api/v1/tours/:id/changes  -> 200 {published, steps: {text, picture, card, pulse, spotlight, notes, settings, added, removed}, picture_bytes, order, chapters, tour: [...], previous, keeps}
//   GET /tours/:id/preview         -> 200 the draft in the real player, on the app address
//   GET /dash/preview.css          -> the preview's own bar
//
// The changes are the Publish dialog's list: the draft compared with the live version, worked out
// here so it is true across sessions and tabs. Both sides are the snapshot a publish builds (the
// draft through publish's own buildSnapshot, src/publish.ts, so links are checked and defaults
// filled exactly as a publish would), compared field by field from the database alone: no picture
// is ever read. A step is matched by its id, which a publish keeps; each step counts once in every
// kind of change it has: its card's or its notes' words (text), its card added, removed, or where it
// points and sits (card), its pulse, its spotlight, its notes other than their words, and its own
// settings (advance and zoom); a step only in the draft is added, one only in the live version
// removed. `order` says whether the steps both have come in another order; `chapters` whether a
// chapter both have was renamed; `tour` names each tour setting that differs, in the order of the
// editor's Tour tab. A chapter replaced from the app has steps of new ids, counted as added and
// removed. A tour never published answers published: false and nothing else. `keeps` says whether
// publishing now would keep the version live now for 30 days (src/kept.ts): a published tour whose draft
// differs from the live version, of a database with migration 0042, with no step marked as hiding
// something, and not a public tour of a site with PUBLIC_IMAGE_BASE; the Publish dialog's line shows
// only then. `previous` is the
// version kept for 30 days that GO BACK can put live again (src/kept.ts): {version, published_at,
// until}, or null when none is kept (always for a tour that is not published, and on a database
// before migration 0042).
//
// Pictures (card W3: the web editor replaces a step's picture, src/draft-picture.ts) are compared
// from what the server holds, never by reading them: a step both versions have shows a changed
// picture when its draft picture (key and confirmed hash) is not the one its live file was copied
// from (snapshot_object.source_key and source_sha256, migration 0040). A live file whose source is
// not known (put live before 0040, or moved by an access switch) counts as changed only when the
// draft picture is one the web editor made (its key's step number is 000, which no upload gives),
// so a tour published long ago does not list every picture. `picture_bytes` is what those steps'
// pictures weigh in the draft: what the publish will copy for them.
//
// The preview is the draft as a viewer will see it once published: the page src/page.ts serves at
// /t/<slug>, made by the same pageHtml from the same pageTour copy of the snapshot a publish would
// build now, with the tour's settings (cover and end cards, zoom, autoplay, backdrop), the
// workspace's brand colour in the place of the accent and the credit line as the public page has
// them, and the same player script and stylesheet, byte for byte. Its pictures are named by the
// app's own draft routes, which check the caller's workspace on every request and answer
// private, no-store (GET /api/v1/tours/:id/steps/:step_id/image and GET /api/v1/tours/:id/logo):
// the base is the tour's own API path, which the player takes with those two names only
// (src/player/main.ts, DRAFT_BASE). No storage or public address is ever written. Left out: the
// workspace's logo in the header and its own stamp (pictures of the tours address that this page
// may not load) and the trial stamp, which no workspace with the editor has (it needs a paid plan).
//
// Only the tour's owner may see it: a signed-in person's session (the editor opens it in a tab of its
// own), refused as every draft route refuses (401 without one, a token included; 403 while the terms
// wait), the same answer for another workspace's tour as for none (the tour pages' own not-found
// page), the paid-plan rule asked only of the caller's own tour. A workspace without a paid plan
// goes to the editor page, which says the editor comes with one. Every answer of its own is private,
// no-store and never indexed (x-robots-tag and the robots meta);
// it may not be framed, sends no referrer, and its policy allows the player's two files, the bar's
// stylesheet, the fonts and pictures of this tour's API path alone, and no connection at all.
import type { Hono } from "hono";
import { requireAuth, type Auth } from "./auth.ts";
import { withoutGrantToo } from "./billing-rules.ts";
import { beforeCreditLineToo, creditOf, creditSql } from "./credit.ts";
import { planRefusal } from "./draft.ts";
import { apiError, json } from "./http.ts";
import { originOf, normaliseHost } from "./hosts.ts";
import { NOT_FOUND_HTML, escapeHtml, pageHtml, pageTour, type PageTour } from "./page.ts";
import { PLAYER_CSS_PATH, PLAYER_JS_PATH } from "./player/assets.ts";
import type { Deps } from "./ports.ts";
import { beforeReuseToo, draftSnapshot, type Snapshot, type SnapshotStep } from "./publish.ts";
import { PREVIOUS_SQL, isBeforeKept, previousOf, type Previous } from "./kept.ts";
import { brandLevels } from "./brand-db.ts";
import { brandOf, brandSql } from "./workspace-brand.ts";

const TOUR_ID = /^tour_[0-9a-f]{24}$/;

export const PREVIEW_PATH = /^\/tours\/(tour_[0-9a-f]{24})\/preview$/;
export const PREVIEW_STYLE_PATH = "/dash/preview.css";

/** NEW, for the owner's yes: the preview's bar and its way back. */
export const PREVIEW_WORDS = { bar: "Preview of your draft", back: "Back to the editor" } as const;

/** The preview's bar, over the top of the page: fixed, so the player below lays out as on the public page. */
export const PREVIEW_CSS = `body { padding-top: 40px; }
.dp { min-height: calc(100vh - 40px); min-height: calc(100dvh - 40px); }
.ed-preview { position: fixed; top: 0; left: 0; right: 0; z-index: 2147483000; box-sizing: border-box; height: 40px; display: flex; align-items: center; justify-content: center; gap: 16px; padding: 0 16px; background: #1f2430; color: #ffffff; font: 600 13px/1.3 var(--font-sans, system-ui, sans-serif); }
.ed-preview a { color: #ffffff; text-underline-offset: 2px; }
.ed-preview a:focus-visible { outline: 2px solid #ffffff; outline-offset: 2px; border-radius: 4px; }
`;

/** Counts of the steps with each kind of change. */
export type StepCounts = { text: number; picture: number; card: number; pulse: number; spotlight: number; notes: number; settings: number; added: number; removed: number };
export type Changes = { published: boolean; steps: StepCounts; picture_bytes: number; order: boolean; chapters: boolean; tour: string[]; previous?: Previous | null; keeps?: boolean };

/** The tour settings `tour` may name, in the order of the editor's Tour tab. */
export const TOUR_SETTINGS = ["spotlight_dim", "theme.card_style", "theme.accent", "theme.hotspot", "theme.backdrop", "theme.progress_bar", "theme.spotlight_soft", "zoom", "cover", "cta", "end", "autoplay"] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Equal values, whatever the order of an object's keys. */
export function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]));
  }
  return a === b;
}

const none = (): StepCounts => ({ text: 0, picture: 0, card: 0, pulse: 0, spotlight: 0, notes: 0, settings: 0, added: 0, removed: 0 });

/** The kinds of change between one step's live and draft versions. */
export function stepKinds(d: SnapshotStep, l: SnapshotStep): Set<keyof StepCounts> {
  const out = new Set<keyof StepCounts>();
  const at = (c: SnapshotStep["click"]) => (c === null ? null : { x: c.x, y: c.y });
  if (!same(at(d.click), at(l.click))) out.add("pulse");
  if (!same(d.spotlight, l.spotlight)) out.add("spotlight");
  if ((d.card === null) !== (l.card === null)) out.add("card");
  else if (d.card !== null && l.card !== null) {
    if (d.card.title !== l.card.title || d.card.body !== l.card.body || d.card.next_label !== l.card.next_label) out.add("text");
    if (d.card.anchor !== l.card.anchor || d.card.placement !== l.card.placement || !same(d.card.point, l.card.point)) out.add("card");
  }
  if (d.notes.length !== l.notes.length) out.add("notes");
  else
    d.notes.forEach((n, i) => {
      const m = l.notes[i];
      if (!same({ ...n, text: "" }, { ...m, text: "" })) out.add("notes");
      if (n.text !== m.text) out.add("text");
    });
  if (d.advance !== l.advance || d.zoom !== l.zoom) out.add("settings");
  return out;
}

/** The tour settings that differ, by name (TOUR_SETTINGS). A cover's logo is compared by whether it has one: the live one is named by its live file. */
export function settingsChanged(d: Snapshot, l: Snapshot): string[] {
  const out: string[] = [];
  const cover = (c: Snapshot["cover"]) => (c === null ? null : { title: c.title, body: c.body, button: c.button, logo: c.logo !== null });
  for (const name of TOUR_SETTINGS) {
    let changed: boolean;
    if (name.startsWith("theme.")) {
      const k = name.slice(6) as keyof Snapshot["theme"];
      changed = !same(d.theme?.[k], l.theme?.[k]);
    } else if (name === "cover") changed = !same(cover(d.cover), cover(l.cover));
    else changed = !same(d[name as keyof Snapshot], l[name as keyof Snapshot]);
    if (changed) out.push(name);
  }
  return out;
}

/** A draft picture the web editor made: its key's step number is 000, which no upload gives (src/draft-picture.ts). */
export const isEditorPicture = (key: string) => /\/step-000\.(?:png|jpg)$/.test(key);

/** One draft step's picture as the server holds it, and where one live file came from. */
export type DraftPicture = { id: string; image_key: string; sha256: string | null; bytes: number };
export type LiveSource = { image_key: string; source_key: string | null; source_sha256: string | null };

/**
 * The steps both versions have whose picture changed, and what their draft pictures weigh: a step's
 * draft key and hash are not those its live file was copied from; for a live file whose source is not
 * known, only a picture the web editor made counts.
 */
export function picturesChanged(live: Snapshot, pictures: readonly DraftPicture[], sources: readonly LiveSource[]): { steps: number; bytes: number } {
  const liveImage = new Map(live.chapters.flatMap((c) => c.steps.map((s) => [s.id, s.image] as const)));
  const from = new Map(sources.map((o) => [o.image_key, o]));
  let steps = 0;
  let bytes = 0;
  // A file two steps share is copied once per step, but weighs what it weighs once.
  const counted = new Set<string>();
  for (const p of pictures) {
    const image = liveImage.get(p.id);
    if (image === undefined) continue;
    const src = from.get(image);
    const changed = src === undefined || src.source_key === null || src.source_sha256 === null ? isEditorPicture(p.image_key) : src.source_key !== p.image_key || src.source_sha256 !== p.sha256;
    if (changed) {
      steps++;
      if (!counted.has(p.image_key)) bytes += p.bytes;
      counted.add(p.image_key);
    }
  }
  return { steps, bytes };
}

/** The draft's snapshot (null for a tour with no step) against the live one. */
export function compare(draft: { snapshot: Snapshot; chapterIds: Map<string, string> } | null, live: Snapshot): Changes {
  const steps = none();
  const liveSteps = live.chapters.flatMap((c) => c.steps);
  const draftSteps = draft === null ? [] : draft.snapshot.chapters.flatMap((c) => c.steps);
  const liveById = new Map(liveSteps.map((s) => [s.id, s]));
  const draftIds = new Set(draftSteps.map((s) => s.id));
  for (const s of draftSteps) {
    const l = liveById.get(s.id);
    if (l === undefined) steps.added++;
    else for (const k of stepKinds(s, l)) steps[k]++;
  }
  for (const s of liveSteps) if (!draftIds.has(s.id)) steps.removed++;
  const both = (list: SnapshotStep[], other: Set<string>) => list.map((s) => s.id).filter((id) => other.has(id));
  const order = !same(both(draftSteps, new Set(liveById.keys())), both(liveSteps, draftIds));
  const titles = new Map(live.chapters.map((c) => [c.id, c.title]));
  const chapters = draft !== null && draft.snapshot.chapters.some((c) => titles.has(c.id) && titles.get(c.id) !== c.title);
  return { published: true, steps, picture_bytes: 0, order, chapters, tour: draft === null ? [] : settingsChanged(draft.snapshot, live) };
}

/** A stored live snapshot, or null when it cannot be read (then nothing is listed). */
function liveOf(data: string): Snapshot | null {
  try {
    const s = JSON.parse(data) as unknown;
    if (!isObj(s) || !Array.isArray(s.chapters) || !isObj(s.theme)) return null;
    for (const c of s.chapters as unknown[]) if (!isObj(c) || !Array.isArray(c.steps) || (c.steps as unknown[]).some((x) => !isObj(x) || !Array.isArray((x as Record<string, unknown>).notes))) return null;
    return s as unknown as Snapshot;
  } catch {
    return null;
  }
}

// ---- The preview page ----

/** The answers' shared headers: never kept by any cache, never indexed, never framed, no referrer, a browsing context of its own as the dashboard's pages have. */
const PRIVATE = {
  "cache-control": "private, no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
} as const;

/**
 * The preview's policy: the player's two files and the bar's stylesheet, the fonts, and pictures
 * from this tour's own API path only (its draft pictures and logo); no connection, no frame, no
 * form, no base. With the app's origin known from the configuration, each source is that origin's
 * exact path; else 'self'.
 */
export function previewCsp(config: { hosts?: { app: string } | null; siteHost?: string | null }, tourId: string | null): string {
  const site = config.hosts ? config.hosts.app : typeof config.siteHost === "string" ? normaliseHost(config.siteHost) : null;
  const o = site === null ? "" : originOf(site);
  const self = (path: string) => (site === null ? "'self'" : `${o}${path}`);
  const img = tourId === null ? "'none'" : self(`/api/v1/tours/${tourId}/`);
  const style = site === null ? "'self'" : `${o}${PLAYER_CSS_PATH} ${o}${PREVIEW_STYLE_PATH}`;
  return `default-src 'none'; img-src ${img}; style-src ${style}; font-src ${self("/fonts/")}; script-src ${self(PLAYER_JS_PATH)}; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** The draft's page data: the snapshot's public copy, its pictures named by the draft routes (relative to the tour's API path). */
export function previewTour(snapshot: Snapshot): PageTour {
  const named: Snapshot = {
    ...snapshot,
    cover: snapshot.cover === null ? null : { ...snapshot.cover, logo: snapshot.cover.logo === null ? null : "logo" },
    chapters: snapshot.chapters.map((c) => ({ ...c, steps: c.steps.map((s) => ({ ...s, image: `steps/${s.id}/image` })) })),
  };
  return pageTour(named);
}

/** The preview's document: the public page's, with the robots meta, the bar's stylesheet and the bar. */
export function previewHtml(tour: PageTour, tourId: string, line: boolean): string {
  const head = `<meta name="robots" content="noindex, nofollow">\n<link rel="stylesheet" href="${PREVIEW_STYLE_PATH}">\n`;
  const bar = `<div class="ed-preview" role="region" aria-label="${escapeHtml(PREVIEW_WORDS.bar)}"><span>${escapeHtml(PREVIEW_WORDS.bar)}</span><a href="/tours/${tourId}/edit">${escapeHtml(PREVIEW_WORDS.back)}</a></div>\n`;
  return pageHtml(tour, `/api/v1/tours/${tourId}`, { head, afterMain: bar }, { line, stamp: false }, null);
}

export function draftViewRoutes(app: Hono, deps: Deps): void {
  // The list of changes. 2 calls for the credential, 1 read, 1 for the plan, 1 for the draft: 5.
  app.get("/api/v1/tours/:id/changes", async (c) => {
    const auth = await requireAuth(c.req.raw, deps);
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!TOUR_ID.test(id)) return apiError(404, "not_found", "no such tour");
    // With the kept previous version (src/kept.ts) in the same read; on a database before migration 0042, one read more without it.
    const read = (kept: boolean) =>
      deps.db.first<{ status: string; data: string | null; previous: string | null; keeps: number; public: number }>(
        `SELECT t.status, s.data, t.access = 'public' AS public, ${kept ? PREVIOUS_SQL : "NULL"} AS previous,
                ${kept ? "(t.draft_version IS NOT s.draft_version AND NOT EXISTS (SELECT 1 FROM publish_forget f WHERE f.tour_id = t.id) AND NOT (t.access = 'public' AND ? = 1))" : "0"} AS keeps
           FROM tour t LEFT JOIN snapshot s ON s.tour_id = t.id WHERE t.id = ? AND t.workspace_id = ?`,
        kept ? [deps.now(), deps.config.publicImageBase !== "" ? 1 : 0, id, auth.workspaceId] : [id, auth.workspaceId],
      );
    let row: Awaited<ReturnType<typeof read>>;
    try {
      row = await read(true);
    } catch (err) {
      if (!isBeforeKept(err)) throw err;
      row = await read(false);
    }
    if (row === null) return apiError(404, "not_found", "no such tour");
    const refused = await planRefusal(deps, auth, false);
    if (refused !== null) return refused;
    if (row.status !== "published" || row.data === null) return json(200, { published: false, steps: none(), picture_bytes: 0, order: false, chapters: false, tour: [], previous: null, keeps: false } satisfies Changes);
    // On a site with PUBLIC_IMAGE_BASE a public tour has nothing to go back to (housekeeping removes what is left of one).
    const previous = deps.config.publicImageBase !== "" && row.public === 1 ? null : previousOf(row.previous);
    const keeps = row.keeps === 1;
    const live = liveOf(row.data);
    if (live === null) return json(200, { published: true, steps: none(), picture_bytes: 0, order: false, chapters: false, tour: [], previous, keeps } satisfies Changes);
    const out = compare(await draftSnapshot(deps, auth, id), live);
    const pics = picturesChanged(live, ...(await picturesOf(deps, auth, id)));
    return json(200, { ...out, steps: { ...out.steps, picture: pics.steps }, picture_bytes: pics.bytes, previous, keeps } satisfies Changes);
  });

  app.get(PREVIEW_STYLE_PATH, () => new Response(PREVIEW_CSS, { status: 200, headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } }));

  // The preview. 2 calls for the credential, 1 read (the tour, the workspace's credit line and
  // brand colour), 1 for the plan, 1 for the draft: 5, more only on a database before the credit
  // line's or the brand's migrations.
  const notFound = () => new Response(NOT_FOUND_HTML, { status: 404, headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": previewCsp(deps.config, null) } });
  const sendTo = (location: string) => new Response(null, { status: 302, headers: { ...PRIVATE, location } });
  app.get("/tours/:id/preview", async (c) => {
    // A signed-in person's session alone, which counts on the app address only: a token, no
    // credential, the terms waiting and every other refusal answer exactly as the draft routes do.
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!PREVIEW_PATH.test(new URL(c.req.url).pathname)) return notFound();
    const row = await readTourOf(deps, auth, id);
    if (row === null) return notFound();
    if ((await planRefusal(deps, auth, false)) !== null) return sendTo(`/tours/${id}/edit`);
    const draft = await draftSnapshot(deps, auth, id);
    if (draft === null) return notFound();
    let tour = previewTour(draft.snapshot);
    // The workspace's one colour in the place of the accent, as its public page shows it (brandedTour).
    const brand = brandOf(row.brand);
    if (brand !== null && brand.colour !== null) tour = { ...tour, theme: { ...tour.theme, accent: brand.colour } };
    const html = previewHtml(tour, id, creditOf(deps.config, row.credit).line);
    return new Response(html, { status: 200, headers: { ...PRIVATE, "content-type": "text/html; charset=utf-8", "content-security-policy": previewCsp(deps.config, id) } });
  });
}

/**
 * The draft's step pictures and where the live files came from, for a tour of this workspace: two
 * calls. On a database migration 0040 has not reached no source is known.
 */
async function picturesOf(deps: Deps, auth: Auth, tourId: string): Promise<[DraftPicture[], LiveSource[]]> {
  const pictures = await deps.db.all<DraftPicture>(
    "SELECT s.id, s.image_key, s.sha256, s.bytes FROM step s JOIN tour t ON t.id = s.tour_id WHERE s.tour_id = ? AND t.workspace_id = ?",
    [tourId, auth.workspaceId],
  );
  const read = (known: boolean) =>
    deps.db.all<LiveSource>(
      `SELECT o.image_key, ${known ? "o.source_key, o.source_sha256" : "NULL AS source_key, NULL AS source_sha256"} FROM snapshot_object o JOIN tour t ON t.id = o.tour_id WHERE o.tour_id = ? AND t.workspace_id = ?`,
      [tourId, auth.workspaceId],
    );
  return [pictures, await beforeReuseToo(() => read(true), () => read(false))];
}

/** The tour's row, with its workspace's credit line switch and brand, in one read; null for a tour not of this workspace. */
async function readTourOf(deps: Deps, auth: Auth, tourId: string): Promise<{ credit: unknown; brand: unknown } | null> {
  const read = (column: boolean, level: Parameters<typeof brandSql>[2]) =>
    // A plan the admin gave is read too (its clauses marked): on a database before migration 0050, without it (withoutGrantToo).
    withoutGrantToo(`SELECT ${creditSql(deps.config, "t.workspace_id", column, { now: deps.now(), withEnd: true })} AS credit, ${brandSql(deps.config, "t.workspace_id", level, { now: deps.now(), withEnd: true })} AS brand FROM tour t WHERE t.id = ? AND t.workspace_id = ?`, (sql) =>
        deps.db.first<{ credit: unknown; brand: unknown }>(sql, [tourId, auth.workspaceId]),
      );
  return beforeCreditLineToo(
    () => brandLevels((level) => read(true, level)),
    () => read(false, false),
  );
}
