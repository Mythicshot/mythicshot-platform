// What one account costs in the database: fills fresh test databases with made-up accounts at
// several sizes and measures them, to tell whether 50,000 accounts fit the 10 GB a single
// database on the Workers target may hold. Run with `npm run measure:db` (or node
// scripts/measure-db.ts --help for the options).
//
// Each database is a new SQLite file in a new folder under the system's temp folder, migrated by
// the app's own runner (src/node/migrate.ts) through the app's own adapter (src/node/db.ts),
// exactly as the Node target does at start-up. No real database or settings file is read, and
// nothing goes over the network: no mail, no payment provider, no Cloudflare.
//
// The rows are written directly, in transactions, in the shapes the app's own code writes them
// (each builder below names the code it follows), because going through the routes would take
// hours for 10,000 accounts. Where the app has a pure builder it is used as it is: the audit
// statement (src/audit.ts), the workspace statement (src/billing-rules.ts), the manifest check
// (src/manifest.ts, every chapter's manifest passes it), the published snapshot (src/publish.ts),
// the parts of a shared item (src/media.ts) and a session's label (src/sessions.ts). Every row
// also passes the schema's own checks and triggers, which are strict.
//
// The accounts follow a profile (scripts/measure-db-model.ts): ASSUMPTIONS, not measurements of
// real customers. The numbers are as good as the profile.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { StatementSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { RESTRICTED_STUB } from "../src/access.ts";
import { auditStatement, type AuditEntry } from "../src/audit.ts";
import { newWorkspaceStatement, type BillingSettings } from "../src/billing-rules.ts";
import { parseManifest, type Manifest, type Note } from "../src/manifest.ts";
import { PART_BYTES, partsOf } from "../src/media.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { buildSnapshot, type DraftRow } from "../src/publish.ts";
import { LIMITS_BILLING, LIMITS_CONNECT, LIMITS_MEDIA, LIMITS_SIGNIN, LIMITS_VIEWER, SITE_KEY, SITE_QUIET_KEY, hit } from "../src/rate.ts";
import { SESSION_MS, sessionLabel } from "../src/sessions.ts";
import {
  D1_LIMIT_BYTES,
  HEAVY_DEFAULT_SIZES,
  SITE_DEFAULTS,
  TABLE_PLAN,
  TARGET_WORKSPACES,
  USAGE,
  bytesAt,
  fmtBytes,
  fmtInt,
  fmtPct,
  hash32,
  makeRng,
  marginal,
  mdTable,
  monthsHeld,
  parseArgs,
  perWorkspace,
  project,
  rowsAt,
  shareOf,
  sizesFor,
  textTable,
  workspacesThatFit,
  type Options,
  type Profile,
  type Rng,
  type SiteProfile,
} from "./measure-db-model.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const DAY = 86_400_000;
const MONTH = 30 * DAY;
/** The moment every database is counted at: fixed, so two runs write the same times. */
export const NOW = Date.UTC(2026, 10, 1);
/** Months shown for the tables that grow with time. */
const SHOWN_MONTHS = [12, 36];

/** A site with billing switched on, so workspaces are written as the billing build writes them. Never used to reach anything. */
const BILLING_ON = { apiKey: "", webhookSecret: "", priceId: "", publishableKey: "" } as unknown as BillingSettings;

// ---------------------------------------------------------------------------------------------
// Seeded randomness for the app's own builders. buildSnapshot draws its picture keys from
// crypto.getRandomValues; while a fill runs, that draws from the workspace's seeded generator,
// so two runs give the same keys. Restored as soon as the call returns.

function withSeededRandom<T>(rng: Rng, fn: () => T): T {
  const c = globalThis.crypto as unknown as { getRandomValues: unknown };
  const had = Object.prototype.hasOwnProperty.call(c, "getRandomValues");
  const original = c.getRandomValues;
  Object.defineProperty(c, "getRandomValues", {
    configurable: true,
    writable: true,
    value: <A extends ArrayBufferView | null>(array: A): A => {
      if (array !== null) {
        const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(rng.next() * 256);
      }
      return array;
    },
  });
  try {
    return fn();
  } finally {
    if (had) Object.defineProperty(c, "getRandomValues", { configurable: true, writable: true, value: original });
    else delete (c as { getRandomValues?: unknown }).getRandomValues;
  }
}

// ---------------------------------------------------------------------------------------------
// The writer: cached statements, row counts per table, split into rows made by what the account
// keeps and rows made by time (for the projection to other months).

export type RowCount = { fixed: number; time: number };

export class Filler {
  readonly db: NodeDb;
  readonly rows = new Map<string, RowCount>();
  private readonly stmts = new Map<string, StatementSync>();

  constructor(db: NodeDb) {
    this.db = db;
  }

  /** Writes one row of `table`; `time` marks a row made by time (an audit line, a notice). */
  put(table: string, sql: string, params: (string | number | null)[], time = false): void {
    let s = this.stmts.get(sql);
    if (s === undefined) {
      s = this.db.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    s.run(...params);
    const c = this.rows.get(table) ?? { fixed: 0, time: 0 };
    if (time) c.time++;
    else c.fixed++;
    this.rows.set(table, c);
  }
}

// ---------------------------------------------------------------------------------------------
// Builders, one per kind of thing an account has. Each says which code of the app writes it.

const ids = {
  of: (rng: Rng, prefix: string) => `${prefix}_${rng.hex(24)}`,
  hash: (rng: Rng) => rng.hex(64),
};
const emailOf = (rng: Rng, kind: string) => `${kind}-${rng.b32(8)}@example.test`;
const timeIn = (rng: Rng, from: number, to: number) => Math.floor(from + rng.next() * Math.max(1, to - from));
/** A percentage as the desktop app's manifest might hold it: two decimals (an assumption). */
const pct = (rng: Rng, lo = 2, hi = 98) => Math.round((lo + rng.next() * (hi - lo)) * 100) / 100;
const COLOURS = ["#5dcaa5", "#ff6b6b", "#ffd166", "#118ab2", "#ffffff", "#222222"];
const SCREENS: [number, number][] = [[1920, 1080], [1440, 900], [2560, 1440], [1280, 720], [1536, 864]];

function makeNote(rng: Rng, p: Profile): Note {
  const text = rng.words(Math.min(500, rng.around(p.noteChars)));
  if (rng.chance(0.5)) return { kind: "text", x: pct(rng), y: pct(rng), text, size: rng.pick([2.5, 3, 3.5, 4]), color: rng.pick(COLOURS) };
  const x = pct(rng, 2, 60);
  const y = pct(rng, 2, 60);
  return { kind: "bubble", x, y, w: pct(rng, 10, 35), h: pct(rng, 5, 30), tail: { x: pct(rng), y: pct(rng) }, text, size: rng.pick([2.5, 3, 3.5]), color: rng.pick(COLOURS), fill: rng.pick(COLOURS) };
}

/** One upload's manifest, as the desktop app sends it; checked by the app's own parseManifest. */
export function makeManifest(rng: Rng, p: Profile, title: string, steps: number, first: boolean): Manifest {
  const [w, h] = rng.pick(SCREENS);
  const ext = rng.chance(0.8) ? "png" : "jpg";
  const withLogo = first && rng.chance(p.logoShare);
  const spotlights = rng.chance(Math.min(1, p.spotlightShare * 1.5));
  const raw = {
    version: 3,
    generator: "measure-db 1.0",
    title,
    spotlight_dim: spotlights ? rng.int(30, 80) : null,
    theme: { card_style: rng.pick(["dark", "light", "compact", "auto"]), accent: rng.pick(COLOURS), hotspot: rng.pick(["pulse", "dot", "none"]), progress_bar: rng.chance(0.7), backdrop: "auto", spotlight_soft: true },
    zoom: { enabled: rng.chance(0.6), percent: rng.int(105, 140) },
    cover: first && rng.chance(p.coverShare) ? { title: rng.words(rng.around(30)), body: rng.words(rng.around(100)), button: "Start", logo: withLogo ? `logo.${ext}` : null } : null,
    cta: first && rng.chance(p.ctaShare) ? { label: rng.words(rng.around(12)).slice(0, 24), url: `https://example.test/${rng.b32(8)}` } : null,
    end: first && rng.chance(p.endShare) ? { text: rng.words(rng.around(80)), primary: { label: "Book a demo", url: `https://example.test/${rng.b32(10)}` }, secondary: rng.chance(0.4) ? { label: "Docs", url: `https://example.test/docs/${rng.b32(6)}` } : null, replay: true } : null,
    autoplay: { enabled: rng.chance(0.2), seconds: rng.int(3, 8) },
    steps: Array.from({ length: steps }, (_, i) => {
      const click = rng.chance(p.clickShare) ? { x: pct(rng), y: pct(rng) } : null;
      const notes = Array.from({ length: Math.min(20, rng.count(p.notesPerStep)) }, () => makeNote(rng, p));
      const hasCard = rng.chance(p.cardShare);
      const sx = pct(rng, 0, 60);
      const sy = pct(rng, 0, 60);
      return {
        image: `step-${String(i + 1).padStart(3, "0")}.${ext}`,
        width: w,
        height: h,
        bytes: Math.min(2_000_000, rng.around(ext === "png" ? 350_000 : 180_000)),
        click,
        t_ms: i * rng.int(800, 4000),
        spotlight: spotlights && rng.chance(p.spotlightShare) ? { x: sx, y: sy, w: pct(rng, 5, 39), h: pct(rng, 5, 39) } : null,
        notes,
        card: hasCard
          ? { title: rng.words(rng.around(25)).slice(0, 80), body: rng.words(Math.min(300, rng.around(p.cardBodyChars))), next_label: "Next", anchor: click === null ? "none" : "hotspot", point: null, placement: rng.pick(["auto", "top", "bottom", "left", "right"]) }
          : null,
        advance: click === null ? "anywhere" : "hotspot",
        zoom: rng.chance(0.2) ? rng.chance(0.5) : null,
      };
    }),
  };
  const parsed = parseManifest(raw);
  if (!parsed.ok) throw new Error(`measure-db: a made-up manifest was refused: ${parsed.error}`);
  return parsed.manifest;
}

const json01 = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v));

type Ctx = { months: number; start: number; terms: { id: string; at: number }[]; deps: Deps };

/** The audit row as src/audit.ts writes it, at `at`, with a seeded id in place of its random one. */
function audit(f: Filler, rng: Rng, ctx: Ctx, at: number, e: AuditEntry, time: boolean): void {
  const s = auditStatement({ ...ctx.deps, now: () => at }, e);
  const params = [...(s.params ?? [])];
  params[0] = ids.of(rng, "aud");
  f.put("audit", s.sql, params, time);
}

/** Times spread over the months of use: `perMonth` a month on average. */
function overMonths(rng: Rng, ctx: Ctx, perMonth: number, from = ctx.start): number[] {
  const n = rng.count(perMonth * ((NOW - from) / MONTH));
  return Array.from({ length: n }, () => timeIn(rng, from, NOW)).sort((a, b) => a - b);
}

/** Of a swept table: how much of its window the months of use fill, from 0 to 1. */
function windowFill(table: string, ctx: Ctx): number {
  const days = TABLE_PLAN[table].windowDays ?? 0;
  return Math.min(1, (ctx.months * 30) / days);
}

/** Viewer codes and sessions for one kind of restricted thing (src/viewers.ts, both scopes). */
function viewerSignIns(f: Filler, rng: Rng, ctx: Ctx, perMonth: number, targets: { target: string; emails: string[] }[], scope: "tour" | "media"): void {
  if (targets.length === 0 || !(perMonth > 0)) return;
  const [codeTable, sessionTable, codePrefix, sessionPrefix, targetColumn] =
    scope === "tour" ? (["viewer_code", "viewer_session", "vco", "vse", "slug"] as const) : (["media_viewer_code", "media_viewer_session", "vcm", "vsm", "path"] as const);
  // Every sign-in over the months leaves its two audit lines (viewer_link_sent, viewer_signin).
  for (const at of overMonths(rng, ctx, perMonth)) {
    audit(f, rng, ctx, at, { event: "viewer_link_sent", subject: ids.of(rng, codePrefix) }, true);
    audit(f, rng, ctx, at + 60_000, { event: "viewer_signin", subject: ids.of(rng, sessionPrefix) }, true);
  }
  // Sessions of the last 30 days are kept: idle ones expire after 30 days and are swept.
  const sessions = rng.count(perMonth * windowFill(sessionTable, ctx));
  for (let i = 0; i < sessions; i++) {
    const t = rng.pick(targets);
    const created = timeIn(rng, Math.max(ctx.start, NOW - 30 * DAY), NOW - 60_000);
    const used = timeIn(rng, created, NOW);
    f.put(sessionTable, `INSERT INTO ${sessionTable} (id, email, hash, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`, [
      ids.of(rng, sessionPrefix), rng.pick(t.emails), ids.hash(rng), created, used, Math.min(used + 30 * DAY, created + 180 * DAY),
    ], true);
  }
  // Codes of the last day are kept: a code lasts 15 minutes and is swept a day later.
  const codes = rng.count((perMonth / 30) * windowFill(codeTable, ctx));
  for (let i = 0; i < codes; i++) {
    const t = rng.pick(targets);
    const created = timeIn(rng, Math.max(ctx.start, NOW - DAY), NOW - 60_000);
    const used = rng.chance(0.9);
    f.put(codeTable, `INSERT INTO ${codeTable} (id, email, ${targetColumn}, code_hash, created_at, expires_at, used_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
      ids.of(rng, codePrefix), rng.pick(t.emails), t.target, ids.hash(rng), created, created + 900_000, used ? created + 30_000 : null, used ? ids.of(rng, sessionPrefix) : null,
    ], true);
  }
}

/** The rate counters a site keeps for itself (the mail caps, src/rate.ts): one row per hour of the last day. */
function siteCounters(f: Filler, rng: Rng, ctx: Ctx): void {
  const hours = Math.min(24, ctx.months * 30 * 24);
  for (let h = 0; h < hours; h++) {
    const start = NOW - h * 3_600_000 - (NOW % 3_600_000);
    for (const key of [SITE_KEY, SITE_QUIET_KEY]) f.put("rate_counter", "INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?)", [LIMITS_SIGNIN.mailSite.bucket, key, start, rng.int(1, 60)], true);
  }
}

/** The rows the whole site holds before any account: the terms (src/terms.ts). The connect key is written by migration 0011. */
function fillSiteFirst(f: Filler, rng: Rng, ctx: Ctx, site: SiteProfile): void {
  for (const t of ctx.terms) {
    const points = JSON.stringify(Array.from({ length: 6 }, () => rng.words(rng.around(120))));
    const links = JSON.stringify([{ label: "Privacy", url: "https://example.test/privacy" }, { label: "Contact", url: "https://example.test/contact" }]);
    const body = Array.from({ length: Math.ceil(site.termsBodyChars / 90) }, () => rng.words(90)).join("\n").slice(0, 200_000);
    f.put("terms_version", "INSERT INTO terms_version (id, seq, title, version_label, points, links, body, sha256, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      t.id, ctx.terms.indexOf(t) + 1, "Terms of service", `Version ${ctx.terms.indexOf(t) + 1}`, points, links, body, ids.hash(rng), t.at,
    ]);
  }
}

/** The rows the whole site holds once its admin exists: setup, open invites, the mail cap counters (src/setup.ts, src/invites.ts, src/rate.ts). */
function fillSiteAfter(f: Filler, rng: Rng, ctx: Ctx, site: SiteProfile, adminWorkspace: string, adminUser: string): void {
  f.put("setup", "INSERT INTO setup (id, workspace_id, completed_at) VALUES (1, ?, ?)", [adminWorkspace, ctx.start]);
  for (let i = 0; i < Math.min(100, site.openInvites); i++) {
    const created = timeIn(rng, NOW - 7 * DAY + 60_000, NOW);
    f.put("invite", "INSERT INTO invite (id, email, code_hash, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", [
      ids.of(rng, "inv"), emailOf(rng, "invitee"), ids.hash(rng), adminUser, created, created + 7 * DAY,
    ]);
  }
  siteCounters(f, rng, ctx);
}

/** Buckets a workspace's own requests count under (src/rate.ts), with their windows. */
const WORKSPACE_BUCKETS = [
  LIMITS_SIGNIN.linkRecipient, LIMITS_SIGNIN.linkRecipientDay, LIMITS_SIGNIN.linkNetwork, LIMITS_SIGNIN.codeNetwork,
  LIMITS_MEDIA.create, LIMITS_MEDIA.part, LIMITS_MEDIA.preview, LIMITS_BILLING.state, LIMITS_BILLING.checkoutState,
  LIMITS_VIEWER.linkRecipient, LIMITS_CONNECT.startNetwork,
];

/**
 * One workspace and everything it holds, as after `ctx.months` of use. Returns its ids for the
 * site rows (the first workspace is the admin's).
 */
export function fillWorkspace(f: Filler, rng: Rng, p: Profile, index: number, ctx: Ctx): { workspaceId: string; userId: string } {
  const ws = ids.of(rng, "ws");
  const uid = ids.of(rng, "usr");
  const created = ctx.start + rng.int(0, DAY - 1);
  const username = `user${index}${rng.b32(3)}`;
  const email = emailOf(rng, `owner${index}`);

  // The workspace, its account, membership and sign-in method: an accepted invite (src/invites.ts).
  const wsStmt = newWorkspaceStatement({ config: { billing: BILLING_ON } }, ws, username, created);
  f.put("workspace", wsStmt.sql, wsStmt.params);
  const paying = rng.chance(p.payingShare);
  if (paying) {
    // As src/billing.ts writes a linked subscription and its last confirmation (UPDATE, so it does not count a row).
    f.db.raw.prepare(
      "UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'active', subscription_period_end = ?, subscription_cancel_at = NULL, subscription_cancel_at_period_end = 0, subscription_ended_at = NULL, billing_checked_at = ?, billing_check_ok = 1, billing_confirmed_until = ? WHERE id = ?",
    ).run(`cus_${rng.alnum(14)}`, `sub_${rng.alnum(24)}`, NOW + rng.int(1, 30) * DAY, NOW - rng.int(1, 3_600_000), NOW + DAY, ws);
  }
  f.put("user", "INSERT INTO user (id, workspace_id, email, created_at, username, status, is_admin) VALUES (?, ?, ?, ?, ?, 'active', ?)", [uid, ws, email, created, username, index === 0 ? 1 : 0]);
  f.put("membership", "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", [ws, uid, created]);
  f.put("signin_method", "INSERT INTO signin_method (user_id, kind, created_at) VALUES (?, 'email_link', ?)", [uid, created]);
  audit(f, rng, ctx, created, { event: "invite_accepted", userId: uid, workspaceId: ws, subject: ids.of(rng, "inv") }, false);

  // Terms: the account agrees to every version, the first at once (src/terms.ts).
  ctx.terms.forEach((t, i) => {
    const at = Math.max(created, t.at) + rng.int(0, 5 * DAY);
    const when = Math.min(at, NOW);
    f.put("terms_agreement", "INSERT INTO terms_agreement (user_id, terms_id, agreed_at) VALUES (?, ?, ?)", [uid, t.id, when], i > 0);
    audit(f, rng, ctx, when, { event: "terms_agreed", userId: uid, workspaceId: ws, subject: t.id }, i > 0);
  });

  // An email change on record, kept and replaced on each change (src/email-change.ts).
  if (rng.chance(p.emailChangeShare)) {
    const at = timeIn(rng, created, NOW);
    f.put("email_change", "INSERT INTO email_change (id, user_id, new_email, code_hash, created_at, used_at) VALUES (?, ?, ?, ?, ?, ?)", [ids.of(rng, "emc"), uid, emailOf(rng, `new${index}`), ids.hash(rng), at, at + 120_000]);
    audit(f, rng, ctx, at, { event: "email_change_requested", userId: uid, workspaceId: ws, subject: uid }, false);
  }

  // Sign-ins: each leaves a link and a sign-in line in the audit record (src/signin.ts, src/sessions.ts).
  for (const at of overMonths(rng, ctx, p.signInsPerMonth, created)) {
    audit(f, rng, ctx, at, { event: "signin_link_sent", userId: uid, workspaceId: ws }, true);
    audit(f, rng, ctx, at + 45_000, { event: "signin", userId: uid, workspaceId: ws, subject: ids.of(rng, "ses") }, true);
  }
  // The browsers signed in now: a session lasts 30 days after its last use, at most 90 days.
  const liveSessions: string[] = [];
  const sessions = rng.count(p.liveSessions * windowFill("session", ctx));
  for (let i = 0; i < sessions; i++) {
    const id = ids.of(rng, "ses");
    const born = timeIn(rng, Math.max(created, NOW - 60 * DAY), NOW - 60_000);
    const used = timeIn(rng, Math.max(born, NOW - 29 * DAY), NOW);
    f.put("session", "INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      id, uid, ids.hash(rng), sessionLabel(null), born, used, Math.min(used + SESSION_MS, born + 90 * DAY),
    ], true);
    liveSessions.push(id);
  }
  // Sign-in codes of the last day (15 minutes each, swept a day later).
  const codes = rng.count((p.signInsPerMonth / 30) * windowFill("signin_code", ctx));
  for (let i = 0; i < codes; i++) {
    const at = timeIn(rng, Math.max(created, NOW - DAY), NOW - 60_000);
    const used = rng.chance(0.9);
    f.put("signin_code", "INSERT INTO signin_code (id, user_id, hash, created_at, expires_at, used_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      ids.of(rng, "sic"), uid, ids.hash(rng), at, at + 900_000, used ? at + 40_000 : null, used ? ids.of(rng, "ses") : null,
    ], true);
  }

  // Connected computers: live sign-in tokens, and revoked ones, which are kept (src/connect.ts, src/tokens.ts).
  const connect = (revokedAt: number | null, time: boolean) => {
    const tok = ids.of(rng, "tok");
    const at = revokedAt === null ? timeIn(rng, created, NOW) : timeIn(rng, created, revokedAt);
    f.put("api_token", "INSERT INTO api_token (id, workspace_id, name, hash, created_at, kind, user_id, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, 'sign_in', ?, ?, ?)", [
      tok, ws, `${rng.pick(["Work", "Home", "Office", "Studio"])} laptop ${rng.int(1, 9)}`, ids.hash(rng), at, uid, revokedAt ?? timeIn(rng, at, NOW), revokedAt,
    ], time);
    const request = ids.of(rng, "crq");
    audit(f, rng, ctx, at, { event: "connection_confirmed", userId: uid, workspaceId: ws, subject: tok, detail: { request } }, time);
    audit(f, rng, ctx, at + 5_000, { event: "connection_collected", userId: uid, workspaceId: ws, subject: tok, detail: { request } }, time);
    if (revokedAt !== null) audit(f, rng, ctx, revokedAt, { event: "token_revoked", userId: uid, workspaceId: ws, subject: tok }, time);
  };
  for (let i = rng.count(p.connectedComputers); i > 0; i--) connect(null, false);
  for (const at of overMonths(rng, ctx, p.tokenRevokesPerMonth, created)) connect(at, true);
  if (index === 0) {
    // The first workspace was made by the site's setup, with its first token (src/workspaces.ts).
    f.put("api_token", "INSERT INTO api_token (id, workspace_id, name, hash, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)", [ids.of(rng, "tok"), ws, "First token", ids.hash(rng), created, uid]);
  }

  // Tours: one upload per chapter, committed as src/uploads.ts commits it; published ones with
  // their snapshot as src/publish.ts builds it.
  const tourTargets: { target: string; emails: string[] }[] = [];
  const tourIds: string[] = [];
  for (let t = rng.count(p.tours); t > 0; t--) {
    const tourId = ids.of(rng, "tour");
    const slug = rng.b32(10);
    const title = rng.words(Math.min(200, rng.around(p.tourTitleChars)));
    const published = rng.chance(p.publishedShare);
    const restricted = published && rng.chance(p.restrictedTourShare);
    const chapters = 1 + rng.count(Math.max(0, p.chaptersPerTour - 1));
    const made = timeIn(rng, created, NOW - DAY);
    const uploads = Array.from({ length: chapters }, (_, c) => {
      const up = ids.of(rng, "up");
      const steps = Math.min(200, 1 + rng.count(Math.max(0, p.stepsPerChapter - 1)));
      return { up, at: c === 0 ? made : timeIn(rng, made, NOW - DAY), m: makeManifest(rng, p, c === 0 ? title : rng.words(rng.around(24)), steps, c === 0) };
    });
    const m = uploads[0].m;
    const logoType = m.cover?.logo ? (m.cover.logo.endsWith(".png") ? "png" : "jpg") : null;
    const logoKey = logoType === null ? null : `u/${uploads[0].up}/logo.${logoType}`;
    const publishedAt = published ? timeIn(rng, uploads[uploads.length - 1].at, NOW) : null;
    f.put("tour", `INSERT INTO tour (id, workspace_id, title, slug, status, spotlight_dim, theme, zoom, cover, cta, end_card, autoplay, logo_key, logo_type, logo_bytes, created_at, updated_at, draft_version, published_at, access, ever_published)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      tourId, ws, m.title, slug, published ? "published" : "draft", m.spotlight_dim, JSON.stringify(m.theme), JSON.stringify(m.zoom), json01(m.cover), json01(m.cta), json01(m.end), JSON.stringify(m.autoplay),
      logoKey, logoType, logoType === null ? null : rng.around(40_000), made, uploads[uploads.length - 1].at, chapters, publishedAt, restricted ? "people" : "public", published ? 1 : 0,
    ]);
    tourIds.push(tourId);
    const draft: DraftRow[] = [];
    const chapterIds = new Map<string, string>();
    uploads.forEach((u, c) => {
      const chapterId = "ch_" + u.up.slice(3);
      chapterIds.set(chapterId, "c_" + rng.hex(24));
      f.put("chapter", "INSERT INTO chapter (id, tour_id, title, description, position, uploaded_at) VALUES (?, ?, ?, NULL, ?, ?)", [chapterId, tourId, u.m.title, c, u.at]);
      u.m.steps.forEach((s, i) => {
        const type = s.image.endsWith(".png") ? "png" : "jpg";
        const stepId = ids.of(rng, "st");
        const key = `u/${u.up}/step-${String(i + 1).padStart(3, "0")}.${type}`;
        const zoom = s.zoom === null ? null : s.zoom ? 1 : 0;
        f.put("step", `INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, click_x, click_y, spotlight, notes, card, advance, zoom, sha256)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
          stepId, tourId, chapterId, i, key, type, s.width, s.height, s.bytes, s.click?.x ?? null, s.click?.y ?? null, json01(s.spotlight), JSON.stringify(s.notes), json01(s.card), s.advance, zoom, ids.hash(rng),
        ]);
        draft.push({
          title: m.title, slug, draft_version: chapters, spotlight_dim: m.spotlight_dim, theme: JSON.stringify(m.theme), t_zoom: JSON.stringify(m.zoom), cover: json01(m.cover), cta: json01(m.cta), end_card: json01(m.end),
          autoplay: JSON.stringify(m.autoplay), logo_key: logoKey, logo_type: logoType, c_id: chapterId, c_title: u.m.title, c_description: null, s_id: stepId, image_key: key, image_type: type,
          width: s.width, height: s.height, click_x: s.click?.x ?? null, click_y: s.click?.y ?? null, click_size: 4, caption: null, spotlight: json01(s.spotlight), notes: JSON.stringify(s.notes),
          card: json01(s.card), advance: s.advance, s_zoom: zoom,
        });
      });
    });
    if (published && publishedAt !== null) {
      const { snapshot, copies } = withSeededRandom(rng, () => buildSnapshot(draft, chapterIds, restricted));
      const data = JSON.stringify(snapshot);
      f.put("snapshot", "INSERT INTO snapshot (tour_id, data, private_data, published_at, publish_id, steps, draft_version) VALUES (?, ?, ?, ?, ?, ?, ?)", [
        tourId, restricted ? RESTRICTED_STUB : data, restricted ? data : null, publishedAt, `pub_${rng.hex(24)}`, draft.length, chapters,
      ]);
      for (const c of copies) f.put("snapshot_object", "INSERT INTO snapshot_object (tour_id, image_key) VALUES (?, ?)", [tourId, c.to]);
    }
    if (restricted) {
      const emails = [...new Set(Array.from({ length: Math.max(1, rng.count(p.viewersPerRestrictedTour)) }, () => emailOf(rng, "viewer")))];
      for (const e of emails) f.put("tour_viewer", "INSERT INTO tour_viewer (tour_id, email, created_at) VALUES (?, ?, ?)", [tourId, e, publishedAt ?? made]);
      tourTargets.push({ target: slug, emails });
    }
  }

  // Shared images and clips (src/media.ts), with their parts, previews and viewer lists (src/media-access.ts).
  const itemTargets: { target: string; emails: string[] }[] = [];
  const item = (kind: "image" | "clip") => {
    const id = ids.of(rng, "med");
    const contentType = kind === "image" ? rng.pick(["image/png", "image/png", "image/jpeg"]) : rng.pick(["video/mp4", "video/mp4", "image/gif"]);
    const bytes = Math.min(kind === "image" ? 10 * 1024 * 1024 : 50 * 1024 * 1024, rng.around(kind === "image" ? p.imageBytes : p.clipBytes, 1_000));
    const parts = partsOf(bytes);
    const [w, h] = rng.pick(SCREENS);
    const restricted = rng.chance(p.restrictedItemShare);
    const linkId = rng.b32(20);
    const privateLink = restricted ? rng.b32(20) : null;
    const at = timeIn(rng, created, NOW - 60_000);
    f.put("media", `INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at, access, private_link_id)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?)`, [
      id, ws, linkId, kind, contentType, bytes, parts, w, h, kind === "clip" ? rng.int(3_000, 180_000) : null, rng.chance(p.itemTitleShare) ? rng.words(rng.around(30)) : null, at, at + 20_000,
      restricted ? "people" : "public", privateLink,
    ]);
    for (let n = 0; n < parts; n++) {
      f.put("media_object", "INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, ?, NULL, ?, ?, ?, 1)", [
        id, rng.hex(24), n, n < parts - 1 ? PART_BYTES : bytes - PART_BYTES * (parts - 1), at, at + 1_000,
      ]);
    }
    if (rng.chance(p.previewShare)) {
      f.put("media_object", "INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, -1, ?, ?, ?, ?, 1)", [
        id, rng.hex(24), rng.chance(0.7) ? "png" : "jpg", Math.min(100_000, rng.around(40_000)), at, at + 1_000,
      ]);
    }
    if (restricted && privateLink !== null) {
      const emails = [...new Set(Array.from({ length: Math.max(1, rng.count(p.viewersPerRestrictedItem)) }, () => emailOf(rng, "viewer")))];
      for (const e of emails) f.put("media_viewer", "INSERT INTO media_viewer (media_id, email, created_at) VALUES (?, ?, ?)", [id, e, at]);
      itemTargets.push({ target: `/${kind === "image" ? "i" : "r"}/${privateLink}`, emails });
      audit(f, rng, ctx, at, { event: "media_access_changed", userId: null, workspaceId: ws, subject: id, detail: { from: "public", to: "people", viewers_before: 0, viewers: emails.length, by: "token", at: "creation", token_id: ids.of(rng, "tok") } }, false);
    }
  };
  for (let n = rng.count(p.images); n > 0; n--) item("image");
  for (let n = rng.count(p.clips); n > 0; n--) item("clip");

  // Viewer sign-ins, shared between restricted tours and restricted items by their number.
  const restrictedThings = tourTargets.length + itemTargets.length;
  if (restrictedThings > 0) {
    viewerSignIns(f, rng, ctx, (p.viewerSignInsPerMonth * tourTargets.length) / restrictedThings, tourTargets, "tour");
    viewerSignIns(f, rng, ctx, (p.viewerSignInsPerMonth * itemTargets.length) / restrictedThings, itemTargets, "media");
  }

  // Other lines of the audit record over the months: access changes, downloads of all data, the rest.
  if (tourIds.length > 0) {
    for (const at of overMonths(rng, ctx, p.accessChangesPerMonth, created)) {
      const viewers = rng.int(0, 10);
      audit(f, rng, ctx, at, { event: "tour_access_changed", userId: uid, workspaceId: ws, subject: rng.pick(tourIds), detail: { from: "public", to: "people", viewers_before: viewers, viewers: viewers + 1, by: "session" } }, true);
    }
  }
  for (const at of overMonths(rng, ctx, p.exportsPerMonth, created)) audit(f, rng, ctx, at, { event: "data_exported", userId: uid, workspaceId: ws }, true);
  for (const at of overMonths(rng, ctx, p.otherAuditPerMonth, created)) {
    audit(f, rng, ctx, at, { event: rng.pick(["token_renamed", "session_revoked", "signout"] as const), userId: uid, workspaceId: ws, subject: ids.of(rng, rng.chance(0.5) ? "tok" : "ses") }, true);
  }

  // Billing: the paid checkout, the provider's notices over the months (src/billing.ts).
  if (paying) {
    const at = timeIn(rng, created, Math.min(NOW, created + 30 * DAY));
    f.put("stripe_checkout", "INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, paid_noted_at) VALUES (?, ?, ?, ?, ?)", [`cs_${rng.alnum(63)}`, ws, at, at + DAY, at + 120_000]);
    audit(f, rng, ctx, at, { event: "billing_checkout_started", userId: uid, workspaceId: ws }, false);
    audit(f, rng, ctx, at + 60_000, { event: "billing_changed", workspaceId: ws, detail: { status: "active", was: "none", cancelling: 0, linked: 1 } }, false);
    for (const when of overMonths(rng, ctx, p.paymentEventsPerMonth, at)) f.put("stripe_event", "INSERT INTO stripe_event (id, received_at) VALUES (?, ?)", [`evt_${rng.alnum(24)}`, when], true);
  }
  if (rng.chance(p.billingWarningShare)) {
    // A lapsed payment's removal warnings, 30 and 7 days before (src/billing-sweep.ts).
    const removalAt = NOW + rng.int(1, 6) * DAY;
    const mail = ids.hash(rng);
    for (const stage of [30, 7]) {
      const at = removalAt - stage * DAY;
      f.put("billing_warning", "INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [ws, removalAt, stage, mail, at, at + 1_000, at]);
      audit(f, rng, ctx, at, { event: "billing_warning_sent", workspaceId: ws, subject: uid, detail: { stage, kind: "lapsed" } }, false);
    }
  }
  if (rng.chance(p.storageMailShare)) {
    // A low storage mail (80%), sometimes the full one too (src/storage-alert.ts).
    for (const stage of rng.chance(0.3) ? [80, 100] : [80]) {
      const at = timeIn(rng, created, NOW);
      f.put("storage_mail", "INSERT INTO storage_mail (workspace_id, stage, email_sha256, claimed_at, sent_at) VALUES (?, ?, ?, ?, ?)", [ws, stage, ids.hash(rng), at, at + 2_000]);
      audit(f, rng, ctx, at, { event: "storage_mail_sent", workspaceId: ws, subject: uid, detail: { stage } }, false);
    }
  }

  // An upload open at the moment of the count, with its manifest and the steps sent so far (src/uploads.ts).
  if (rng.chance(p.openUploadShare)) {
    const up = ids.of(rng, "up");
    const m = makeManifest(rng, p, rng.words(rng.around(p.tourTitleChars)), Math.min(200, 1 + rng.count(Math.max(0, p.stepsPerChapter - 1))), true);
    const at = NOW - rng.int(60_000, 3_600_000);
    const reserved = m.steps.reduce((sum, s) => sum + s.bytes, 0);
    f.put("upload", "INSERT INTO upload (id, workspace_id, tour_id, manifest, created_at, replaces_chapter_id, base_revision, logo_declared_bytes, reserved_bytes) VALUES (?, ?, NULL, ?, ?, NULL, NULL, NULL, ?)", [
      up, ws, JSON.stringify(m), at, reserved,
    ]);
    const sent = rng.int(0, m.steps.length);
    for (let n = 1; n <= sent; n++) {
      const s = m.steps[n - 1];
      f.put("upload_step", "INSERT INTO upload_step (upload_id, n, image_key, bytes, stored_at, claim, claimed_at, sha256, reused) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)", [
        up, n, `u/${up}/step-${String(n).padStart(3, "0")}.${s.image.slice(-3)}`, s.bytes, at + n * 2_000, rng.hex(24), at + n * 2_000 - 500, ids.hash(rng),
      ]);
    }
  }

  // Rate counters of the last day, for a workspace that made requests that day (src/rate.ts).
  if (rng.chance(p.activeDayShare * windowFill("rate_counter", ctx))) {
    for (let n = rng.count(p.rateCountersPerActiveDay); n > 0; n--) {
      const limit = rng.pick(WORKSPACE_BUCKETS);
      const at = NOW - rng.int(0, DAY - 1);
      f.put("rate_counter", "INSERT INTO rate_counter (bucket, key, window_start, count) VALUES (?, ?, ?, ?)", [limit.bucket, ids.hash(rng), at - (at % limit.windowMs), rng.int(1, Math.max(1, limit.most))], true);
    }
  }
  return { workspaceId: ws, userId: uid };
}

// ---------------------------------------------------------------------------------------------
// Opening, filling and measuring one database.

/** A fresh database in `dir`, migrated by the app's own runner through the app's own adapter, as the Node target starts. */
export async function freshDb(dir: string, name: string): Promise<{ db: NodeDb; path: string }> {
  const path = join(dir, name);
  const db = new NodeDb(path);
  await migrate(db, MIGRATIONS_DIR);
  return { db, path };
}

/** The workspace's own seed: distinct for every index of one run, the same in every run. */
export function workspaceSeed(seed: number, profile: string, months: number, index: number): number {
  return (hash32(`${seed}/${profile}/${months}`) + Math.imul(index, 0x9e3779b1)) >>> 0;
}

/** Fills `db` with `workspaces` accounts of profile `p`, in transactions of 200 accounts. */
export function fill(db: NodeDb, p: Profile, workspaces: number, months: number, seed: number, site: SiteProfile = SITE_DEFAULTS): Map<string, RowCount> {
  const f = new Filler(db);
  // Speed only: no file sync while filling a throwaway file. VACUUM rewrites every page after.
  db.raw.exec("PRAGMA synchronous = OFF");
  db.raw.exec("PRAGMA cache_size = -262144");
  const siteRng = makeRng(hash32(`${seed}/${p.name}/${months}/site`));
  const start = NOW - months * MONTH;
  const versions = 1 + Math.floor((site.termsVersionsPerYear * months) / 12);
  const terms = Array.from({ length: versions }, (_, i) => ({ id: ids.of(siteRng, "trm"), at: i === 0 ? start : start + Math.floor((i * (NOW - start)) / versions) }));
  const ctx: Ctx = { months, start, terms, deps: { db, now: () => NOW } as unknown as Deps };
  const BATCH = 200;
  for (let from = 0; from < workspaces; from += BATCH) {
    db.raw.exec("BEGIN");
    try {
      if (from === 0) fillSiteFirst(f, siteRng, ctx, site);
      for (let i = from; i < Math.min(workspaces, from + BATCH); i++) {
        const first = fillWorkspace(f, makeRng(workspaceSeed(seed, p.name, months, i)), p, i, ctx);
        if (i === 0) fillSiteAfter(f, siteRng, ctx, site, first.workspaceId, first.userId);
      }
      db.raw.exec("COMMIT");
    } catch (err) {
      if (db.raw.isTransaction) db.raw.exec("ROLLBACK");
      throw err;
    }
  }
  db.raw.exec("PRAGMA synchronous = FULL");
  return f.rows;
}

export type TableSize = { table: string; rows: number; tableBytes: number; indexBytes: number; bytes: number; pages: number };
export type Measured = { fileBytes: number; pageSize: number; pageCount: number; freePages: number; method: "dbstat" | "estimate"; tables: TableSize[]; schemaBytes: number };

/** Checkpoint, VACUUM, checkpoint again, then the file's size and what every table and index takes. */
export function measure(db: NodeDb, path: string): Measured {
  db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.raw.exec("VACUUM");
  db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const one = (sql: string) => Number(Object.values(db.raw.prepare(sql).get() as Record<string, unknown>)[0]);
  const pageSize = one("PRAGMA page_size");
  const pageCount = one("PRAGMA page_count");
  const freePages = one("PRAGMA freelist_count");
  const objects = db.raw.prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { type: string; name: string; tbl_name: string }[];
  const tables = objects.filter((o) => o.type === "table" && !o.name.startsWith("sqlite_")).map((o) => o.name).sort();
  const ownerOf = new Map(objects.map((o) => [o.name, o.tbl_name]));
  const sizes = new Map<string, TableSize>(tables.map((t) => [t, { table: t, rows: one(`SELECT count(*) FROM "${t}"`), tableBytes: 0, indexBytes: 0, bytes: 0, pages: 0 }]));
  let schemaBytes = 0;
  let method: Measured["method"] = "dbstat";
  let stat: { name: string; bytes: number; pages: number }[] = [];
  try {
    stat = db.raw.prepare("SELECT name, sum(pgsize) AS bytes, count(*) AS pages FROM dbstat GROUP BY name").all() as typeof stat;
  } catch {
    method = "estimate";
  }
  if (method === "dbstat") {
    for (const s of stat) {
      const owner = ownerOf.get(s.name);
      const row = owner === undefined ? undefined : sizes.get(owner);
      if (row === undefined) {
        schemaBytes += Number(s.bytes);
        continue;
      }
      if (s.name === owner) row.tableBytes += Number(s.bytes);
      else row.indexBytes += Number(s.bytes);
      row.pages += Number(s.pages);
    }
  } else {
    // Without dbstat: each table's share of the used pages, by the bytes of its stored values
    // plus a fixed 12 bytes of record and cell overhead per row. An estimate; said in the report.
    const used = (pageCount - freePages) * pageSize;
    const payload = new Map<string, number>();
    for (const t of tables) {
      const cols = (db.raw.prepare(`SELECT name FROM pragma_table_info('${t}')`).all() as { name: string }[]).map((c) => `coalesce(length(CAST("${c.name}" AS BLOB)), 0)`);
      payload.set(t, one(`SELECT coalesce(sum(${cols.join(" + ") || "0"}), 0) + 12 * count(*) FROM "${t}"`));
    }
    const total = [...payload.values()].reduce((a, b) => a + b, 0) || 1;
    for (const t of tables) {
      const row = sizes.get(t) as TableSize;
      row.tableBytes = Math.max(pageSize, Math.round((used * (payload.get(t) as number)) / total));
    }
  }
  for (const s of sizes.values()) s.bytes = s.tableBytes + s.indexBytes;
  return { fileBytes: statSync(path).size, pageSize, pageCount, freePages, method, tables: [...sizes.values()], schemaBytes };
}

export type WriteRate = { name: string; how: string; writes: number; seconds: number; perSecond: number; meanMs: number };

/**
 * The local write rate of the three most frequent writes, made as the app makes them: one call
 * at a time through the app's adapter, each its own transaction, in WAL mode with full sync, as
 * the Node target runs. A figure for this machine's SQLite only: it does not predict D1.
 */
export async function writeRates(path: string, writes: number): Promise<WriteRate[]> {
  if (writes <= 0) return [];
  const db = new NodeDb(path);
  try {
    const rng = makeRng(hash32("write-rate"));
    let clock = NOW;
    const deps = { db, now: () => clock } as unknown as Deps;
    const accounts = db.raw.prepare("SELECT s.id, s.user_id, u.workspace_id FROM session s JOIN user u ON u.id = s.user_id LIMIT 5000").all() as { id: string; user_id: string; workspace_id: string }[];
    if (accounts.length === 0) return [];
    const timed = async (name: string, how: string, one: (i: number) => Promise<unknown>): Promise<WriteRate> => {
      const t0 = performance.now();
      for (let i = 0; i < writes; i++) await one(i);
      const seconds = (performance.now() - t0) / 1000;
      return { name, how, writes, seconds, perSecond: writes / seconds, meanMs: (seconds * 1000) / writes };
    };
    const out: WriteRate[] = [];
    // 1. A rate counter: every sign-in link, code try, item part, viewer link and billing look counts one (src/rate.ts, `hit`).
    out.push(await timed("rate counter hit", "src/rate.ts hit(): INSERT ... ON CONFLICT DO UPDATE ... RETURNING, one call", async () => {
      clock += 1_000;
      await hit(deps, LIMITS_SIGNIN.linkNetwork.bucket, rng.hex(64), LIMITS_SIGNIN.linkNetwork.windowMs);
    }));
    // 2. A session's last use: written at most once an hour per signed-in browser (src/sessions.ts, resolveSession).
    out.push(await timed("session touch", "src/sessions.ts resolveSession(): UPDATE session SET last_used_at, expires_at, one call", async (i) => {
      const a = accounts[i % accounts.length];
      clock += 3_600_000;
      await db.run("UPDATE session SET last_used_at = ?, expires_at = min(?, coalesce(created_at + ?, ?)) WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND last_used_at <= ?", [
        clock, clock + SESSION_MS, 90 * DAY, clock + SESSION_MS, a.id, a.user_id, clock - 3_600_000,
      ]);
    }));
    // 3. An audit line in its own batch, as a sign-in link request writes it (src/signin.ts).
    out.push(await timed("audit line", "src/audit.ts auditStatement() in db.batch([...]), as src/signin.ts records a sign-in link", async (i) => {
      const a = accounts[i % accounts.length];
      clock += 1_000;
      await db.batch([auditStatement(deps, { event: "signin_link_sent", userId: a.user_id, workspaceId: a.workspace_id })]);
    }));
    return out;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// One profile: every size, then the arithmetic.

export type SizeResult = { workspaces: number; seconds: { fill: number; measure: number }; rows: Record<string, RowCount>; measured: Measured };
export type TableResult = {
  table: string;
  kind: string;
  why: string;
  rows: number;
  rowsPerWorkspace: number;
  bytes: number;
  tableBytes: number;
  indexBytes: number;
  bytesPerWorkspace: number;
  shareOfData: number;
  empty: boolean;
};
export type TimeResult = { table: string; kind: string; perWorkspace: Record<string, number>; projected50k: Record<string, number> };
export type ProfileResult = {
  profile: Profile;
  sizes: SizeResult[];
  emptyBytes: number;
  bytesPerWorkspace: number;
  marginalPerWorkspace: number;
  interceptBytes: number;
  projected: number;
  share: number;
  fit: number;
  tables: TableResult[];
  time: TimeResult[];
  totalAt: Record<string, number>;
  scaledDown: boolean;
};

/** What the run found, from the measured sizes: the arithmetic of the report. */
export function analyse(profile: Profile, sizes: SizeResult[], emptyBytes: number, months: number, scaledDown: boolean): ProfileResult {
  const sorted = [...sizes].sort((a, b) => a.workspaces - b.workspaces);
  const largest = sorted[sorted.length - 1];
  const bytesPerWs = perWorkspace(largest.measured.fileBytes, emptyBytes, largest.workspaces);
  const slope =
    sorted.length >= 2
      ? marginal({ workspaces: sorted[sorted.length - 2].workspaces, bytes: sorted[sorted.length - 2].measured.fileBytes }, { workspaces: largest.workspaces, bytes: largest.measured.fileBytes })
      : bytesPerWs;
  const intercept = largest.measured.fileBytes - slope * largest.workspaces;
  const projected = project(intercept, slope, TARGET_WORKSPACES);
  const dataBytes = largest.measured.tables.reduce((s, t) => s + t.bytes, 0);
  const tables: TableResult[] = largest.measured.tables
    .map((t) => {
      const plan = TABLE_PLAN[t.table] ?? { kind: "unknown", why: "not in the plan" };
      return {
        table: t.table, kind: plan.kind, why: plan.why, rows: t.rows, rowsPerWorkspace: t.rows / largest.workspaces, bytes: t.bytes, tableBytes: t.tableBytes, indexBytes: t.indexBytes,
        bytesPerWorkspace: t.bytes / largest.workspaces, shareOfData: t.bytes / dataBytes, empty: t.rows === 0,
      };
    })
    .sort((a, b) => b.bytes - a.bytes);
  // The tables whose size depends on time: their bytes per workspace and at 50,000 after 12 and 36 months.
  const time: TimeResult[] = [];
  const totalAt: Record<string, number> = {};
  for (const m of SHOWN_MONTHS) totalAt[String(m)] = projected;
  for (const t of largest.measured.tables) {
    const plan = TABLE_PLAN[t.table] as (typeof TABLE_PLAN)[string] | undefined;
    if (plan === undefined || (plan.kind !== "grows" && plan.kind !== "window")) continue;
    const counted = largest.rows[t.table] ?? { fixed: 0, time: 0 };
    const perWs: Record<string, number> = { [String(months)]: t.bytes / largest.workspaces };
    const at50k: Record<string, number> = {};
    for (const m of SHOWN_MONTHS) {
      const then = bytesAt(t.bytes, t.rows, rowsAt(counted.fixed, counted.time, plan, months, m));
      perWs[String(m)] = then / largest.workspaces;
      at50k[String(m)] = perWs[String(m)] * TARGET_WORKSPACES;
      totalAt[String(m)] += (then - t.bytes) * (TARGET_WORKSPACES / largest.workspaces);
    }
    time.push({ table: t.table, kind: plan.kind, perWorkspace: perWs, projected50k: at50k });
  }
  time.sort((a, b) => (b.perWorkspace["36"] ?? 0) - (a.perWorkspace["36"] ?? 0));
  return {
    profile, sizes: sorted, emptyBytes, bytesPerWorkspace: bytesPerWs, marginalPerWorkspace: slope, interceptBytes: intercept, projected, share: shareOf(projected),
    fit: workspacesThatFit(Math.max(0, intercept), slope), tables, time, totalAt, scaledDown,
  };
}

// ---------------------------------------------------------------------------------------------
// The report.

const PROFILE_NOTES: Partial<Record<keyof Profile, string>> = {
  usersPerWorkspace: "accounts per workspace (fixed by the schema)",
  tours: "tours kept",
  chaptersPerTour: "chapters (uploads) per tour",
  stepsPerChapter: "steps per chapter",
  publishedShare: "share of tours published",
  restrictedTourShare: "share of published tours restricted to listed viewers",
  viewersPerRestrictedTour: "viewer addresses per restricted tour",
  notesPerStep: "notes per step",
  noteChars: "characters per note",
  cardShare: "share of steps with a card",
  cardBodyChars: "characters of a card's body",
  spotlightShare: "share of steps with a spotlight",
  clickShare: "share of steps with a click point",
  coverShare: "share of tours with a cover",
  endShare: "share of tours with an end card",
  ctaShare: "share of tours with a button",
  logoShare: "share of tours with a logo",
  tourTitleChars: "characters of a tour title",
  images: "shared images",
  clips: "shared clips",
  imageBytes: "bytes of an image (sets its parts)",
  clipBytes: "bytes of a clip (sets its parts, 2 MB each)",
  previewShare: "share of shared items with a preview",
  restrictedItemShare: "share of shared items restricted",
  viewersPerRestrictedItem: "viewer addresses per restricted item",
  itemTitleShare: "share of shared items with a title",
  connectedComputers: "computers connected now",
  emailChangeShare: "share of accounts with an email change on record",
  payingShare: "share of workspaces paying",
  storageMailShare: "share with storage mails on record",
  billingWarningShare: "share with removal warnings",
  openUploadShare: "share with an upload open at the count",
  signInsPerMonth: "sign-ins a month",
  liveSessions: "signed-in browsers at once",
  viewerSignInsPerMonth: "viewer sign-ins a month (restricted tours and items)",
  tokenRevokesPerMonth: "computers dropped a month (tokens kept, revoked)",
  accessChangesPerMonth: "access changes a month",
  exportsPerMonth: "downloads of all data a month",
  paymentEventsPerMonth: "payment provider notices a month (paying workspaces)",
  otherAuditPerMonth: "other audit lines a month",
  activeDayShare: "share of workspaces active on a given day",
  rateCountersPerActiveDay: "rate counter rows an active day leaves",
};

/** The columns of the time table: the measured months (when not shown anyway), 12 and 36 months, per workspace and for 50,000. */
function timeColumns(months: number, r: ProfileResult): { head: string[]; rows: string[][] } {
  const measuredToo = !SHOWN_MONTHS.includes(months);
  const head = ["table", "kind", ...(measuredToo ? [`per ws ${months} mo (measured)`] : []), ...SHOWN_MONTHS.map((m) => `per ws ${m} mo`), ...SHOWN_MONTHS.map((m) => `50k at ${m} mo`)];
  const rows = r.time.map((t) => [
    t.table, t.kind, ...(measuredToo ? [fmtBytes(t.perWorkspace[String(months)])] : []), ...SHOWN_MONTHS.map((m) => fmtBytes(t.perWorkspace[String(m)])), ...SHOWN_MONTHS.map((m) => fmtBytes(t.projected50k[String(m)])),
  ]);
  return { head, rows };
}

type RunInfo = { opts: Options; folder: string; startedAt: string; seconds: number; nodeVersion: string; sqliteVersion: string; results: ProfileResult[]; writes: { on: string; rates: WriteRate[] } | null; site: SiteProfile };

export function textReport(run: RunInfo): string {
  const out: string[] = [];
  out.push(`Database measurement: ${run.opts.months} months of use, seed ${run.opts.seed}, Node ${run.nodeVersion}, SQLite ${run.sqliteVersion}`);
  out.push("The profiles are ASSUMPTIONS about what an account holds, not measurements of real customers.");
  for (const r of run.results) {
    out.push("", `== Profile ${r.profile.name}${r.scaledDown ? ` (scaled down: heavy runs ${HEAVY_DEFAULT_SIZES.join(" and ")} workspaces unless --sizes is given)` : ""} ==`);
    out.push(textTable(
      ["workspaces", "file", "page size", "pages", "per workspace", "fill s", "measure s", "per-table by"],
      r.sizes.map((s) => [fmtInt(s.workspaces), fmtBytes(s.measured.fileBytes), fmtInt(s.measured.pageSize), fmtInt(s.measured.pageCount), fmtBytes(perWorkspace(s.measured.fileBytes, r.emptyBytes, s.workspaces)), s.seconds.fill.toFixed(1), s.seconds.measure.toFixed(1), s.measured.method]),
    ));
    out.push(
      `fixed overhead (empty migrated database): ${fmtBytes(r.emptyBytes)}; intercept of the two largest sizes: ${fmtBytes(r.interceptBytes)}`,
      `bytes per workspace: ${fmtBytes(r.bytesPerWorkspace)} on average at ${fmtInt(r.sizes[r.sizes.length - 1].workspaces)}; ${fmtBytes(r.marginalPerWorkspace)} for one more (slope of the two largest sizes)`,
      `projected at ${fmtInt(TARGET_WORKSPACES)} workspaces: ${fmtBytes(r.projected)} = ${fmtPct(r.share)} of 10 GB; about ${fmtInt(r.fit)} workspaces fit`,
      `after 12 months: ${fmtBytes(r.totalAt["12"])} (${fmtPct(shareOf(r.totalAt["12"]))}); after 36 months: ${fmtBytes(r.totalAt["36"])} (${fmtPct(shareOf(r.totalAt["36"]))})`,
      "",
      `Tables at ${fmtInt(r.sizes[r.sizes.length - 1].workspaces)} workspaces (table and its indexes; empty ones say why):`,
    );
    out.push(textTable(
      ["table", "kind", "rows", "rows/ws", "table", "indexes", "per ws", "share"],
      r.tables.map((t) => [t.table, t.kind, fmtInt(t.rows), t.rowsPerWorkspace.toFixed(2), fmtBytes(t.tableBytes), fmtBytes(t.indexBytes), fmtBytes(t.bytesPerWorkspace), fmtPct(t.shareOfData)]),
    ));
    const empty = r.tables.filter((t) => t.empty);
    if (empty.length > 0) out.push("", "Left empty:", ...empty.map((t) => `  ${t.table}: ${t.why}`));
    out.push("", "Tables that depend on time, not on what the customer keeps (per workspace, and all 50,000):");
    const t = timeColumns(run.opts.months, r);
    out.push(textTable(t.head, t.rows));
  }
  if (run.writes !== null) {
    out.push("", `== Local write rate (${run.writes.on}) ==`, "LOCAL SQLITE ON THIS MACHINE ONLY: one call at a time, WAL, full sync. It does not predict D1, which adds a network round trip and its own limits.");
    out.push(textTable(["write", "writes", "seconds", "per second", "mean ms"], run.writes.rates.map((w) => [w.name, fmtInt(w.writes), w.seconds.toFixed(2), fmtInt(w.perSecond), w.meanMs.toFixed(3)])));
  }
  out.push("", `Took ${run.seconds.toFixed(0)} s.`);
  return out.join("\n");
}

export function markdownReport(run: RunInfo): string {
  const o: string[] = [];
  o.push("# Database size measurement", "");
  o.push(`Run ${run.startedAt}, ${run.opts.months} months of use, seed ${run.opts.seed}, Node ${run.nodeVersion}, SQLite ${run.sqliteVersion}, ${run.seconds.toFixed(0)} s.`, "");
  o.push("> The profiles are assumptions about what an account holds and does, not measurements of real customers. The numbers are only as good as the profile.", "");
  o.push(`Target: ${fmtInt(TARGET_WORKSPACES)} workspaces in one database of 10 GB (taken as ${fmtInt(D1_LIMIT_BYTES)} bytes).`, "");
  o.push("## Summary", "");
  o.push(mdTable(
    ["profile", "largest size", "per workspace", "one more", `${fmtInt(TARGET_WORKSPACES)} now`, "share", "after 12 mo", "after 36 mo", "fit"],
    run.results.map((r) => [r.profile.name, fmtInt(r.sizes[r.sizes.length - 1].workspaces), fmtBytes(r.bytesPerWorkspace), fmtBytes(r.marginalPerWorkspace), fmtBytes(r.projected), fmtPct(r.share), `${fmtBytes(r.totalAt["12"])} (${fmtPct(shareOf(r.totalAt["12"]))})`, `${fmtBytes(r.totalAt["36"])} (${fmtPct(shareOf(r.totalAt["36"]))})`, fmtInt(r.fit)]),
  ), "");
  for (const r of run.results) {
    o.push(`## Profile ${r.profile.name}`, "");
    if (r.scaledDown) o.push(`Scaled down: without --sizes the heavy profile runs ${HEAVY_DEFAULT_SIZES.join(" and ")} workspaces only, since 10,000 heavy workspaces take some 35 GB and far longer than ten minutes; its cost per workspace does not change with the size.`, "");
    o.push(mdTable(
      ["workspaces", "file after VACUUM", "page size", "pages", "per workspace", "fill s", "measure s", "per-table by"],
      r.sizes.map((s) => [fmtInt(s.workspaces), fmtBytes(s.measured.fileBytes), fmtInt(s.measured.pageSize), fmtInt(s.measured.pageCount), fmtBytes(perWorkspace(s.measured.fileBytes, r.emptyBytes, s.workspaces)), s.seconds.fill.toFixed(1), s.seconds.measure.toFixed(1), s.measured.method]),
    ), "");
    o.push(`Fixed overhead (the empty migrated database): ${fmtBytes(r.emptyBytes)}. One more workspace costs ${fmtBytes(r.marginalPerWorkspace)} (the slope between the two largest sizes). At ${fmtInt(TARGET_WORKSPACES)} workspaces: ${fmtBytes(r.projected)}, ${fmtPct(r.share)} of the limit; about ${fmtInt(r.fit)} workspaces fit.`, "");
    o.push(`### Tables at ${fmtInt(r.sizes[r.sizes.length - 1].workspaces)} workspaces`, "");
    o.push(mdTable(
      ["table", "kind", "rows", "rows per ws", "table", "indexes", "per ws", "share", "why"],
      r.tables.map((t) => [t.table, t.kind, fmtInt(t.rows), t.rowsPerWorkspace.toFixed(2), fmtBytes(t.tableBytes), fmtBytes(t.indexBytes), fmtBytes(t.bytesPerWorkspace), fmtPct(t.shareOfData), t.empty ? `empty: ${t.why}` : t.why]),
    ), "");
    o.push("### Tables that depend on time", "");
    o.push("Linear in the months of use for the tables that grow (scaled from the measured rows); swept tables stop at their window. Pruning is not part of this measurement.", "");
    const t = timeColumns(run.opts.months, r);
    o.push(mdTable(t.head, t.rows), "");
  }
  if (run.writes !== null) {
    o.push("## Local write rate", "");
    o.push(`> Local SQLite on this machine only (${run.writes.on}): one call at a time through the app's adapter, WAL, full sync. It does not predict D1, where every call crosses the network.`, "");
    o.push(mdTable(["write", "how", "writes", "per second", "mean ms"], run.writes.rates.map((w) => [w.name, w.how, fmtInt(w.writes), fmtInt(w.perSecond), w.meanMs.toFixed(3)])), "");
  }
  o.push("## Profiles (assumptions)", "");
  const keys = Object.keys(PROFILE_NOTES) as (keyof Profile)[];
  o.push(mdTable(["field", "meaning", ...run.results.map((r) => r.profile.name)], keys.map((k) => [k, PROFILE_NOTES[k] as string, ...run.results.map((r) => String(r.profile[k]))])), "");
  o.push(`Site-wide: ${run.site.termsVersionsPerYear} version(s) of the terms a year of about ${fmtInt(run.site.termsBodyChars)} characters, ${run.site.openInvites} open invites, the mail cap counters of the last day.`, "");
  o.push("Other assumptions: every workspace is as old as the months of use; click and box positions carry two decimals; session labels are the app's own fixed words; ids, digests and keys are of the exact lengths the app writes.", "");
  return o.join("\n");
}

// ---------------------------------------------------------------------------------------------

export async function runMeasure(argv: string[], log: (line: string) => void): Promise<number> {
  let opts: Options;
  try {
    opts = parseArgs(argv, (p) => readFileSync(resolve(p), "utf8"));
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    log(USAGE);
    return 2;
  }
  if (opts.help) {
    log(USAGE);
    return 0;
  }
  const t0 = performance.now();
  const startedAt = new Date().toISOString();
  // A new folder under the system's temp folder: never the repository, never a drive root.
  const folder = mkdtempSync(join(tmpdir(), "measure-db-"));
  log(`working folder: ${folder}`);
  const dbFiles: string[] = [];
  const results: ProfileResult[] = [];
  let writes: RunInfo["writes"] = null;
  let sqliteVersion = "";
  try {
    // The fixed overhead: a database with the migrations only.
    const empty = await freshDb(folder, "empty.sqlite");
    dbFiles.push(empty.path);
    sqliteVersion = String((empty.db.raw.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v);
    const emptyMeasured = measure(empty.db, empty.path);
    empty.db.close();
    log(`empty migrated database: ${fmtBytes(emptyMeasured.fileBytes)} (${emptyMeasured.pageCount} pages of ${emptyMeasured.pageSize}); per-table sizes by ${emptyMeasured.method}`);
    const writeTarget = opts.profiles.find((p) => p.name === "typical") ?? opts.profiles[0];
    for (const p of opts.profiles) {
      const sizes = sizesFor(p, opts);
      const sizeResults: SizeResult[] = [];
      for (const n of sizes) {
        const { db, path } = await freshDb(folder, `${p.name}-${n}.sqlite`);
        dbFiles.push(path);
        const f0 = performance.now();
        let rows: Map<string, RowCount>;
        let measured: Measured;
        let f1: number;
        try {
          rows = fill(db, p, n, opts.months, opts.seed);
          f1 = performance.now();
          measured = measure(db, path);
        } finally {
          db.close();
        }
        const f2 = performance.now();
        sizeResults.push({ workspaces: n, seconds: { fill: (f1 - f0) / 1000, measure: (f2 - f1) / 1000 }, rows: Object.fromEntries(rows), measured });
        log(`${p.name} ${fmtInt(n)}: ${fmtBytes(measured.fileBytes)}, fill ${((f1 - f0) / 1000).toFixed(1)} s, measure ${((f2 - f1) / 1000).toFixed(1)} s`);
        const writeSize = sizes.includes(1_000) ? 1_000 : sizes[0];
        if (p === writeTarget && n === writeSize && opts.writes > 0) {
          writes = { on: `profile ${p.name}, ${fmtInt(n)} workspaces`, rates: await writeRates(path, opts.writes) };
        }
        if (!opts.keep) removeDb(path);
      }
      results.push(analyse(p, sizeResults, emptyMeasured.fileBytes, opts.months, sizes.length < opts.sizes.length));
    }
  } finally {
    if (!opts.keep) for (const p of dbFiles) removeDb(p);
  }
  const run: RunInfo = { opts, folder, startedAt, seconds: (performance.now() - t0) / 1000, nodeVersion: process.versions.node, sqliteVersion, results, writes, site: SITE_DEFAULTS };
  const text = textReport(run);
  const jsonPath = join(folder, "measure-db.json");
  const mdPath = join(folder, "measure-db.md");
  writeFileSync(jsonPath, JSON.stringify({ ...run, opts: { ...run.opts, profiles: run.opts.profiles.map((p) => p.name) }, profiles: run.opts.profiles }, null, 2) + "\n");
  writeFileSync(mdPath, markdownReport(run));
  log("");
  log(text);
  log("");
  log(`JSON report: ${jsonPath}`);
  log(`Markdown report: ${mdPath}`);
  log(opts.keep ? `Database files kept in ${folder}` : "Database files removed (use --keep to keep them).");
  return 0;
}

/** Removes a database file with its WAL and shared-memory files. */
function removeDb(path: string): void {
  for (const p of [path, `${path}-wal`, `${path}-shm`]) rmSync(p, { force: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runMeasure(process.argv.slice(2), (line) => process.stdout.write(line + "\n"));
}
