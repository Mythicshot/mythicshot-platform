// The pure parts of the database measurement (scripts/measure-db.ts): the seeded generator,
// the account profiles and their checks, the plan of every table, the arithmetic of the
// projection and the command line. Nothing here opens a file or a database, so the tests
// (test/node-measure-db.test.ts) run it directly.
//
// The profiles are ASSUMPTIONS about what an account holds and does, written down so they can
// be argued with and changed (--profile <json file>). They are not measurements of real
// customers: the live site has two workspaces, too few to say anything.

/** A seeded generator: the same seed gives the same numbers, on every machine. */
export type Rng = {
  /** A number in [0, 1). */
  next(): number;
  /** A whole number from `lo` to `hi`, both included. */
  int(lo: number, hi: number): number;
  /** True with probability `p`. */
  chance(p: number): boolean;
  /** One element of `list`. */
  pick<T>(list: readonly T[]): T;
  /** `n` lowercase hex characters. */
  hex(n: number): string;
  /** `n` characters from a-z and 2-7, the alphabet of the app's slugs and link ids. */
  b32(n: number): string;
  /** `n` characters from A-Z, a-z and 0-9, the alphabet of the payment provider's ids. */
  alnum(n: number): string;
  /** A whole count whose average over many draws is `mean` (Poisson, or near it for large means). */
  count(mean: number): number;
  /** A length spread evenly from half to one and a half times `mean`, at least `min`. */
  around(mean: number, min?: number): number;
  /** Words of the filler text, about `chars` characters long. */
  words(chars: number): string;
};

/** A 32-bit hash of a text, to derive one seed per profile and workspace. FNV-1a. */
export function hash32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const HEX = "0123456789abcdef";
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
/** Plain filler words, made up for this purpose: no names of people, products or companies. */
const WORDS = [
  "open", "the", "settings", "page", "click", "save", "then", "choose", "a", "new", "report", "and", "add", "your", "first", "item",
  "here", "you", "can", "see", "every", "change", "made", "to", "this", "list", "select", "next", "step", "for", "details", "on",
  "filter", "by", "date", "export", "share", "with", "team", "view", "summary", "edit", "name", "field", "upload", "file", "done",
];

/** The generator: sfc32, seeded through splitmix32 so nearby seeds give unrelated streams. */
export function makeRng(seed: number): Rng {
  let s = seed >>> 0;
  const split = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  let a = split();
  let b = split();
  let c = split();
  let d = split();
  const u32 = () => {
    const t = (((a + b) >>> 0) + d) >>> 0;
    d = (d + 1) >>> 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) >>> 0;
    c = ((c << 21) | (c >>> 11)) >>> 0;
    c = (c + t) >>> 0;
    return t >>> 0;
  };
  for (let i = 0; i < 12; i++) u32();
  const next = () => u32() / 4294967296;
  const fromAlphabet = (alphabet: string, n: number) => {
    let out = "";
    for (let i = 0; i < n; i++) out += alphabet[Math.floor(next() * alphabet.length)];
    return out;
  };
  const rng: Rng = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (list) => list[Math.floor(next() * list.length)],
    hex: (n) => fromAlphabet(HEX, n),
    b32: (n) => fromAlphabet(B32, n),
    alnum: (n) => fromAlphabet(ALNUM, n),
    count(mean) {
      if (!(mean > 0)) return 0;
      if (mean > 30) {
        // Normal approximation: Box-Muller, rounded, never below zero.
        const u = Math.max(next(), 1e-12);
        const v = next();
        const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
        return Math.max(0, Math.round(mean + z * Math.sqrt(mean)));
      }
      const limit = Math.exp(-mean);
      let k = 0;
      let p = next();
      while (p > limit) {
        k++;
        p *= next();
      }
      return k;
    },
    around(mean, min = 1) {
      return Math.max(min, Math.round(mean * (0.5 + next())));
    },
    words(chars) {
      let out = "";
      while (out.length < chars) out += (out === "" ? "" : " ") + rng.pick(WORDS);
      out = out.slice(0, Math.max(1, chars)).trim();
      return out === "" ? "item" : out.charAt(0).toUpperCase() + out.slice(1);
    },
  };
  return rng;
}

/**
 * What one account (one workspace) holds and does. Counts are averages per workspace: each
 * workspace draws its own counts around them, so the database has small and large accounts.
 * Shares are from 0 to 1. Rates "per month" are filled for the --months the run asks for.
 */
export type Profile = {
  name: string;
  /** Always 1: the schema gives a workspace exactly one account (membership_user is unique, the only role is owner). */
  usersPerWorkspace: number;
  // What the customer keeps.
  tours: number;
  chaptersPerTour: number;
  stepsPerChapter: number;
  /** Share of tours that are published (a snapshot and its live picture keys). */
  publishedShare: number;
  /** Share of published tours that only listed viewers may see. */
  restrictedTourShare: number;
  /** Addresses on the viewer list of each restricted tour. */
  viewersPerRestrictedTour: number;
  /** Text and speech-bubble notes on a step. */
  notesPerStep: number;
  noteChars: number;
  /** Share of steps with a card (title and body). */
  cardShare: number;
  cardBodyChars: number;
  /** Share of steps with a spotlight box. */
  spotlightShare: number;
  /** Share of steps with a click point. */
  clickShare: number;
  /** Share of tours with a cover, an end card, a call-to-action button and a logo. */
  coverShare: number;
  endShare: number;
  ctaShare: number;
  logoShare: number;
  tourTitleChars: number;
  /** Shared images and clips (screenshots and recordings). */
  images: number;
  clips: number;
  imageBytes: number;
  clipBytes: number;
  /** Share of shared items with a preview picture. */
  previewShare: number;
  /** Share of shared items that only listed viewers may see. */
  restrictedItemShare: number;
  viewersPerRestrictedItem: number;
  /** Share of shared items with a title. */
  itemTitleShare: number;
  /** Desktop computers connected now (live sign-in tokens). */
  connectedComputers: number;
  /** Share of accounts with an email change on record (one row per account at most). */
  emailChangeShare: number;
  /** Share of workspaces that pay (billing columns, one paid checkout). */
  payingShare: number;
  /** Share of workspaces with storage mails on record, and with removal warnings. */
  storageMailShare: number;
  billingWarningShare: number;
  /** Share of workspaces with an upload open at the moment of the count. */
  openUploadShare: number;
  // What the customer does, per month.
  /**
   * Sign-ins by mailed link. A browser session slides: it lasts 30 days after its last use and
   * ends 90 days after it was made (src/sessions.ts, SESSION_MS and SESSION_MAX_DAYS), and the
   * desktop app signs in with its own token, not a session. So a browser used every week needs
   * a new sign-in once in 90 days; one used less than monthly needs one at almost every use.
   */
  signInsPerMonth: number;
  /** Signed-in browsers at one time (sessions live up to 90 days; revoked ones are kept 30 days more). */
  liveSessions: number;
  viewerSignInsPerMonth: number;
  /** Computers connected and later dropped: their tokens stay, revoked. */
  tokenRevokesPerMonth: number;
  accessChangesPerMonth: number;
  exportsPerMonth: number;
  /** Renewals of a paying workspace a month (1: a monthly plan). Each writes a billing_changed audit line. */
  renewalsPerMonth: number;
  /** Payment provider notices stored per renewal: only the notices the app acts on are kept in stripe_event. */
  noticesPerRenewal: number;
  /**
   * Accounts deleted a year, as a share of the live ones, replaced by new ones. A deleted
   * account's audit lines and its payment notices stay in the database (account removal never
   * deletes them), so they count against the live accounts.
   */
  churnShare: number;
  /** Audit lines a month beyond those the activities above write (renames, revokes, admin steps). */
  otherAuditPerMonth: number;
  /** Share of workspaces with any request on a given day, and the counter rows such a day leaves. */
  activeDayShare: number;
  rateCountersPerActiveDay: number;
};

/** What the whole site holds once, whatever the number of accounts. */
export type SiteProfile = {
  /** Versions of the terms published per year (the first counts at the start). */
  termsVersionsPerYear: number;
  termsBodyChars: number;
  /** Invites sent and not yet accepted (the site caps them at 100). */
  openInvites: number;
};

export const SITE_DEFAULTS: SiteProfile = { termsVersionsPerYear: 1, termsBodyChars: 18_000, openInvites: 20 };

const TYPICAL: Profile = {
  name: "typical",
  usersPerWorkspace: 1,
  tours: 6,
  chaptersPerTour: 1.3,
  stepsPerChapter: 14,
  publishedShare: 0.6,
  restrictedTourShare: 0.15,
  viewersPerRestrictedTour: 5,
  notesPerStep: 0.6,
  noteChars: 60,
  cardShare: 0.5,
  cardBodyChars: 120,
  spotlightShare: 0.4,
  clickShare: 0.9,
  coverShare: 0.5,
  endShare: 0.5,
  ctaShare: 0.3,
  logoShare: 0.4,
  tourTitleChars: 32,
  images: 20,
  clips: 6,
  imageBytes: 400_000,
  clipBytes: 8_000_000,
  previewShare: 0.5,
  restrictedItemShare: 0.1,
  viewersPerRestrictedItem: 3,
  itemTitleShare: 0.4,
  connectedComputers: 1.5,
  emailChangeShare: 0.05,
  payingShare: 0.7,
  storageMailShare: 0.05,
  billingWarningShare: 0.02,
  openUploadShare: 0.02,
  // Two browsers, each used most weeks: one sign-in per browser every 90 days (2/3 a month),
  // plus new browsers, cleared cookies and lapses of more than 30 days.
  signInsPerMonth: 1.5,
  liveSessions: 2,
  viewerSignInsPerMonth: 4,
  tokenRevokesPerMonth: 0.1,
  accessChangesPerMonth: 1,
  exportsPerMonth: 0.05,
  renewalsPerMonth: 1,
  noticesPerRenewal: 2,
  churnShare: 0.25,
  otherAuditPerMonth: 2,
  activeDayShare: 0.3,
  rateCountersPerActiveDay: 12,
};

/** The three built-in profiles. Assumptions, not measurements of real customers. */
export const PROFILES: Record<"light" | "typical" | "heavy", Profile> = {
  light: {
    ...TYPICAL,
    name: "light",
    tours: 2,
    chaptersPerTour: 1,
    stepsPerChapter: 8,
    publishedShare: 0.5,
    restrictedTourShare: 0.05,
    viewersPerRestrictedTour: 2,
    notesPerStep: 0.2,
    noteChars: 40,
    cardShare: 0.3,
    cardBodyChars: 80,
    coverShare: 0.3,
    endShare: 0.3,
    ctaShare: 0.1,
    logoShare: 0.2,
    images: 5,
    clips: 1,
    imageBytes: 300_000,
    clipBytes: 4_000_000,
    previewShare: 0.3,
    restrictedItemShare: 0.02,
    viewersPerRestrictedItem: 1,
    itemTitleShare: 0.2,
    connectedComputers: 1,
    emailChangeShare: 0.02,
    payingShare: 0.4,
    storageMailShare: 0.01,
    billingWarningShare: 0.05,
    openUploadShare: 0.005,
    // One browser, used now and then: a gap of more than 30 days ends the session, so about every other month a sign-in.
    signInsPerMonth: 0.5,
    liveSessions: 1,
    viewerSignInsPerMonth: 0.5,
    tokenRevokesPerMonth: 0.02,
    accessChangesPerMonth: 0.2,
    exportsPerMonth: 0.01,
    churnShare: 0.4,
    otherAuditPerMonth: 0.5,
    activeDayShare: 0.1,
    rateCountersPerActiveDay: 6,
  },
  typical: TYPICAL,
  heavy: {
    ...TYPICAL,
    name: "heavy",
    tours: 30,
    chaptersPerTour: 2,
    stepsPerChapter: 25,
    publishedShare: 0.7,
    restrictedTourShare: 0.3,
    viewersPerRestrictedTour: 25,
    notesPerStep: 1.5,
    noteChars: 90,
    cardShare: 0.8,
    cardBodyChars: 200,
    spotlightShare: 0.6,
    coverShare: 0.8,
    endShare: 0.8,
    ctaShare: 0.6,
    logoShare: 0.8,
    tourTitleChars: 48,
    images: 150,
    clips: 40,
    imageBytes: 600_000,
    clipBytes: 20_000_000,
    previewShare: 0.8,
    restrictedItemShare: 0.3,
    viewersPerRestrictedItem: 10,
    itemTitleShare: 0.8,
    connectedComputers: 4,
    emailChangeShare: 0.1,
    payingShare: 0.95,
    storageMailShare: 0.2,
    billingWarningShare: 0.01,
    openUploadShare: 0.1,
    // Four browsers, some used rarely, and more lapses: still far below one sign-in a week.
    signInsPerMonth: 4,
    liveSessions: 4,
    viewerSignInsPerMonth: 60,
    tokenRevokesPerMonth: 0.5,
    accessChangesPerMonth: 8,
    exportsPerMonth: 0.3,
    churnShare: 0.1,
    otherAuditPerMonth: 10,
    activeDayShare: 0.8,
    rateCountersPerActiveDay: 40,
  },
};

/** The keys a profile has that are shares, from 0 to 1. */
const SHARE_KEYS = new Set<keyof Profile>([
  "publishedShare", "restrictedTourShare", "cardShare", "spotlightShare", "clickShare", "coverShare", "endShare", "ctaShare", "logoShare",
  "previewShare", "restrictedItemShare", "itemTitleShare", "emailChangeShare", "payingShare", "storageMailShare", "billingWarningShare",
  "openUploadShare", "activeDayShare", "churnShare",
]);

/** Upper ends of the counts that the app's own limits set, so a profile cannot ask for rows the app could never write. */
const CAPS: Partial<Record<keyof Profile, number>> = {
  chaptersPerTour: 400, stepsPerChapter: 200, notesPerStep: 20, noteChars: 500, cardBodyChars: 300, tourTitleChars: 200,
  imageBytes: 10 * 1024 * 1024, clipBytes: 50 * 1024 * 1024,
};

/**
 * A profile from a base and the fields of an override, checked: every field a number from 0 up
 * (a share at most 1, a count no more than the app allows), no field the profile does not have,
 * and one account per workspace. Throws one line naming the field.
 */
export function mergeProfile(base: Profile, override: Record<string, unknown>, name?: string): Profile {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === "name" || key === "extends") continue;
    if (!(key in base)) throw new Error(`profile: unknown field ${key}`);
    out[key] = value;
  }
  out.name = name ?? (typeof override.name === "string" && override.name.trim() !== "" ? override.name.trim() : `${base.name}+custom`);
  return checkProfile(out);
}

/** Throws unless `p` is a complete profile with sound values; returns it typed. */
export function checkProfile(p: Record<string, unknown>): Profile {
  if (typeof p.name !== "string" || !/^[a-z0-9][a-z0-9+_-]{0,39}$/i.test(p.name)) throw new Error("profile: name must be 1 to 40 letters, digits, +, _ or -");
  for (const key of Object.keys(TYPICAL) as (keyof Profile)[]) {
    if (key === "name") continue;
    const v = p[key];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error(`profile: ${key} must be a number from 0 up`);
    if (SHARE_KEYS.has(key) && v > 1) throw new Error(`profile: ${key} is a share and must be from 0 to 1`);
    const cap = CAPS[key];
    if (cap !== undefined && v > cap) throw new Error(`profile: ${key} is more than the app allows (${cap})`);
  }
  if (p.usersPerWorkspace !== 1) throw new Error("profile: usersPerWorkspace must be 1: the schema gives a workspace exactly one account");
  for (const key of Object.keys(p)) if (!(key in TYPICAL)) throw new Error(`profile: unknown field ${key}`);
  return p as Profile;
}

/**
 * A profile file's contents: a JSON object with the fields to change, an optional "name" and an
 * optional "extends" naming the built-in profile it starts from (default "typical").
 */
export function profileFromJson(text: string): Profile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("profile: the file is not JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("profile: the file must hold one JSON object");
  const o = parsed as Record<string, unknown>;
  const baseName = o.extends ?? "typical";
  if (typeof baseName !== "string" || !(baseName in PROFILES)) throw new Error("profile: extends must be light, typical or heavy");
  return mergeProfile(PROFILES[baseName as keyof typeof PROFILES], o);
}

/**
 * How each table's size behaves. Every table of the schema has exactly one entry; the tests
 * check this against the migrated schema.
 * - kept: grows with what the customer keeps (tours, items, viewers), not with time;
 * - grows: grows with time and is never pruned, so it is filled for --months;
 * - window: rows are swept after a fixed time, so it reaches a steady size after `windowDays`;
 * - site: rows the whole site holds once;
 * - transient: rows of work in progress, removed when the work ends: left empty;
 * - share: at most a few rows per workspace, for a share of them.
 */
export type TableKind = "kept" | "grows" | "window" | "site" | "transient" | "share";
export type TablePlan = { kind: TableKind; why: string; windowDays?: number };

export const TABLE_PLAN: Record<string, TablePlan> = {
  _migrations: { kind: "site", why: "one row per migration file, written by the migration runner" },
  workspace: { kind: "kept", why: "one row per workspace; paying ones carry the payment provider's ids" },
  user: { kind: "kept", why: "one account per workspace (the schema allows no more)" },
  membership: { kind: "kept", why: "one row per account" },
  signin_method: { kind: "kept", why: "one row per account (sign-in by mailed link)" },
  tour: { kind: "kept", why: "the tours a workspace keeps" },
  chapter: { kind: "kept", why: "one per upload that made or extended a tour" },
  step: { kind: "kept", why: "one row per step picture, with its notes and card as JSON" },
  snapshot: { kind: "kept", why: "the published text of each published tour (a stub plus private text when restricted)" },
  snapshot_object: { kind: "kept", why: "one live picture key per published step and logo" },
  // The last published version kept for 30 days (migration 0042, src/kept.ts): counted for every published tour, an upper bound (only tours published again in the last 30 days hold one).
  kept_version: { kind: "kept", why: "the previous published text of each published tour, kept 30 days after it stopped being live" },
  kept_object: { kind: "kept", why: "every picture key the kept version names: those it shares with the live version, and one changed picture of its own" },
  tour_viewer: { kind: "kept", why: "the viewer list of each restricted tour" },
  media: { kind: "kept", why: "shared images and clips" },
  media_object: { kind: "kept", why: "one row per stored part and preview of a shared item" },
  media_viewer: { kind: "kept", why: "the viewer list of each restricted shared item" },
  api_token: { kind: "grows", why: "live computer connections, plus every revoked token, which is kept until the account is deleted" },
  audit: { kind: "grows", why: "the audit record: kept whole unless the operator turns on the audit trim (AUDIT_TRIM=on), which then keeps AUDIT_KEEP_DAYS days (365 by default); an account deletion keeps its rows" },
  stripe_event: { kind: "grows", why: "one row per payment provider notice, kept to refuse repeats; never deleted" },
  terms_agreement: { kind: "grows", why: "one row per account per published version of the terms; versions accumulate" },
  session: { kind: "window", windowDays: 90, why: "signed-in browsers; a session ends 30 days after its last use and 90 days after it was made, revoked ones are swept 30 days later" },
  signin_code: { kind: "window", windowDays: 1, why: "sign-in codes; swept a day after their 15 minutes run out" },
  viewer_session: { kind: "window", windowDays: 30, why: "viewer sign-ins on restricted tours; swept when they expire (30 days idle)" },
  viewer_code: { kind: "window", windowDays: 1, why: "viewer codes; swept a day after their 15 minutes" },
  media_viewer_session: { kind: "window", windowDays: 30, why: "viewer sign-ins on restricted items; swept when they expire" },
  media_viewer_code: { kind: "window", windowDays: 1, why: "viewer codes for items; swept a day after their 15 minutes" },
  rate_counter: { kind: "window", windowDays: 1, why: "rate limit counters; swept a day after their window started" },
  email_change: { kind: "share", why: "at most one row per account, replaced on every change, kept" },
  stripe_checkout: { kind: "share", why: "one paid checkout per paying workspace (expired unpaid ones are swept)" },
  storage_mail: { kind: "share", why: "storage warnings (80% and 100%) for workspaces near their allowance" },
  item_deletion: { kind: "window", windowDays: 1, why: "items members deleted in the last day, for the deletion notice; the next of the workspace removes older ones" },
  deletion_notice: { kind: "share", why: "the day's claim of the deletion notice, one row for each workspace that was ever sent one" },
  billing_warning: { kind: "share", why: "removal warnings for workspaces whose payment lapsed" },
  dormant_warning: { kind: "share", why: "warnings before a dormant account is removed, 24 months after its content was (migration 0047)" },
  upload: { kind: "share", why: "uploads open at the moment of the count (each holds its whole manifest); deleted at commit or abort" },
  upload_step: { kind: "share", why: "the step pictures of the open uploads" },
  direct_put: { kind: "share", why: "upload addresses handed out for writes straight to storage: at most 8 open per upload or item, each kept about two hours after it stops working, then cleaned up" },
  audit_hold: { kind: "site", why: "the workspaces an operator put on hold for the audit trim: a few rows at most" },
  audit_seq: { kind: "site", why: "one row, written by migration 0050: the next number of the audit record's own order, moved on by a trigger with each row" },
  setup: { kind: "site", why: "one row: the site's setup was completed" },
  connect_key: { kind: "site", why: "one row, written by migration 0011: the key user codes are digested with" },
  terms_version: { kind: "site", why: "the published versions of the terms, with their full text" },
  invite: { kind: "site", why: "open invites of the whole site (capped at 100, accepted ones deleted)" },
  // Open sign-up (migration 0044, src/signup.ts): links to addresses with no account, 15 minutes each and swept a day later.
  signup_code: { kind: "window", windowDays: 1, why: "sign-up links of SIGNUP=open; swept a day after their 15 minutes run out" },
  // The ideas board (migration 0052, src/ideas.ts): only on an install with IDEAS_BOARD=on, global to the site, never deleted.
  idea: { kind: "grows", why: "ideas people suggest on the ideas board (only with IDEAS_BOARD=on): never deleted, an account's removal keeps them with no author" },
  idea_vote: { kind: "grows", why: "one row per account per idea it voted for; an account's removal deletes its votes" },
  idea_change: { kind: "grows", why: "the text an admin's change of an idea replaced, and what replaced it: a few rows per edited idea, deleted only with the audit row that names them (the audit trim)" },
  trial_used: { kind: "grows", why: "one keyed digest per address whose account was deleted while on a trial; never deleted" },
  connect_request: { kind: "transient", why: "a desktop connection in progress: 10 minutes, then swept" },
  publish_job: { kind: "transient", why: "a publish in progress: deleted at its commit" },
  publish_forget: { kind: "transient", why: "steps the web editor marked as hiding something, cleared by the next publish" },
  public_object: { kind: "transient", why: "pictures being copied by a publish, or replaced ones in their 10-minute grace: deleted after" },
  access_switch: { kind: "transient", why: "a change of who may see a published tour in progress: deleted when done" },
  replaced_object: { kind: "transient", why: "pictures of a replaced chapter waiting to be deleted" },
  tour_deletion: { kind: "transient", why: "a tour being deleted: removed when its files are gone" },
  deleted_object: { kind: "transient", why: "files of a tour being deleted" },
  account_removal: { kind: "transient", why: "an account being deleted: removed when done" },
  // The monitor (migration 0028, src/monitor.ts): the operator's own, a few rows for the whole site.
  monitor_check: { kind: "site", why: "one row per check of the monitor (six in round 1), replaced every run" },
  monitor_history: { kind: "window", windowDays: 30, why: "a row per check when its result changes, else one an hour; the monitor deletes rows older than 30 days" },
  monitor_alert: { kind: "site", why: "one row per group of urgent checks: its last incident, replaced by the next" },
  monitor_mail: { kind: "window", windowDays: 90, why: "one row per mail to the operator (a digest a day, a weekly mail, alerts); deleted 90 days after it was sent or tried" },
  monitor_note: { kind: "site", why: "the monitor's facts between runs: a few, plus two passed-test days per day for 30 days" },
  job_run: { kind: "site", why: "one row per timer job (four)" },
  // The scheduled jobs (migration 0037, src/jobs.ts): the site's own, bounded whatever the site's size.
  job_schedule: { kind: "site", why: "one row per scheduled job (five): how often it runs and the slot it last took" },
  job_history: { kind: "site", why: "each scheduled job's runs, the newest 50 per job kept: times and counts only" },
  job_tick: { kind: "site", why: "one row: when the tick last ran" },
  mail_outcome: { kind: "site", why: "one row: how the site's last mails went" },
};

/** Months of activity a table holds after `months` of use: all of them, or only its window. */
export function monthsHeld(plan: TablePlan, months: number): number {
  if (plan.kind === "grows") return months;
  if (plan.kind === "window") return Math.min(months, (plan.windowDays ?? 0) / 30);
  return 0;
}

// The arithmetic of the projection.

/** The limit of one database on the target: 10 GB, taken as 10 × 10^9 bytes. */
export const D1_LIMIT_BYTES = 10_000_000_000;
export const TARGET_WORKSPACES = 50_000;

/** Bytes per workspace above the fixed overhead. */
export function perWorkspace(totalBytes: number, fixedBytes: number, workspaces: number): number {
  if (!(workspaces > 0)) throw new Error("perWorkspace: no workspaces");
  return (totalBytes - fixedBytes) / workspaces;
}

/** The cost of one more workspace between two measured sizes: the slope of size against workspaces. */
export function marginal(a: { workspaces: number; bytes: number }, b: { workspaces: number; bytes: number }): number {
  if (a.workspaces === b.workspaces) throw new Error("marginal: the sizes must differ");
  return (b.bytes - a.bytes) / (b.workspaces - a.workspaces);
}

/** The projected size at `workspaces`, from the fixed overhead and the cost of one workspace. */
export function project(fixedBytes: number, bytesPerWorkspace: number, workspaces: number): number {
  return fixedBytes + bytesPerWorkspace * workspaces;
}

/** The share of `limit` that `bytes` takes, from 0 up (1 is the whole limit). */
export function shareOf(bytes: number, limit = D1_LIMIT_BYTES): number {
  return bytes / limit;
}

/** The most workspaces that fit in `limit`. */
export function workspacesThatFit(fixedBytes: number, bytesPerWorkspace: number, limit = D1_LIMIT_BYTES): number {
  if (!(bytesPerWorkspace > 0)) return Infinity;
  return Math.max(0, Math.floor((limit - fixedBytes) / bytesPerWorkspace));
}

/**
 * The rows the fill wrote to one table, by what made them: what the live accounts keep
 * (`fixed`), what time made for them (`time`), and what deleted accounts left behind (`ghost`).
 */
export type RowCount = { fixed: number; time: number; ghost: number };

/**
 * Rows of a table after `months`, from the rows a run at `measuredMonths` made. A linear
 * extrapolation, not a fill at those months: the rows that do not depend on time stay, the
 * ones made by time scale with the months the table holds, and those deleted accounts left
 * scale with the square of the months (deleted accounts pile up with the months, and each
 * left more lines the longer it lived).
 */
export function rowsAt(counted: RowCount, plan: TablePlan, measuredMonths: number, months: number): number {
  const held = monthsHeld(plan, measuredMonths);
  const ghost = counted.ghost * (months / measuredMonths) ** 2;
  if (held === 0) return counted.fixed + counted.time + ghost;
  return counted.fixed + (counted.time * monthsHeld(plan, months)) / held + ghost;
}

/** Bytes of a table after `months`: its measured bytes per row times its rows then. */
export function bytesAt(measuredBytes: number, measuredRows: number, rowsThen: number): number {
  if (measuredRows === 0) return measuredBytes;
  return (measuredBytes / measuredRows) * rowsThen;
}

// The command line.

export type Options = {
  sizes: number[];
  /** Whether --sizes was given: then every profile runs every size, heavy included. */
  sizesGiven: boolean;
  profiles: Profile[];
  months: number;
  keep: boolean;
  seed: number;
  /** How many single writes of each kind the write-rate measurement makes. */
  writes: number;
  /** Share of workspaces whose tours are deleted and made again before the count, to leave the free and part-empty pages real use leaves. */
  churn: number;
  help: boolean;
};

export const DEFAULT_SIZES = [100, 1_000, 10_000];
/**
 * The default sizes of the heavy profile: 10,000 heavy workspaces is a file of some 35 GB and
 * takes far longer than ten minutes, and 1,000 alone took seven minutes (3.6 GB). Its cost per
 * workspace is the same at 100 and at 1,000 (within 3%), so 500 is enough to measure the slope.
 */
export const HEAVY_DEFAULT_SIZES = [100, 500];

export const USAGE = `node scripts/measure-db.ts [options]

Fills fresh test databases with made-up accounts and measures what they take.

  --sizes 100,1000,10000   workspaces per database (each size its own database)
  --profiles light,typical,heavy
                           built-in profiles to run (assumptions, not measurements)
  --profile <file.json>    run one custom profile: {"extends": "typical", "name": "...", ...fields}
  --months 12              months of use the time-dependent tables are filled for
  --seed 1                 seed of the generator (same seed, same numbers)
  --writes 3000            single writes of each kind for the local write rate
  --churn 0                share of workspaces (0 to 1) whose tours are deleted and made again
                           before the count, to leave the free pages real use leaves
  --keep                   keep the database files (default: removed at the end)
  --help                   this text

Each database is measured twice: as the fill left it (live-like, the headline: the app never
runs VACUUM) and after a VACUUM. Without --sizes, the heavy profile runs
${HEAVY_DEFAULT_SIZES.join(" and ")} workspaces only (10,000 would be some 35 GB). While filling, the
SQLite page cache is set to 256 MB per database, so the run needs that much memory more.`;

/** Reads the arguments. `readFile` reads a --profile file. Throws one line on anything it cannot use. */
export function parseArgs(argv: string[], readFile: (path: string) => string): Options {
  const opts: Options = { sizes: DEFAULT_SIZES, sizesGiven: false, profiles: [PROFILES.light, PROFILES.typical, PROFILES.heavy], months: 12, keep: false, seed: 1, writes: 3000, churn: 0, help: false };
  let custom: Profile | null = null;
  let named: Profile[] | null = null;
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const whole = (text: string, flag: string, min: number, max: number): number => {
    if (!/^\d+$/.test(text.replace(/_/g, ""))) throw new Error(`${flag}: ${text} is not a whole number`);
    const n = Number(text.replace(/_/g, ""));
    if (n < min || n > max) throw new Error(`${flag}: ${n} is outside ${min} to ${max}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--sizes": {
        const list = value(i++, a).split(",").map((s) => whole(s.trim(), a, 1, 1_000_000));
        opts.sizes = [...new Set(list)].sort((x, y) => x - y);
        opts.sizesGiven = true;
        break;
      }
      case "--profiles": {
        named = value(i++, a).split(",").map((s) => {
          const key = s.trim();
          if (!(key in PROFILES)) throw new Error(`--profiles: no built-in profile ${key} (light, typical, heavy)`);
          return PROFILES[key as keyof typeof PROFILES];
        });
        break;
      }
      case "--profile":
        custom = profileFromJson(readFile(value(i++, a)));
        break;
      case "--months":
        opts.months = whole(value(i++, a), a, 1, 120);
        break;
      case "--seed":
        opts.seed = whole(value(i++, a), a, 0, 4_294_967_295);
        break;
      case "--churn": {
        const text = value(i++, a);
        const share = Number(text);
        if (!/^(0|1|0?\.\d+|1\.0*)$/.test(text) || !(share >= 0 && share <= 1)) throw new Error(`--churn: ${text} is not a share from 0 to 1`);
        opts.churn = share;
        break;
      }
      case "--writes":
        opts.writes = whole(value(i++, a), a, 0, 1_000_000);
        break;
      case "--keep":
        opts.keep = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  if (custom !== null) opts.profiles = named === null ? [custom] : [...named, custom];
  else if (named !== null) opts.profiles = named;
  return opts;
}

/** The sizes one profile runs: all of them, or for heavy without --sizes its own smaller defaults. */
export function sizesFor(profile: Profile, opts: Pick<Options, "sizes" | "sizesGiven">): number[] {
  if (opts.sizesGiven || profile.name !== "heavy") return opts.sizes;
  return HEAVY_DEFAULT_SIZES;
}

// Formatting.

/** Bytes as a short text in decimal units (kB = 1,000 bytes, as the 10 GB limit is counted). */
export function fmtBytes(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(2)} MB`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)} kB`;
  return `${Math.round(n)} B`;
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function fmtPct(share: number): string {
  return `${(share * 100).toFixed(share < 0.01 ? 3 : 1)}%`;
}

/** A plain text table: columns padded, numbers right-aligned. */
export function textTable(head: string[], rows: string[][]): string {
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const numeric = head.map((_, i) => rows.length > 0 && rows.every((r) => /^[-\d.,% ]+[A-Za-z%]*$/.test(r[i] ?? "") || r[i] === ""));
  const line = (cells: string[]) => cells.map((c, i) => (numeric[i] ? c.padStart(widths[i]) : c.padEnd(widths[i]))).join("  ").trimEnd();
  return [line(head), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

/** A Markdown table, one row per line. */
export function mdTable(head: string[], rows: string[][]): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  return [`| ${head.map(esc).join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`)].join("\n");
}
