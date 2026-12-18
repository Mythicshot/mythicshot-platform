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
import { DIRECT_LIFETIME_SECONDS } from "../src/direct.ts";
import { MAX_OPEN_PUTS, SIGN_MARGIN_MS } from "../src/direct-record.ts";
import { NodeDb } from "../src/node/db.ts";
import { claimedStepKey } from "../src/object-keys.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { buildSnapshot, type DraftRow } from "../src/publish.ts";
import { KEEP_MS } from "../src/kept.ts";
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
  type RowCount,
  type SiteProfile,
} from "./measure-db-model.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const DAY = 86_400_000;
const MONTH = 30 * DAY;
/** The moment every database is counted at: fixed, so two runs write the same times. */
export const NOW = Date.UTC(2026, 10, 1);
/** Months shown for the tables that grow with time. */
const SHOWN_MONTHS = [12, 36];

/**
 * What a subscriber pays and what its checkout showed (migration 0045), as src/billing.ts writes them
 * from Stripe's read-back: ids of a real price's and product's length, the amount, currency and period.
 * Fixed values, so no draw of the seeded generator is taken and every other row is as before.
 */
const PRICE_ID_SAMPLE = "price_1Uf7540x7W4K5JLaCkq7gjtQ";
const PAID_COLUMNS = (personal: boolean) =>
  `subscription_price_id = '${PRICE_ID_SAMPLE}', subscription_product_id = 'prod_TfftB3cKAPe0Zr', subscription_amount = ${personal ? 3600 : 700}, subscription_currency = 'usd', subscription_interval = '${personal ? "year" : "month"}', subscription_price_checked_at = ${NOW}`;
const SHOWN_VALUES = (personal: boolean) => `'${PRICE_ID_SAMPLE}', ${personal ? 3600 : 700}, 'usd', '${personal ? "year" : "month"}'`;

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
// keeps, rows made by time, and rows deleted accounts left (for the projection to other months).

export type { RowCount };

export class Filler {
  readonly db: NodeDb;
  readonly rows = new Map<string, RowCount>();
  /** While true, every row written is counted as left behind by a deleted account. */
  ghost = false;
  private readonly stmts = new Map<string, StatementSync>();

  constructor(db: NodeDb) {
    this.db = db;
  }

  private prepared(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (s === undefined) {
      s = this.db.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  /** Writes one row of `table`; `time` marks a row made by time (an audit line, a notice). */
  put(table: string, sql: string, params: (string | number | null)[], time = false): void {
    this.prepared(sql).run(...params);
    const c = this.rows.get(table) ?? { fixed: 0, time: 0, ghost: 0 };
    if (this.ghost) c.ghost++;
    else if (time) c.time++;
    else c.fixed++;
    this.rows.set(table, c);
  }

  /** Runs a statement that adds no row (an update, a delete), prepared once; returns the rows it changed. */
  exec(sql: string, params: (string | number | null)[]): number {
    return Number(this.prepared(sql).run(...params).changes);
  }

  /** Takes `n` rows of `table` that kept things off the count, after a delete. */
  forget(table: string, n: number): void {
    const c = this.rows.get(table);
    if (c !== undefined) c.fixed -= n;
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
/** An item id made from another one, with no random number: its hex turned round and shifted by `k`. Never the same id. */
function derivedItemId(id: string, k: number): string {
  const hex = id.slice(4).split("").reverse().map((c) => ((parseInt(c, 16) + k) % 16).toString(16)).join("");
  return `med_${hex === id.slice(4) ? hex.slice(1) + hex[0] : hex}`;
}

/** A link id (20 of a-z2-7) made from an item id, with no random number. */
function derivedLinkId(id: string): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  return id.slice(4, 24).split("").map((c, i) => alphabet[(parseInt(c, 16) + 16 * (i % 2)) % 32]).join("");
}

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

/** The rows the whole site holds once its admin exists: setup, open invites, the mail cap counters, and one hold of the audit trim (src/setup.ts, src/invites.ts, src/rate.ts, src/audit-trim.ts). */
function fillSiteAfter(f: Filler, rng: Rng, ctx: Ctx, site: SiteProfile, adminWorkspace: string, adminUser: string): void {
  f.put("setup", "INSERT INTO setup (id, workspace_id, completed_at) VALUES (1, ?, ?)", [adminWorkspace, ctx.start]);
  // An operator's hold for a dispute: a few rows on any site, so one stands for them all.
  f.put("audit_hold", "INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, ?)", [adminWorkspace, ctx.start]);
  for (let i = 0; i < Math.min(100, site.openInvites); i++) {
    const created = timeIn(rng, NOW - 7 * DAY + 60_000, NOW);
    f.put("invite", "INSERT INTO invite (id, email, code_hash, invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)", [
      ids.of(rng, "inv"), emailOf(rng, "invitee"), ids.hash(rng), adminUser, created, created + 7 * DAY,
    ]);
  }
  // Open sign-up (migration 0044, src/signup.ts): a site with SIGNUP=open holds a day's sign-up links (a
  // share of a day's sign-ins, as many as the open invites stand for), and one trial digest per account
  // deleted while on a trial. A new account made by signing up again after a removal has its trial end set.
  for (let i = 0; i < Math.min(100, site.openInvites); i++) {
    const at = timeIn(rng, NOW - DAY, NOW - 60_000);
    f.put("signup_code", "INSERT INTO signup_code (hash, email, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?)", [ids.hash(rng), emailOf(rng, "signup"), at, at + 900_000, rng.chance(0.7) ? at + 40_000 : null], true);
  }
  for (let i = 0; i < Math.min(100, site.openInvites); i++) {
    const started = timeIn(rng, ctx.start, NOW);
    f.put("trial_used", "INSERT INTO trial_used (address_hash, trial_started_at, expires_at) VALUES (?, ?, ?)", [ids.hash(rng), started, NOW + 365 * DAY], true);
  }
  f.exec("UPDATE workspace SET trial_ends_at = created_at WHERE id = (SELECT id FROM workspace ORDER BY created_at DESC LIMIT 1)", []);
  siteCounters(f, rng, ctx);
  fillMonitor(f, rng, ctx);
  fillJobs(f, adminUser);
}

/**
 * The scheduled jobs (migration 0037, src/jobs.ts), as a site whose admin has used the card: the five
 * rows of the schedule (the migration's own, written again here so every column is set somewhere: one
 * job changed and on trial, one paused, one with Run now waiting, one running), each job's newest 50
 * runs, the most kept, with a summary of counts as long as a billing sweep's, and the tick's one row.
 */
function fillJobs(f: Filler, adminUser: string): void {
  f.exec("DELETE FROM job_schedule", []);
  const slot = NOW - (NOW % 900_000);
  const rows: [string, number, number, number, string | null, number | null, number | null, number | null, string | null, number | null, string | null][] = [
    ["monitor", 1, 60, 0, null, null, null, null, null, null, null],
    ["billing-sweep", 1, 720, 555, adminUser, NOW - 3 * DAY, null, null, null, NOW - 60_000, adminUser],
    ["storage-sweep", 1, 1440, 570, null, null, null, NOW - 120_000, adminUser, null, null],
    ["audit-trim", 0, 1440, 585, adminUser, NOW - 2 * DAY, null, null, null, null, null],
    ["direct-sweep", 1, 15, 0, null, null, NOW - 30_000, null, null, null, null],
  ];
  for (const [job, enabled, every, at, by, changed, running, runAt, runBy, trialAt, trialBy] of rows) {
    // The paused one (the trim) says since when and by whom.
    const pausedAt = enabled === 0 ? NOW - 2 * DAY : null;
    f.put(
      "job_schedule",
      "INSERT INTO job_schedule (job, enabled, every_minutes, at_minute, changed_by, changed_at, paused_at, paused_by, claimed_slot, running_since, run_queued_at, run_queued_by, trial_queued_at, trial_queued_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [job, enabled, every, at, by, changed, pausedAt, pausedAt === null ? null : adminUser, slot, running, runAt, runBy, trialAt, trialBy],
    );
  }
  for (const [job] of rows) {
    for (let i = 0; i < 50; i++) {
      const started = NOW - (i + 1) * 3_600_000;
      f.put("job_history", "INSERT INTO job_history (job, started_at, ended_at, outcome, started_by, summary) VALUES (?, ?, ?, 'ok', 'timer', ?)", [job, started, started + 4_000, '{"looked":120,"warned":2,"held":1}'], true);
    }
  }
  f.put("job_tick", "INSERT INTO job_tick (id, last_at, prev_at, started_at, started_by) VALUES (1, ?, ?, ?, ?)", [NOW - 600_000, NOW - 1_500_000, NOW - 7 * DAY, adminUser]);
}

/**
 * The monitor's own rows (migration 0028, src/monitor.ts), as a site that has run it every hour:
 * its six checks, their history (a row an hour for its last 30 days at most), one closed incident
 * per group, a digest a day and a weekly mail for its last 90 days, its notes, the three timer
 * jobs and the record of the last mails.
 */
function fillMonitor(f: Filler, rng: Rng, ctx: Ctx): void {
  const checks = ["safety-copy", "restore-test", "timer-jobs", "outgoing-mail", "monitor", "sign-up-digest"];
  for (const name of checks) {
    f.put("monitor_check", "INSERT INTO monitor_check (name, level, interval_ms, result, text, at, since, logged_at) VALUES (?, ?, ?, 'ok', ?, ?, ?, ?)", [
      name, name === "sign-up-digest" ? "info" : "urgent", 3_600_000, rng.words(8).slice(0, 400), NOW - 60_000, Math.max(ctx.start, NOW - 10 * DAY), NOW - 60_000,
    ]);
  }
  const historyHours = Math.min(30 * 24, Math.floor((NOW - ctx.start) / 3_600_000));
  for (let h = 0; h < historyHours; h++) {
    for (const name of checks) f.put("monitor_history", "INSERT INTO monitor_history (name, result, text, at) VALUES (?, 'ok', ?, ?)", [name, rng.words(8).slice(0, 400), NOW - h * 3_600_000], true);
  }
  for (const grp of ["safety", "timer-jobs", "outgoing-mail", "monitor"]) {
    const opened = timeIn(rng, Math.max(ctx.start, NOW - 30 * DAY), NOW - 2 * DAY);
    f.put("monitor_alert", "INSERT INTO monitor_alert (grp, opened_at, mails, first_mail_at, last_mail_at, closed_at, recovery, tried, ok_runs, line, mailed_key, told, flips) VALUES (?, ?, 1, ?, ?, ?, 0, 1, 2, ?, ?, 'up', ?)", [
      grp, opened, opened + 60_000, opened + 60_000, opened + 3 * 3_600_000, rng.words(10).slice(0, 400), grp === "safety" ? "restore-test:failed-private" : `${grp}`, `${opened + 60_000},${opened + 3 * 3_600_000}`,
    ]);
  }
  const mailDays = Math.min(90, Math.floor((NOW - ctx.start) / DAY));
  for (let d = 1; d <= mailDays; d++) {
    const at = NOW - d * DAY + 3_600_000;
    const day = new Date(NOW - d * DAY).toISOString().slice(0, 10);
    // A send that failed once and went at the next run, now and then.
    const failedOnce = rng.chance(0.05);
    f.put("monitor_mail", "INSERT INTO monitor_mail (key, claimed_at, sent_at, failures, failed_at) VALUES (?, ?, ?, ?, ?)", [`digest:${day}`, at, at + 2_000, failedOnce ? 1 : 0, failedOnce ? at - 3_600_000 : null], true);
    if (new Date(NOW - d * DAY).getUTCDay() === 1) f.put("monitor_mail", "INSERT INTO monitor_mail (key, claimed_at, sent_at, failures, failed_at) VALUES (?, ?, ?, 0, NULL)", [`weekly:${day}`, at, at + 2_000], true);
  }
  for (const [key, value] of [["first-run", "1"], ["safety:seen", "1"], ["safety:last", "1"], ["safety:read", "1"], ["safety:healthy", "1"], ["digest:done", new Date(NOW - DAY).toISOString().slice(0, 10)], ["lastpass:private", "1"], ["lastpass:public", "1"]]) {
    f.put("monitor_note", "INSERT INTO monitor_note (key, value, at) VALUES (?, ?, ?)", [key, value, NOW - 3_600_000]);
  }
  for (let d = 0; d < Math.min(30, mailDays); d++) {
    const day = new Date(NOW - d * DAY).toISOString().slice(0, 10);
    for (const side of ["private", "public"]) f.put("monitor_note", "INSERT INTO monitor_note (key, value, at) VALUES (?, '1', ?)", [`pass:${side}:${day}`, NOW - d * DAY], true);
  }
  for (const job of ["billing-sweep", "storage-sweep", "monitor", "direct-sweep"]) {
    f.put("job_run", "INSERT INTO job_run (job, last_ran_at, last_ended_at) VALUES (?, ?, ?)", [job, NOW - 3_600_000, NOW - 3_500_000]);
  }
  f.put("mail_outcome", "INSERT INTO mail_outcome (id, last_tried_at, last_ok_at, last_failed_at, failed_in_a_row) VALUES (1, ?, ?, ?, 0)", [NOW - 60_000, NOW - 60_000, NOW - 5 * DAY]);
}

/**
 * The renewals of a paying workspace between `from` and `to`: each moves the paid period's end,
 * which src/billing.ts writes with a billing_changed line, and leaves the notices the app acted
 * on in stripe_event (only those are stored; the others are answered and forgotten).
 */
function renewals(f: Filler, rng: Rng, ctx: Ctx, p: Profile, ws: string, from: number, to: number): void {
  const n = rng.count((p.renewalsPerMonth * Math.max(0, to - from)) / MONTH);
  for (let i = 0; i < n; i++) {
    const at = timeIn(rng, from, to);
    audit(f, rng, ctx, at, { event: "billing_changed", workspaceId: ws, detail: { status: "active", was: "active", cancelling: 0, linked: 0 } }, true);
    for (let k = 0; k < p.noticesPerRenewal; k++) f.put("stripe_event", "INSERT INTO stripe_event (id, received_at) VALUES (?, ?)", [`evt_${rng.alnum(24)}`, at + k * 1_000], true);
  }
}

/**
 * What one deleted account left: its audit lines and its payment notices. Account removal
 * (src/account-removal.ts) deletes the account's own rows but never the audit record, and
 * stripe_event names no workspace, so both stay. The account lived from the start of the months
 * until a time spread over them, did what the profile says while it lived, and its deletion
 * was recorded. Counted apart, as rows that grow with the square of the months.
 */
function fillGhost(f: Filler, rng: Rng, p: Profile, ctx: Ctx, adminUser: string): void {
  f.ghost = true;
  try {
    const ws = ids.of(rng, "ws");
    const uid = ids.of(rng, "usr");
    const born = ctx.start;
    const gone = timeIn(rng, born + DAY, NOW);
    const life = (perMonth: number) => {
      const n = rng.count(perMonth * ((gone - born) / MONTH));
      return Array.from({ length: n }, () => timeIn(rng, born, gone));
    };
    audit(f, rng, ctx, born, { event: "invite_accepted", userId: uid, workspaceId: ws, subject: ids.of(rng, "inv") }, true);
    audit(f, rng, ctx, born, { event: "signin", userId: uid, workspaceId: ws, subject: ids.of(rng, "ses") }, true);
    for (const t of ctx.terms) if (t.at < gone) audit(f, rng, ctx, Math.max(born, t.at), { event: "terms_agreed", userId: uid, workspaceId: ws, subject: t.id }, true);
    for (const at of life(p.signInsPerMonth)) {
      audit(f, rng, ctx, at, { event: "signin_link_sent", userId: uid, workspaceId: ws }, true);
      audit(f, rng, ctx, at + 45_000, { event: "signin", userId: uid, workspaceId: ws, subject: ids.of(rng, "ses") }, true);
    }
    // Viewer sign-ins only for an account that had something restricted.
    const restrictedTours = p.tours * p.publishedShare * p.restrictedTourShare;
    const restrictedItems = (p.images + p.clips) * p.restrictedItemShare;
    if (rng.chance(1 - Math.exp(-(restrictedTours + restrictedItems)))) {
      for (const at of life(p.viewerSignInsPerMonth)) {
        audit(f, rng, ctx, at, { event: "viewer_link_sent", subject: ids.of(rng, "vco") }, true);
        audit(f, rng, ctx, at + 60_000, { event: "viewer_signin", subject: ids.of(rng, "vse") }, true);
      }
    }
    const tokens = rng.count(p.connectedComputers) + life(p.tokenRevokesPerMonth).length;
    for (let i = 0; i < tokens; i++) {
      const at = timeIn(rng, born, gone);
      const tok = ids.of(rng, "tok");
      const request = ids.of(rng, "crq");
      audit(f, rng, ctx, at, { event: "connection_confirmed", userId: uid, workspaceId: ws, subject: tok, detail: { request } }, true);
      audit(f, rng, ctx, at + 5_000, { event: "connection_collected", userId: uid, workspaceId: ws, subject: tok, detail: { request } }, true);
    }
    if (p.tours > 0) {
      for (const at of life(p.accessChangesPerMonth)) {
        audit(f, rng, ctx, at, { event: "tour_access_changed", userId: uid, workspaceId: ws, subject: ids.of(rng, "tour"), detail: { from: "public", to: "people", viewers_before: 0, viewers: 1, by: "session" } }, true);
      }
    }
    for (const at of life(p.exportsPerMonth)) audit(f, rng, ctx, at, { event: "data_exported", userId: uid, workspaceId: ws }, true);
    for (const at of life(p.otherAuditPerMonth)) audit(f, rng, ctx, at, { event: "signout", userId: uid, workspaceId: ws, subject: ids.of(rng, "ses") }, true);
    if (rng.chance(p.payingShare)) {
      const paid = timeIn(rng, born, Math.min(gone, born + 30 * DAY));
      audit(f, rng, ctx, paid, { event: "billing_checkout_started", userId: uid, workspaceId: ws }, true);
      audit(f, rng, ctx, paid + 60_000, { event: "billing_changed", workspaceId: ws, detail: { status: "active", was: "none", cancelling: 0, linked: 1 } }, true);
      renewals(f, rng, ctx, p, ws, paid, gone);
      // An admin's delete names the admin by username (rework round 5, K2 and K6); the measured admin has none.
      audit(f, rng, ctx, gone - 60_000, { event: "billing_cancelled_for_deletion", userId: adminUser, workspaceId: ws, detail: { checkout: 0, actor: null } }, true);
    }
    audit(f, rng, ctx, gone, { event: "account_deleted", userId: adminUser, workspaceId: ws, subject: uid }, true);
  } finally {
    f.ghost = false;
  }
}

/** Buckets a workspace's own requests count under (src/rate.ts), with their windows. */
const WORKSPACE_BUCKETS = [
  LIMITS_SIGNIN.linkRecipient, LIMITS_SIGNIN.linkRecipientDay, LIMITS_SIGNIN.linkNetwork, LIMITS_SIGNIN.codeNetwork,
  LIMITS_MEDIA.create, LIMITS_MEDIA.part, LIMITS_MEDIA.preview, LIMITS_BILLING.state, LIMITS_BILLING.checkoutState,
  LIMITS_VIEWER.linkRecipient, LIMITS_CONNECT.startNetwork,
];

/**
 * Tours: one upload per chapter, committed as src/uploads.ts commits it; published ones with
 * their snapshot as src/publish.ts builds it. Returns the restricted tours' viewer lists and the ids.
 */
function fillTours(f: Filler, rng: Rng, p: Profile, ws: string, created: number, count: number): { tourTargets: { target: string; emails: string[] }[]; tourIds: string[] } {
  const tourTargets: { target: string; emails: string[] }[] = [];
  const tourIds: string[] = [];
  for (let t = count; t > 0; t--) {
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
        const sha256 = ids.hash(rng);
        f.put("step", `INSERT INTO step (id, tour_id, chapter_id, position, image_key, image_type, width, height, bytes, click_x, click_y, spotlight, notes, card, advance, zoom, sha256)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
          stepId, tourId, chapterId, i, key, type, s.width, s.height, s.bytes, s.click?.x ?? null, s.click?.y ?? null, json01(s.spotlight), JSON.stringify(s.notes), json01(s.card), s.advance, zoom, sha256,
        ]);
        draft.push({
          title: m.title, slug, draft_version: chapters, spotlight_dim: m.spotlight_dim, theme: JSON.stringify(m.theme), t_zoom: JSON.stringify(m.zoom), cover: json01(m.cover), cta: json01(m.cta), end_card: json01(m.end),
          autoplay: JSON.stringify(m.autoplay), logo_key: logoKey, logo_type: logoType, c_id: chapterId, c_title: u.m.title, c_description: null, s_id: stepId, image_key: key, s_sha256: sha256, image_type: type,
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
      // Where each live file was copied from, as a publish records it (migration 0040).
      for (const c of copies) f.put("snapshot_object", "INSERT INTO snapshot_object (tour_id, image_key, source_key, source_sha256) VALUES (?, ?, ?, ?)", [tourId, c.to, c.from, c.sha256 ?? null]);
      // The version this one replaced, kept for 30 days (migration 0042, src/kept.ts): its text, every live key it shares, and one changed picture of its own.
      const keptId = `pub_${rng.hex(24)}`;
      const keptAt = publishedAt;
      f.put("kept_version", "INSERT INTO kept_version (tour_id, publish_id, data, private_data, published_at, steps, draft_version, kept_at, keep_until, verified) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)", [
        tourId, keptId, restricted ? RESTRICTED_STUB : data, restricted ? data : null, Math.max(0, publishedAt - DAY), draft.length, Math.max(1, chapters - 1), keptAt, keptAt + KEEP_MS,
      ]);
      for (const c of copies.slice(1)) f.put("kept_object", "INSERT INTO kept_object (tour_id, publish_id, image_key, source_key, source_sha256) VALUES (?, ?, ?, ?, ?)", [tourId, keptId, c.to, c.from, c.sha256 ?? null]);
      const own = copies[0];
      if (own !== undefined) f.put("kept_object", "INSERT INTO kept_object (tour_id, publish_id, image_key, source_key, source_sha256) VALUES (?, ?, ?, ?, ?)", [tourId, keptId, (restricted ? "v/" : "p/") + rng.hex(16) + own.to.slice(own.to.lastIndexOf(".")), own.from, ids.hash(rng)]);
      // The workspace's last tour (the loop counts down) is published with a picture hidden in the web
      // editor since, waiting for its next publish (migration 0043): the original's key on its list.
      // No draw of the generator, so the rest of the fill is as before.
      if (t === 1 && copies.length > 0) f.exec("UPDATE tour SET hidden_keys = ? WHERE id = ?", [JSON.stringify([copies[0].from]), tourId]);
    }
    if (restricted) {
      const emails = [...new Set(Array.from({ length: Math.max(1, rng.count(p.viewersPerRestrictedTour)) }, () => emailOf(rng, "viewer")))];
      for (const e of emails) f.put("tour_viewer", "INSERT INTO tour_viewer (tour_id, email, created_at) VALUES (?, ?, ?)", [tourId, e, publishedAt ?? made]);
      tourTargets.push({ target: slug, emails });
    }
  }
  return { tourTargets, tourIds };
}

/**
 * One workspace and everything it holds, as after `ctx.months` of use. Returns its ids for the
 * site rows (the first workspace is the admin's).
 */
export function fillWorkspace(f: Filler, rng: Rng, p: Profile, index: number, ctx: Ctx): { workspaceId: string; userId: string; created: number } {
  const ws = ids.of(rng, "ws");
  const uid = ids.of(rng, "usr");
  const created = ctx.start + rng.int(0, DAY - 1);
  const username = `user${index}${rng.b32(3)}`;
  const email = emailOf(rng, `owner${index}`);

  // The workspace, its account, membership and sign-in method: an accepted invite (src/invites.ts).
  const wsStmt = newWorkspaceStatement({ config: { billing: BILLING_ON } }, ws, username, created);
  f.put("workspace", wsStmt.sql, wsStmt.params);
  // The fourth workspace pays on the Personal plan whatever the seed, so the columns of migration
  // 0030 are set in every fill of four or more; so does every fourth one that pays. Chosen by number,
  // not drawn. Forcing the fourth to pay changes the random draws after this point for that
  // workspace when it would not have paid (its own seed; every other workspace's rows are as before).
  const paying = rng.chance(p.payingShare) || index === 3;
  const personal = paying && index % 4 === 3;
  if (paying) {
    // As src/billing.ts writes a linked subscription and its last confirmation (UPDATE, so it does not count a row).
    f.exec(
      `UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'active', ${personal ? "subscription_plan = NULL, subscription_plan_personal = 1" : "subscription_plan = 'monthly'"}, subscription_period_end = ?, subscription_cancel_at = NULL, subscription_cancel_at_period_end = 0, subscription_ended_at = NULL, billing_checked_at = ?, billing_check_ok = 1, billing_confirmed_until = ?, ${PAID_COLUMNS(personal)} WHERE id = ?`,
      [`cus_${rng.alnum(14)}`, `sub_${rng.alnum(24)}`, NOW + rng.int(1, 30) * DAY, NOW - rng.int(1, 3_600_000), NOW + DAY, ws],
    );
  }
  f.put("user", "INSERT INTO user (id, workspace_id, email, created_at, username, status, is_admin) VALUES (?, ?, ?, ?, ?, 'active', ?)", [uid, ws, email, created, username, index === 0 ? 1 : 0]);
  f.put("membership", "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", [ws, uid, created]);
  f.put("signin_method", "INSERT INTO signin_method (user_id, kind, created_at) VALUES (?, 'email_link', ?)", [uid, created]);
  // A plan the admin gave for free (migration 0050, src/admin-edit.ts): the second workspace, chosen by number so the
  // columns are set in every fill of two or more, with an end date and its one audit row. A rare, one-off change by the
  // admin, so the profiles need no rate of their own for it.
  if (index === 1) {
    f.exec("UPDATE workspace SET granted_plan = 'essentials', granted_until = ?, granted_at = ? WHERE id = ?", [NOW + 180 * DAY, created + DAY, ws]);
    audit(f, rng, ctx, created + DAY, { event: "plan_granted", userId: uid, workspaceId: ws, subject: ws, detail: { plan: "essentials", plan_was: "none", until: NOW + 180 * DAY, until_was: null, actor: null } }, true);
  }
  // Accepting the invite signs the new account in, in the same batch (src/invites.ts).
  audit(f, rng, ctx, created, { event: "invite_accepted", userId: uid, workspaceId: ws, subject: ids.of(rng, "inv") }, false);
  audit(f, rng, ctx, created, { event: "signin", userId: uid, workspaceId: ws, subject: ids.of(rng, "ses") }, false);
  // The credit line's switch (migration 0031, src/credit.ts): the first workspace (the admin's, exempt) and every fifth
  // switch the line off a day after they are made, with its one audit row. Chosen by number, not drawn, so the column is
  // set in every fill; a switch is a rare, one-off change, so the profiles need no rate of their own for it.
  if (index % 5 === 0) {
    f.exec("UPDATE workspace SET credit_line_off = 1 WHERE id = ?", [ws]);
    audit(f, rng, ctx, created + DAY, { event: "credit_line_changed", userId: uid, workspaceId: ws, detail: { hidden: 1 } }, true);
  }
  // The workspace's brand (migration 0032, src/workspace-brand.ts): the same workspaces send a logo
  // and set a link and one colour two days after they are made, with their two audit rows (only
  // the rows are measured, not the logo's file). Chosen by number, its values made from the
  // workspace's id and nothing drawn, so every column is set in every fill and the draws after it
  // are as before; a brand is a one-off change too, so the profiles need no rate of their own.
  if (index % 5 === 0) {
    const name = `${ws.slice(3, 27)}${"0".repeat(8)}`;
    f.exec(
      "UPDATE workspace SET brand_logo_key = ?, brand_logo_type = 'png', brand_logo_bytes = 24000, brand_logo_width = 400, brand_logo_height = 80, brand_logo_hash = ?, brand_link = ?, brand_color_mode = 'one', brand_color = '#0f766e' WHERE id = ?",
      [`brand/${ws}/${name}.png`, name, `https://www.w${index}.example/`, ws],
    );
    audit(f, rng, ctx, created + 2 * DAY, { event: "brand_logo_set", userId: uid, workspaceId: ws }, true);
    audit(f, rng, ctx, created + 2 * DAY, { event: "brand_changed", userId: uid, workspaceId: ws }, true);
    // The own stamp (migration 0033): the same workspaces put their logo in the top left corner, with its one audit row;
    // every other one of them as a rectangle (migration 0035), the rest keeping the default pill.
    f.exec("UPDATE workspace SET brand_stamp = 1, brand_stamp_corner = 'tl', brand_stamp_shape = ? WHERE id = ?", [index % 10 === 0 ? "rectangle" : "pill", ws]);
    audit(f, rng, ctx, created + 2 * DAY, { event: "brand_stamp_changed", userId: uid, workspaceId: ws }, true);
  }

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
  // The browsers signed in now: a session lasts 30 days after its last use and ends 90 days
  // after it was made (src/sessions.ts). Signed-out ones are kept 30 days more before the sweep.
  const sessions = rng.count(p.liveSessions * windowFill("session", ctx));
  for (let i = 0; i < sessions; i++) {
    const born = timeIn(rng, Math.max(created, NOW - 89 * DAY), NOW - 60_000);
    const used = timeIn(rng, Math.max(born, NOW - 29 * DAY), NOW);
    f.put("session", "INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      ids.of(rng, "ses"), uid, ids.hash(rng), sessionLabel(null), born, used, Math.min(used + SESSION_MS, born + 90 * DAY),
    ], true);
  }
  const revoked = rng.count(p.liveSessions * 0.25 * windowFill("session", ctx));
  for (let i = 0; i < revoked; i++) {
    const born = timeIn(rng, Math.max(created, NOW - 60 * DAY), NOW - 120_000);
    const gone = timeIn(rng, Math.max(born, NOW - 29 * DAY), NOW);
    f.put("session", "INSERT INTO session (id, user_id, hash, label, created_at, last_used_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      ids.of(rng, "ses"), uid, ids.hash(rng), sessionLabel(null), born, gone, Math.min(gone + SESSION_MS, born + 90 * DAY), gone,
    ], true);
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

  const { tourTargets, tourIds } = fillTours(f, rng, p, ws, created, rng.count(p.tours));

  // Shared images and clips (src/media.ts), with their parts, previews and viewer lists (src/media-access.ts).
  // The workspace's first image has had its file replaced (Plan 7d P7, migration 0041): its current
  // claims were moved from the replace (home), the replace is recorded as its last (last_replace), and
  // one claim of the old file is still kept for its grace (retired_at); and it has one more replace
  // open, a row of its own naming it. All of it is made from the item's id and time, with no random
  // number, so every other row of the fill stays as it was.
  const itemTargets: { target: string; emails: string[] }[] = [];
  let replacedOne = false;
  const item = (kind: "image" | "clip") => {
    const id = ids.of(rng, "med");
    const replaced = kind === "image" && !replacedOne;
    if (replaced) replacedOne = true;
    const replaceId = replaced ? derivedItemId(id, 1) : null;
    const contentType = kind === "image" ? rng.pick(["image/png", "image/png", "image/jpeg"]) : rng.pick(["video/mp4", "video/mp4", "image/gif"]);
    const bytes = Math.min(kind === "image" ? 10 * 1024 * 1024 : 50 * 1024 * 1024, rng.around(kind === "image" ? p.imageBytes : p.clipBytes, 1_000));
    const parts = partsOf(bytes);
    const [w, h] = rng.pick(SCREENS);
    const restricted = rng.chance(p.restrictedItemShare);
    const linkId = rng.b32(20);
    const privateLink = restricted ? rng.b32(20) : null;
    const at = timeIn(rng, created, NOW - 60_000);
    f.put("media", `INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at, access, private_link_id, last_replace)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?)`, [
      id, ws, linkId, kind, contentType, bytes, parts, w, h, kind === "clip" ? rng.int(3_000, 180_000) : null, rng.chance(p.itemTitleShare) ? rng.words(rng.around(30)) : null, at, at + 20_000,
      restricted ? "people" : "public", privateLink, replaceId,
    ]);
    for (let n = 0; n < parts; n++) {
      f.put("media_object", "INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current, home) VALUES (?, ?, ?, NULL, ?, ?, ?, 1, ?)", [
        id, rng.hex(24), n, n < parts - 1 ? PART_BYTES : bytes - PART_BYTES * (parts - 1), at, at + 1_000, replaceId,
      ]);
    }
    if (replaced) {
      // The old file's first part, swapped out by the replace and kept for its grace.
      f.put("media_object", "INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current, retired_at) VALUES (?, ?, 0, NULL, ?, ?, ?, 0, ?)", [
        id, id.slice(4), Math.min(PART_BYTES, bytes), at - 60_000, at - 59_000, at + 20_000,
      ]);
      // A second replace of its file, still open.
      const open = derivedItemId(id, 2);
      f.put("media", `INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at, replaces)
                      VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?, NULL, NULL, 'uploading', ?, NULL, ?)`, [open, ws, derivedLinkId(open), contentType, bytes, parts, w, h, NOW - 120_000, id]);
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
      // A token's change is the row of the account the token belongs to (rework round 4, H1).
      audit(f, rng, ctx, at, { event: "media_access_changed", userId: uid, workspaceId: ws, subject: id, detail: { from: "public", to: "people", viewers_before: 0, viewers: emails.length, by: "token", at: "creation", token_id: ids.of(rng, "tok") } }, false);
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
    f.put(
      "stripe_checkout",
      `INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, paid_noted_at, plan, plan_personal, price_id, price_amount, price_currency, price_interval) VALUES (?, ?, ?, ?, ?, ${personal ? "NULL, 1" : "'monthly', NULL"}, ${SHOWN_VALUES(personal)})`,
      [`cs_${rng.alnum(63)}`, ws, at, at + DAY, at + 120_000],
    );
    audit(f, rng, ctx, at, { event: "billing_checkout_started", userId: uid, workspaceId: ws }, false);
    audit(f, rng, ctx, at + 60_000, { event: "billing_changed", workspaceId: ws, detail: { status: "active", was: "none", cancelling: 0, linked: 1 } }, false);
    renewals(f, rng, ctx, p, ws, at, NOW);
  }
  if (rng.chance(p.billingWarningShare)) {
    // A lapsed payment's removal warnings, 30 and 7 days before (src/billing-sweep.ts).
    const removalAt = NOW + rng.int(1, 6) * DAY;
    const mail = ids.hash(rng);
    for (const stage of [30, 7]) {
      const at = removalAt - stage * DAY;
      f.put("billing_warning", "INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [ws, removalAt, stage, mail, at, at + 1_000, at]);
      // With the removal day the mail named, as the sweep records it (rework round 5).
      audit(f, rng, ctx, at, { event: "billing_warning_sent", workspaceId: ws, subject: uid, detail: { stage, kind: "lapsed", named: removalAt } }, false);
    }
    // A fifth of those had their content removed a year ago and keep their account (migration 0047):
    // the mark, and the dormant account's first warning, 365 days before its removal day.
    if (rng.chance(0.2)) {
      const gone = NOW - 366 * DAY;
      f.exec("UPDATE workspace SET content_removed_at = ? WHERE id = ?", [gone, ws]);
      const accountDay = gone + 731 * DAY;
      const at = accountDay - 365 * DAY;
      f.put("dormant_warning", "INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [ws, accountDay, 365, mail, at, at + 1_000, accountDay]);
      audit(f, rng, ctx, at, { event: "billing_warning_sent", workspaceId: ws, subject: uid, detail: { stage: 365, kind: "dormant" } }, false);
    }
  }
  if (rng.chance(p.storageMailShare)) {
    // A low storage mail (80%), sometimes the full one too (src/storage-alert.ts).
    for (const stage of rng.chance(0.3) ? [80, 100] : [80]) {
      const at = timeIn(rng, created, NOW);
      f.put("storage_mail", "INSERT INTO storage_mail (workspace_id, stage, email_sha256, claimed_at, sent_at) VALUES (?, ?, ?, ?, ?)", [ws, stage, ids.hash(rng), at, at + 2_000]);
      audit(f, rng, ctx, at, { event: "storage_mail_sent", workspaceId: ws, subject: uid, detail: { stage } }, false);
    }
    // As often, a few items deleted in the last day, and a deletion notice once (src/deletion-notice.ts).
    for (let i = 0; i < 3; i++) f.put("item_deletion", "INSERT INTO item_deletion (workspace_id, at, kind, item_id, by_token) VALUES (?, ?, 'tour', ?, ?)", [ws, NOW - rng.int(1, 20) * 3_600_000, ids.of(rng, "tour"), i === 0 ? `tok_${"0".repeat(24)}` : null]);
    f.put("deletion_notice", "INSERT INTO deletion_notice (workspace_id, sent_at) VALUES (?, ?)", [ws, timeIn(rng, created, NOW)]);
  }
  // The ideas board (migration 0052, src/ideas.ts), on a site that runs it: as often as a low storage mail, an idea of
  // the account's with its own vote, made public and set on the roadmap; a second one merged into it, its text once
  // edited (idea_change), and one declined with a reason. Rows as the board's routes write them.
  if (rng.chance(p.storageMailShare)) {
    const at = timeIn(rng, created, NOW);
    const kept = ids.of(rng, "idea");
    const merged = ids.of(rng, "idea");
    const declined = ids.of(rng, "idea");
    const idea = "INSERT INTO idea (id, title, body, area, state, status, version, author_id, decline_reason, merged_into, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    f.put("idea", idea, [kept, rng.words(rng.around(40)).slice(0, 100), rng.words(rng.around(300)).slice(0, 2000), "dashboard", "public", "planned", "1.4", uid, null, null, at, at + 60_000]);
    f.put("idea", idea, [merged, rng.words(rng.around(40)).slice(0, 100), rng.words(rng.around(300)).slice(0, 2000), "tours", "merged", "under_review", null, uid, null, kept, at + 1_000, at + 120_000]);
    f.put("idea", idea, [declined, rng.words(rng.around(40)).slice(0, 100), rng.words(rng.around(300)).slice(0, 2000), "other", "declined", "under_review", null, uid, rng.words(rng.around(60)).slice(0, 300), null, at + 2_000, at + 180_000]);
    f.put("idea_vote", "INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, ?)", [kept, uid, at]);
    f.put("idea_change", "INSERT INTO idea_change (audit_id, idea_id, field, before, after, at) VALUES (?, ?, 'title', ?, ?, ?)", [ids.of(rng, "aud"), merged, rng.words(rng.around(40)).slice(0, 100), rng.words(rng.around(40)).slice(0, 100), at + 90_000]);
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
    // The upload addresses (migration 0034, src/direct-record.ts) of the steps still to come, as an
    // upload sent straight to the store holds them: at most MAX_OPEN_PUTS at a time. Made from the
    // values above, with no draw of their own, so every other row of the fill is as it was.
    for (let n = sent + 1; n <= Math.min(m.steps.length, sent + MAX_OPEN_PUTS); n++) {
      const s = m.steps[n - 1];
      const type = s.image.endsWith(".png") ? "png" : "jpg";
      const claim = `${up.slice(3, 25)}${String(n % 100).padStart(2, "0")}`;
      const made = NOW - 30_000;
      f.put("direct_put", "INSERT INTO direct_put (id, workspace_id, owner_kind, owner_id, n, claim, key, bytes, sha256, content_type, created_at, expires_at) VALUES (?, ?, 'upload', ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
        `put_${claim}`, ws, up, n, claim, claimedStepKey(up, n, claim, type), Math.min(2_000_000, Math.max(1, s.bytes)), `${ws.slice(3)}${up.slice(3)}${ws.slice(3)}`.slice(0, 64), type === "png" ? "image/png" : "image/jpeg", made, made + DIRECT_LIFETIME_SECONDS * 1000 + SIGN_MARGIN_MS,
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
  return { workspaceId: ws, userId: uid, created };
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

/** Deletes the tours of one workspace with everything that hangs off them, child rows first. */
function deleteTours(f: Filler, ws: string): number {
  const owned = "IN (SELECT id FROM tour WHERE workspace_id = ?)";
  for (const table of ["kept_object", "kept_version", "snapshot_object", "snapshot", "tour_viewer", "step", "chapter"]) f.forget(table, f.exec(`DELETE FROM ${table} WHERE tour_id ${owned}`, [ws]));
  const n = f.exec("DELETE FROM tour WHERE workspace_id = ?", [ws]);
  f.forget("tour", n);
  return n;
}

export type FillOptions = {
  /** Share of workspaces whose tours are deleted and made again after the fill (--churn). */
  churn?: number;
  site?: SiteProfile;
};

/**
 * Fills `db` with `workspaces` accounts of profile `p`, in transactions of 200 accounts, with
 * what the accounts deleted over the months left behind. With `churn`, a share of the
 * workspaces then has its tours deleted and made again, as real use deletes and adds tours.
 */
export function fill(db: NodeDb, p: Profile, workspaces: number, months: number, seed: number, opts: FillOptions = {}): Map<string, RowCount> {
  const site = opts.site ?? SITE_DEFAULTS;
  const f = new Filler(db);
  // Speed only: no file sync while filling a throwaway file, and a page cache of 256 MB.
  db.raw.exec("PRAGMA synchronous = OFF");
  db.raw.exec("PRAGMA cache_size = -262144");
  const siteRng = makeRng(hash32(`${seed}/${p.name}/${months}/site`));
  const start = NOW - months * MONTH;
  const versions = 1 + Math.floor((site.termsVersionsPerYear * months) / 12);
  const terms = Array.from({ length: versions }, (_, i) => ({ id: ids.of(siteRng, "trm"), at: i === 0 ? start : start + Math.floor((i * (NOW - start)) / versions) }));
  const ctx: Ctx = { months, start, terms, deps: { db, now: () => NOW } as unknown as Deps };
  const BATCH = 200;
  const made: { workspaceId: string; created: number }[] = [];
  let admin = "";
  const inBatches = (count: number, one: (i: number) => void) => {
    for (let from = 0; from < count; from += BATCH) {
      db.raw.exec("BEGIN");
      try {
        for (let i = from; i < Math.min(count, from + BATCH); i++) one(i);
        db.raw.exec("COMMIT");
      } catch (err) {
        if (db.raw.isTransaction) db.raw.exec("ROLLBACK");
        throw err;
      }
    }
  };
  inBatches(workspaces, (i) => {
    if (i === 0) fillSiteFirst(f, siteRng, ctx, site);
    const w = fillWorkspace(f, makeRng(workspaceSeed(seed, p.name, months, i)), p, i, ctx);
    if (i === 0) {
      fillSiteAfter(f, siteRng, ctx, site, w.workspaceId, w.userId);
      admin = w.userId;
    }
    made.push(w);
    // The accounts deleted over the months, one for every live one by the profile's yearly share
    // (the live ones replace them), each with what it left behind. A stream of its own, so the
    // live rows do not change with the share.
    const ghosts = makeRng(workspaceSeed(seed, `${p.name}/deleted`, months, i));
    for (let g = ghosts.count((p.churnShare * months) / 12); g > 0; g--) fillGhost(f, ghosts, p, ctx, admin);
  });
  const churn = opts.churn ?? 0;
  if (churn > 0) {
    const churnRng = makeRng(hash32(`${seed}/${p.name}/${months}/churn`));
    const chosen = made.filter(() => churnRng.chance(churn));
    inBatches(chosen.length, (i) => {
      const w = chosen[i];
      const n = deleteTours(f, w.workspaceId);
      fillTours(f, makeRng(workspaceSeed(seed, `${p.name}/churn`, months, i)), p, w.workspaceId, w.created, n);
    });
  }
  db.raw.exec("PRAGMA synchronous = FULL");
  return f.rows;
}

export type TableSize = { table: string; rows: number; tableBytes: number; indexBytes: number; bytes: number; pages: number };
export type Measured = { fileBytes: number; pageSize: number; pageCount: number; freePages: number; method: "dbstat" | "estimate"; tables: TableSize[]; schemaBytes: number; vacuumed: boolean };

/**
 * The file's size and what every table and index takes, after a checkpoint, so the whole
 * database is in the file. With `vacuum`, after a VACUUM (and a second checkpoint): every page
 * rewritten full. Without, as the fill left it: the live-like figure, since the app never runs
 * VACUUM and sets no auto_vacuum, so its indexes on random text keys stay part-empty and pages
 * freed by deletes stay in the file.
 */
export function measure(db: NodeDb, path: string, opts: { vacuum: boolean }): Measured {
  db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  if (opts.vacuum) {
    db.raw.exec("VACUUM");
    db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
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
  return { fileBytes: statSync(path).size, pageSize, pageCount, freePages, method, tables: [...sizes.values()], schemaBytes, vacuumed: opts.vacuum };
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

export type SizeResult = { workspaces: number; seconds: { fill: number; measure: number }; rows: Record<string, RowCount>; live: Measured; vacuumed: Measured };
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
/** The arithmetic on one basis: the files as the fill left them (live), or after a VACUUM. */
export type Basis = {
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
};
export type ProfileResult = { profile: Profile; sizes: SizeResult[]; scaledDown: boolean; live: Basis; vacuumed: Basis };

function basisOf(sorted: SizeResult[], which: "live" | "vacuumed", emptyBytes: number, months: number): Basis {
  const largest = sorted[sorted.length - 1];
  const m = largest[which];
  const bytesPerWs = perWorkspace(m.fileBytes, emptyBytes, largest.workspaces);
  const slope =
    sorted.length >= 2
      ? marginal({ workspaces: sorted[sorted.length - 2].workspaces, bytes: sorted[sorted.length - 2][which].fileBytes }, { workspaces: largest.workspaces, bytes: m.fileBytes })
      : bytesPerWs;
  const intercept = m.fileBytes - slope * largest.workspaces;
  const projected = project(intercept, slope, TARGET_WORKSPACES);
  const dataBytes = m.tables.reduce((s, t) => s + t.bytes, 0);
  const tables: TableResult[] = m.tables
    .map((t) => {
      const plan = TABLE_PLAN[t.table] ?? { kind: "unknown", why: "not in the plan" };
      return {
        table: t.table, kind: plan.kind, why: plan.why, rows: t.rows, rowsPerWorkspace: t.rows / largest.workspaces, bytes: t.bytes, tableBytes: t.tableBytes, indexBytes: t.indexBytes,
        bytesPerWorkspace: t.bytes / largest.workspaces, shareOfData: t.bytes / dataBytes, empty: t.rows === 0,
      };
    })
    .sort((a, b) => b.bytes - a.bytes);
  // The tables whose size depends on time: their bytes per workspace and at 50,000 after 12 and
  // 36 months, extrapolated from the measured months (see rowsAt), not filled at those months.
  const time: TimeResult[] = [];
  const totalAt: Record<string, number> = {};
  for (const mo of SHOWN_MONTHS) totalAt[String(mo)] = projected;
  for (const t of m.tables) {
    const plan = TABLE_PLAN[t.table] as (typeof TABLE_PLAN)[string] | undefined;
    if (plan === undefined || (plan.kind !== "grows" && plan.kind !== "window")) continue;
    const counted = largest.rows[t.table] ?? { fixed: 0, time: 0, ghost: 0 };
    const perWs: Record<string, number> = { [String(months)]: t.bytes / largest.workspaces };
    const at50k: Record<string, number> = {};
    for (const mo of SHOWN_MONTHS) {
      const then = bytesAt(t.bytes, t.rows, rowsAt(counted, plan, months, mo));
      perWs[String(mo)] = then / largest.workspaces;
      at50k[String(mo)] = perWs[String(mo)] * TARGET_WORKSPACES;
      totalAt[String(mo)] += (then - t.bytes) * (TARGET_WORKSPACES / largest.workspaces);
    }
    time.push({ table: t.table, kind: plan.kind, perWorkspace: perWs, projected50k: at50k });
  }
  time.sort((a, b) => (b.perWorkspace["36"] ?? 0) - (a.perWorkspace["36"] ?? 0));
  return { emptyBytes, bytesPerWorkspace: bytesPerWs, marginalPerWorkspace: slope, interceptBytes: intercept, projected, share: shareOf(projected), fit: workspacesThatFit(Math.max(0, intercept), slope), tables, time, totalAt };
}

/** What the run found, from the measured sizes, on both bases; the live one is the headline. */
export function analyse(profile: Profile, sizes: SizeResult[], empty: { live: number; vacuumed: number }, months: number, scaledDown: boolean): ProfileResult {
  const sorted = [...sizes].sort((a, b) => a.workspaces - b.workspaces);
  return { profile, sizes: sorted, scaledDown, live: basisOf(sorted, "live", empty.live, months), vacuumed: basisOf(sorted, "vacuumed", empty.vacuumed, months) };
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
  signInsPerMonth: "browser sign-ins a month: a session slides 30 days after its last use and ends at 90 days; the desktop app uses a token, not a session",
  liveSessions: "signed-in browsers at once (a quarter as many signed-out ones are kept 30 days)",
  viewerSignInsPerMonth: "viewer sign-ins a month (restricted tours and items)",
  tokenRevokesPerMonth: "computers dropped a month (tokens kept, revoked)",
  accessChangesPerMonth: "access changes a month",
  exportsPerMonth: "downloads of all data a month",
  renewalsPerMonth: "renewals a month of a paying workspace (each a billing_changed line)",
  noticesPerRenewal: "payment notices stored per renewal (only those the app acts on)",
  churnShare: "accounts deleted a year, as a share of the live ones; their audit lines and payment notices stay",
  otherAuditPerMonth: "other audit lines a month",
  activeDayShare: "share of workspaces active on a given day",
  rateCountersPerActiveDay: "rate counter rows an active day leaves",
};

/** The limits of the fill that the reports must say, in plain words. */
const CAVEATS = [
  "Every workspace is assumed to be the full --months old; a real site has younger accounts, which hold less of what grows with time.",
  "The 12- and 36-month figures are linear extrapolations from the measured months (what deleted accounts left grows with the square of the months), not fills at those months.",
  "The headline is the live-like file, as the fill left it: the app never runs VACUUM and sets no auto_vacuum. The vacuumed figure is the floor a VACUUM would reach.",
  "The fill inserts each workspace's rows together and deletes nothing (unless --churn): its text keys are random, as real ids are, so indexes split as real inserts split them, but no page is freed or half-emptied by deletes. Real use sweeps sessions, codes and counters and deletes tours and uploads, which leaves free and part-empty pages, so the live figure is a lower bound for a database that has never been vacuumed.",
  "Deleted accounts are counted by churnShare: their audit lines and payment notices stay (account removal keeps them).",
];

/** The columns of the time table: the measured months (when not shown anyway), 12 and 36 months, per workspace and for 50,000. */
function timeColumns(months: number, b: Basis): { head: string[]; rows: string[][] } {
  const measuredToo = !SHOWN_MONTHS.includes(months);
  const head = ["table", "kind", ...(measuredToo ? [`per ws ${months} mo (measured)`] : []), ...SHOWN_MONTHS.map((m) => `per ws ${m} mo (extrapolated)`), ...SHOWN_MONTHS.map((m) => `50k at ${m} mo`)];
  const rows = b.time.map((t) => [
    t.table, t.kind, ...(measuredToo ? [fmtBytes(t.perWorkspace[String(months)])] : []), ...SHOWN_MONTHS.map((m) => fmtBytes(t.perWorkspace[String(m)])), ...SHOWN_MONTHS.map((m) => fmtBytes(t.projected50k[String(m)])),
  ]);
  return { head, rows };
}

const sizeHead = ["workspaces", "live file", "live per ws", "free pages", "vacuumed file", "vacuumed per ws", "live / vacuumed", "fill s", "measure s", "per-table by"];
function sizeRows(r: ProfileResult): string[][] {
  return r.sizes.map((s) => [
    fmtInt(s.workspaces), fmtBytes(s.live.fileBytes), fmtBytes(perWorkspace(s.live.fileBytes, r.live.emptyBytes, s.workspaces)), fmtInt(s.live.freePages),
    fmtBytes(s.vacuumed.fileBytes), fmtBytes(perWorkspace(s.vacuumed.fileBytes, r.vacuumed.emptyBytes, s.workspaces)), (s.live.fileBytes / s.vacuumed.fileBytes).toFixed(2),
    s.seconds.fill.toFixed(1), s.seconds.measure.toFixed(1), s.live.method,
  ]);
}
const projectionHead = ["basis", "per workspace", "one more", `${fmtInt(TARGET_WORKSPACES)} at 12 mo`, "share", `${fmtInt(TARGET_WORKSPACES)} at 36 mo (extrapolated)`, "share", "workspaces that fit at 12 mo"];
function projectionRows(r: ProfileResult): string[][] {
  return (["live", "vacuumed"] as const).map((k) => {
    const b = r[k];
    return [k === "live" ? "live-like (headline)" : "after VACUUM", fmtBytes(b.bytesPerWorkspace), fmtBytes(b.marginalPerWorkspace), fmtBytes(b.totalAt["12"]), fmtPct(shareOf(b.totalAt["12"])), fmtBytes(b.totalAt["36"]), fmtPct(shareOf(b.totalAt["36"])), fmtInt(b.fit)];
  });
}
/** Live bytes per workspace of each table, with the vacuumed figure beside it. */
function tableRows(r: ProfileResult): string[][] {
  const vac = new Map(r.vacuumed.tables.map((t) => [t.table, t]));
  return r.live.tables.map((t) => [
    t.table, t.kind, fmtInt(t.rows), t.rowsPerWorkspace.toFixed(2), fmtBytes(t.tableBytes), fmtBytes(t.indexBytes), fmtBytes(t.bytesPerWorkspace), fmtBytes(vac.get(t.table)?.bytesPerWorkspace ?? 0), fmtPct(t.shareOfData),
  ]);
}
const tableHead = ["table", "kind", "rows", "rows/ws", "table (live)", "indexes (live)", "per ws live", "per ws vacuumed", "share"];

type RunInfo = { opts: Options; folder: string; startedAt: string; seconds: number; nodeVersion: string; sqliteVersion: string; results: ProfileResult[]; writes: { on: string; rates: WriteRate[] } | null; site: SiteProfile };

export function textReport(run: RunInfo): string {
  const out: string[] = [];
  out.push(`Database measurement: ${run.opts.months} months of use, seed ${run.opts.seed}, churn ${run.opts.churn}, Node ${run.nodeVersion}, SQLite ${run.sqliteVersion}`);
  out.push("The profiles are ASSUMPTIONS about what an account holds, not measurements of real customers.");
  out.push(...CAVEATS.map((c) => `- ${c}`));
  for (const r of run.results) {
    const largest = r.sizes[r.sizes.length - 1].workspaces;
    out.push("", `== Profile ${r.profile.name}${r.scaledDown ? ` (scaled down: heavy runs ${HEAVY_DEFAULT_SIZES.join(" and ")} workspaces unless --sizes is given)` : ""} ==`);
    out.push(textTable(sizeHead, sizeRows(r)));
    out.push(`fixed overhead (empty migrated database): ${fmtBytes(r.live.emptyBytes)}; one more workspace is the slope of the two largest sizes`, "");
    out.push(textTable(projectionHead, projectionRows(r)));
    out.push("", `Tables at ${fmtInt(largest)} workspaces, live-like (table and its indexes; empty ones say why):`);
    out.push(textTable(tableHead, tableRows(r)));
    const empty = r.live.tables.filter((t) => t.empty);
    if (empty.length > 0) out.push("", "Left empty:", ...empty.map((t) => `  ${t.table}: ${t.why}`));
    out.push("", "Tables that depend on time, not on what the customer keeps (live-like; 12 and 36 months are linear extrapolations):");
    const t = timeColumns(run.opts.months, r.live);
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
  o.push(`Run ${run.startedAt}, ${run.opts.months} months of use, seed ${run.opts.seed}, churn ${run.opts.churn}, Node ${run.nodeVersion}, SQLite ${run.sqliteVersion}, ${run.seconds.toFixed(0)} s.`, "");
  o.push("> The profiles are assumptions about what an account holds and does, not measurements of real customers. The numbers are only as good as the profile.", "");
  o.push(`Target: ${fmtInt(TARGET_WORKSPACES)} workspaces in one database of 10 GB (taken as ${fmtInt(D1_LIMIT_BYTES)} bytes).`, "");
  o.push("## How to read it", "", ...CAVEATS.map((c) => `- ${c}`), "");
  o.push("## Summary (live-like, the headline)", "");
  o.push(mdTable(
    ["profile", "largest size", "per workspace", "one more", `${fmtInt(TARGET_WORKSPACES)} at 12 mo`, "share", "at 36 mo (extrapolated)", "share", "after VACUUM at 12 mo", "fit"],
    run.results.map((r) => [
      r.profile.name, fmtInt(r.sizes[r.sizes.length - 1].workspaces), fmtBytes(r.live.bytesPerWorkspace), fmtBytes(r.live.marginalPerWorkspace), fmtBytes(r.live.totalAt["12"]), fmtPct(shareOf(r.live.totalAt["12"])),
      fmtBytes(r.live.totalAt["36"]), fmtPct(shareOf(r.live.totalAt["36"])), `${fmtBytes(r.vacuumed.totalAt["12"])} (${fmtPct(shareOf(r.vacuumed.totalAt["12"]))})`, fmtInt(r.live.fit),
    ]),
  ), "");
  for (const r of run.results) {
    o.push(`## Profile ${r.profile.name}`, "");
    if (r.scaledDown) o.push(`Scaled down: without --sizes the heavy profile runs ${HEAVY_DEFAULT_SIZES.join(" and ")} workspaces only, since 10,000 heavy workspaces take some 35 GB and far longer than ten minutes; its cost per workspace does not change with the size.`, "");
    o.push(mdTable(sizeHead, sizeRows(r)), "");
    o.push(`Fixed overhead (the empty migrated database): ${fmtBytes(r.live.emptyBytes)}. One more workspace is the slope between the two largest sizes.`, "");
    o.push(mdTable(projectionHead, projectionRows(r)), "");
    o.push(`### Tables at ${fmtInt(r.sizes[r.sizes.length - 1].workspaces)} workspaces`, "");
    const vac = new Map(r.vacuumed.tables.map((t) => [t.table, t]));
    o.push(mdTable(
      [...tableHead, "why"],
      r.live.tables.map((t) => [
        t.table, t.kind, fmtInt(t.rows), t.rowsPerWorkspace.toFixed(2), fmtBytes(t.tableBytes), fmtBytes(t.indexBytes), fmtBytes(t.bytesPerWorkspace), fmtBytes(vac.get(t.table)?.bytesPerWorkspace ?? 0), fmtPct(t.shareOfData),
        t.empty ? `empty: ${t.why}` : t.why,
      ]),
    ), "");
    o.push("### Tables that depend on time", "");
    o.push("Live-like bytes. Linear extrapolation from the measured months for the tables that grow; what deleted accounts left grows with the square of the months; swept tables stop at their window. Pruning is not part of this measurement.", "");
    const t = timeColumns(run.opts.months, r.live);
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
  o.push("Other assumptions: click and box positions carry two decimals; session labels are the app's own fixed words; ids, digests and keys are of the exact lengths the app writes; paying workspaces renew monthly.", "");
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
    // The fixed overhead: a database with the migrations only, as it is and after a VACUUM.
    const empty = await freshDb(folder, "empty.sqlite");
    dbFiles.push(empty.path);
    sqliteVersion = String((empty.db.raw.prepare("SELECT sqlite_version() AS v").get() as { v: string }).v);
    const emptyLive = measure(empty.db, empty.path, { vacuum: false });
    const emptyVacuumed = measure(empty.db, empty.path, { vacuum: true });
    empty.db.close();
    log(`empty migrated database: ${fmtBytes(emptyLive.fileBytes)} (${emptyLive.pageCount} pages of ${emptyLive.pageSize}), ${fmtBytes(emptyVacuumed.fileBytes)} after VACUUM; per-table sizes by ${emptyLive.method}`);
    const writeTarget = opts.profiles.find((p) => p.name === "typical") ?? opts.profiles[0];
    for (const p of opts.profiles) {
      const sizes = sizesFor(p, opts);
      const sizeResults: SizeResult[] = [];
      for (const n of sizes) {
        const { db, path } = await freshDb(folder, `${p.name}-${n}.sqlite`);
        dbFiles.push(path);
        const f0 = performance.now();
        let rows: Map<string, RowCount>;
        let live: Measured;
        let vacuumed: Measured;
        let f1: number;
        try {
          rows = fill(db, p, n, opts.months, opts.seed, { churn: opts.churn });
          f1 = performance.now();
          live = measure(db, path, { vacuum: false });
          vacuumed = measure(db, path, { vacuum: true });
        } finally {
          db.close();
        }
        const f2 = performance.now();
        sizeResults.push({ workspaces: n, seconds: { fill: (f1 - f0) / 1000, measure: (f2 - f1) / 1000 }, rows: Object.fromEntries(rows), live, vacuumed });
        log(`${p.name} ${fmtInt(n)}: ${fmtBytes(live.fileBytes)} live-like, ${fmtBytes(vacuumed.fileBytes)} after VACUUM, fill ${((f1 - f0) / 1000).toFixed(1)} s, measure ${((f2 - f1) / 1000).toFixed(1)} s`);
        const writeSize = sizes.includes(1_000) ? 1_000 : sizes[0];
        if (p === writeTarget && n === writeSize && opts.writes > 0) {
          writes = { on: `profile ${p.name}, ${fmtInt(n)} workspaces, after VACUUM`, rates: await writeRates(path, opts.writes) };
        }
        if (!opts.keep) removeDb(path);
      }
      results.push(analyse(p, sizeResults, { live: emptyLive.fileBytes, vacuumed: emptyVacuumed.fileBytes }, opts.months, sizes.length < opts.sizes.length));
    }
  } catch (err) {
    // A failed run leaves nothing behind: the folder holds only its databases (no report yet).
    if (!opts.keep) rmSync(folder, { recursive: true, force: true });
    log(`measure-db failed: ${err instanceof Error ? err.message : String(err)}${opts.keep ? ` (files kept in ${folder})` : ""}`);
    return 1;
  } finally {
    if (!opts.keep) for (const p of dbFiles) removeDb(p);
  }
  const run: RunInfo = { opts, folder, startedAt, seconds: (performance.now() - t0) / 1000, nodeVersion: process.versions.node, sqliteVersion, results, writes, site: SITE_DEFAULTS };
  const text = textReport(run);
  const jsonPath = join(folder, "measure-db.json");
  const mdPath = join(folder, "measure-db.md");
  writeFileSync(jsonPath, JSON.stringify({ ...run, opts: { ...run.opts, profiles: run.opts.profiles.map((p) => p.name) }, profiles: run.opts.profiles, caveats: CAVEATS }, null, 2) + "\n");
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
