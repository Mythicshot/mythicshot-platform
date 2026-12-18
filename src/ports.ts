// The two interfaces every route reaches data through, and the rules both adapters
// share. Nothing in this file, or in any file outside src/cloudflare/ and src/node/,
// may import a platform API.
import type { BillingSettings } from "./billing-rules.ts";
import type { Hosts } from "./hosts.ts";
import type { Lifetimes } from "./lifetimes.ts";
import type { DirectKey } from "./object-keys.ts";
import { NO_MAIL, linkOrigin, type Mailer } from "./mail.ts";
import type { Stripe } from "./stripe.ts";

/**
 * A bound parameter. Both back ends bind every JS number as REAL, so a TEXT column
 * stores 5 as "5.0": bind a string for a TEXT column. Integral numbers outside
 * ±(2^53 - 1), NaN and infinities are refused.
 */
export type Value = string | number | null;
export type Stmt = { sql: string; params?: Value[] };

/**
 * Rows come back with TEXT as string, INTEGER and REAL as number, BLOB as Uint8Array
 * and NULL as null, on both back ends. A row holding an integral number outside
 * ±(2^53 - 1) is refused with Error("integer out of range") instead of rounded.
 */
export interface Db {
  all<T>(sql: string, params?: Value[]): Promise<T[]>;
  first<T>(sql: string, params?: Value[]): Promise<T | null>;
  run(sql: string, params?: Value[]): Promise<{ changes: number }>;
  /** Every statement commits, or none does. An empty list is a no-op. */
  batch(stmts: Stmt[]): Promise<void>;
}

export type StoredFile = { body: ReadableStream<Uint8Array>; size: number; contentType: string; cacheControl: string | null };

export interface FileStore {
  /**
   * Replaces an existing key. Throws on a key that fails checkKey. `metadata`: custom metadata the
   * object storage keeps with it (only a deletion receipt has any, src/deletion-receipts.ts); the disk
   * store keeps none.
   */
  put(key: string, body: Uint8Array, meta: { contentType: string; cacheControl?: string; metadata?: Readonly<Record<string, string>> }): Promise<void>;
  get(key: string): Promise<StoredFile | null>;
  /** Deletes exactly these keys. A key that is already gone is not an error. */
  delete(keys: string[]): Promise<void>;
}

/**
 * A label a client writing straight to the store could have stored with an object without it
 * being signed (Plan 7a, the second trial: the storage takes cache-control, content-encoding and
 * content-disposition unsigned on a signed write). content-language, expires and metadata are
 * listed too, as a precaution: the trial did not try them. No object the app writes itself has
 * any of them but cache-control, and serving never passes one on.
 */
export type StoredLabel = "cache-control" | "content-encoding" | "content-disposition" | "content-language" | "expires" | "metadata";

/** What one look at an object that exists found (DirectStore.inspect). */
export type Inspected = {
  /** The object's real size, in bytes. */
  size: number;
  /** The SHA-256 the store holds for it, 64 lower-case hex characters, or null when it gave none. */
  sha256: string | null;
  /** Its first bytes: as many as asked for, or the whole object when it is shorter. */
  head: Uint8Array;
  /** The labels stored with it, each once, in the order of StoredLabel. */
  labels: StoredLabel[];
};

/** What a route may decide about a signed upload address; the adapter fixes everything else. */
export type DirectPutArgs = {
  /** A claimed step key or a part key, minted by directStepKey or directPartKey (src/object-keys.ts). */
  key: DirectKey;
  /** The declared byte count. */
  bytes: number;
  /** The declared SHA-256 of the content: 64 hex characters. */
  sha256: string;
  contentType: string;
};

/** A signed upload address: the URL, exactly the headers to send with the PUT, and when it stops working. */
export type DirectPut = { url: string; headers: Readonly<Record<string, string>>; expiresAt: number };

/**
 * Writing straight to the private store (Plan 7a, card U2): present only on a store that can
 * sign upload addresses (the Node target with its files on R2, the Worker with its signing
 * settings); absent on the folders, and wherever it is absent nothing may offer such an upload.
 * Every key is checked against the claimed step and part patterns (src/object-keys.ts) before
 * anything is signed or sent; the bucket is always the private one.
 */
export interface DirectStore extends DirectObjects {
  /** An address for one write of one object. Throws PresignError for anything it refuses. */
  presignPut(args: DirectPutArgs): Promise<DirectPut>;
}

/**
 * Looking at and removing objects under a direct key (Plan 7a, card U3): needs only the private store
 * itself, never a signing key, so it is present wherever that store is object storage (the Worker's
 * binding, always; the Node target with its files on R2), whether or not the site can sign. Every
 * clean-up and removal of a handed-out address uses this; only handing out an address needs a
 * DirectStore. Absent only where the files are on disk, where no direct key can name an object.
 */
export interface DirectObjects {
  /** One request to the store: the object's size, stored checksum, first `wantBytes` (1 to 65,536) bytes and labels; null when it is not there. */
  inspect(key: DirectKey, wantBytes: number): Promise<Inspected | null>;
  /** Deletes the object. One that is already gone is not an error. */
  remove(key: DirectKey): Promise<void>;
}

/**
 * The longest key both stores accept, in bytes (R2 allows 1,024). Keys are ASCII, so
 * bytes equal characters.
 */
export const MAX_KEY_BYTES = 512;

const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/;

/**
 * Throws Error("bad key") unless the key matches the file key pattern and is at most
 * MAX_KEY_BYTES long. Both adapters accept exactly the keys this accepts.
 */
export function checkKey(key: string): void {
  if (typeof key !== "string" || key.length > MAX_KEY_BYTES || !KEY_PATTERN.test(key)) throw new Error("bad key");
}

/** Throws unless every parameter is one both back ends store without loss. */
export function checkParams(params: readonly Value[]): void {
  for (const v of params) {
    if (typeof v !== "number") continue;
    if (!Number.isFinite(v)) throw new Error("number out of range");
    if (Number.isInteger(v) && !Number.isSafeInteger(v)) throw new Error("integer out of range");
  }
}

/**
 * Brings one row to the shared shape: blobs (an array of bytes, an ArrayBuffer or a
 * Uint8Array) become a Uint8Array, and an integral number outside the safe range
 * throws rather than being passed on rounded.
 */
export function normalizeRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (typeof v === "number") {
      if (Number.isInteger(v) && !Number.isSafeInteger(v)) throw new Error("integer out of range");
      out[k] = v;
    } else if (v instanceof Uint8Array) {
      out[k] = new Uint8Array(v);
    } else if (v instanceof ArrayBuffer) {
      out[k] = new Uint8Array(v.slice(0));
    } else if (Array.isArray(v)) {
      out[k] = Uint8Array.from(v as number[]);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

/** True when `err` is a UNIQUE or PRIMARY KEY constraint failure from either adapter. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/\bUNIQUE constraint failed\b/.test(e.message)) return true;
  }
  return false;
}

/** True when `err` is a NOT NULL constraint failure from either adapter. */
export function isNotNullViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/\bNOT NULL constraint failed\b/.test(e.message)) return true;
  }
  return false;
}

export type Config = {
  publicImageBase: string; // "" when the app serves published images itself, else an https origin
  setupCode: string | null; // null or shorter than 16 characters: setup is off
  /** Open (uncommitted, unexpired) uploads a workspace may have at once. Default 5. */
  maxOpenUploads?: number;
  /** The most bytes a shared image may have. Default 10 MB (10 × 1024 × 1024), DEFAULT_MEDIA_LIMITS in src/media.ts. */
  mediaImageMaxBytes?: number;
  /** The most pixels a shared image may have on a side. Default 8,192. */
  mediaImageMaxSide?: number;
  /** The most bytes a shared clip (a GIF or an MP4) may have. Default 50 MB (50 × 1024 × 1024). */
  mediaClipMaxBytes?: number;
  /**
   * How long a published image a re-publish replaced stays served before it is deleted,
   * so a viewer still on the previous page keeps its images. Default 10 minutes.
   */
  retiredGraceMs?: number;
  /** The tours and the app address in two-address mode. Absent or null: one address, no host check. */
  hosts?: Hosts | null;
  /**
   * The site's default storage allowance per workspace, in bytes, from the
   * STORAGE_ALLOWANCE_BYTES setting; a workspace's own number comes before it. Absent or
   * null: no limit. 0 is a limit.
   */
  storageAllowanceBytes?: number | null;
  /**
   * The host name sign-in links use on a one-address site, from the SITE_HOST setting, as
   * normaliseHost writes it. Used for links only: no request is checked against it.
   * Absent or null: none. It is not set in two-address mode, where the app address is used.
   */
  siteHost?: string | null;
  /**
   * Who to ask for an invite, from the INVITE_CONTACT setting, trimmed, as written: an
   * email address or an https address. The sign-in page checks it (src/signin/invite.ts)
   * and leaves out a value it cannot use. Absent or null: no contact is shown.
   */
  inviteContact?: string | null;
  /**
   * Who an account writes to when something is wrong with it, from the SUPPORT_CONTACT setting,
   * trimmed, as written: an email address or an https address, checked like INVITE_CONTACT
   * (supportContactFrom, src/deletion-notice.ts), a value it cannot use left out. Used only by the
   * deletion notice's last line. Absent or null: that line names no one.
   */
  supportContact?: string | null;
  /**
   * The address of the public page the desktop app is downloaded from, from the
   * DOWNLOAD_URL setting, as downloadUrlSetting (src/https-address.ts) keeps it: a strict
   * https address. The session answer hands it to the dashboard, which links to it. Absent
   * or null: no link is shown.
   */
  downloadUrl?: string | null;
  /**
   * The address of the site's help page, from the HELP_URL setting, as helpUrlSetting
   * (src/https-address.ts) keeps it: a strict https address. The session answer hands it to the
   * dashboard, whose account menu links to it as Help. Absent: no Help item.
   */
  helpUrl?: string;
  /**
   * The site's home page, from the HOME_URL setting, as homeUrlSetting (src/https-address.ts)
   * keeps it: an https address, or an http one on localhost. The mark and the name at the
   * top of the dashboard, sign-in and invite pages link to it (src/brand.ts). Absent or
   * null: they are no link.
   */
  homeUrl?: string | null;
  /**
   * The address of this copy's source code, from the SOURCE_URL setting, as sourceUrlSetting
   * (src/https-address.ts) keeps it: a strict https address. "Source code" at the foot of the
   * sign-in pages, the dashboard and the API documentation links to it (src/source.ts). Absent
   * or null: the default, SOURCE_URL_DEFAULT; a value that cannot be used never gets here.
   */
  sourceUrl?: string | null;
  /**
   * The credit line, from the CREDIT_LINE setting (creditLineSetting, src/credit.ts): false
   * with CREDIT_LINE=off, and then no tour, image or clip page of the site shows
   * "Made with Mythicshot". Absent: on, the default.
   */
  creditLine?: false;
  /**
   * Embedding tours in other websites, from the EMBEDDING setting (embeddingSetting,
   * src/embed.ts): true only with EMBEDDING=on, and then a public tour's page may be framed by any
   * site and the Tours page offers the Embed box. Absent: off, the default; a tour's page may then
   * be framed by the site's own dashboard only (tourFrameAncestors, src/page.ts) and the Tours
   * page has no Embed box.
   */
  embedding?: true;
  /**
   * Open sign-up, from the SIGNUP and SIGNUP_DAILY_LIMIT settings (signupSetting, src/signup.ts):
   * present only with SIGNUP=open, and then anyone can make an account from the sign-in page with an
   * email address, at most `dailyLimit` new accounts a day (UTC) for the whole site. Absent: the site
   * is invite-only, the default, exactly as before the setting existed.
   */
  signup?: { dailyLimit: number };
  /**
   * Where a brand-new account made by open sign-up goes once, right after it is made (or right after
   * it agrees to the site's terms), from the SIGNUP_NEXT_URL setting (signupNextUrlSetting,
   * src/signup.ts): an https address, or http on localhost. Absent: it goes where it always did.
   */
  signupNextUrl?: string;
  /**
   * The sign-in lifetimes in whole days, from SESSION_MAX_DAYS, CONNECTION_IDLE_DAYS and
   * CONNECTION_MAX_DAYS (lifetimesSetting, src/lifetimes.ts). A key that is absent is its
   * default (90, 90 and off); null is off. Read it through lifetimesOf.
   */
  lifetimes?: Partial<Lifetimes> | null;
  /**
   * Billing (src/billing-rules.ts, src/billing.ts), from STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET
   * and STRIPE_PUBLISHABLE_KEY (with the optional price overrides) as billingFromSettings checked them. Absent or null: billing is off, and
   * the site is as it was before billing in every answer. Never logged, answered or put in an error.
   */
  billing?: BillingSettings | null;
  /**
   * The most stored files one "Download all my data" may read (src/export.ts). Set by the
   * target, never by a setting: absent is the Workers limit within the call budget
   * (EXPORT_WORKER_FILES), and the Node server's entry sets null, no limit, since it has no
   * per-request limit on reading its own disk. A workspace with more files is refused before
   * any byte is sent.
   */
  exportFileReads?: number | null;
  /**
   * The operator's line at the foot of a designed mail (0.1.66, the storage mail), such as a
   * company's name and town, from the MAIL_FOOTER setting, trimmed, as written. The mail checks
   * it (mailFooterOf, src/storage-mail.ts: one line of at most 200 characters) and leaves out a
   * value it cannot use. Absent or null: no such line. Nothing of the product's own is written
   * there by default, since others run the platform too.
   */
  mailFooter?: string | null;
  /**
   * Uploads straight to storage (Plan 7a, src/media-direct.ts), from the DIRECT_UPLOADS setting:
   * true only with DIRECT_UPLOADS=on exactly (directUploadsSetting, src/direct.ts). Absent: off,
   * and no address is handed out even where the store can sign.
   */
  directUploads?: true;
  /**
   * The ideas board (Plan 22, src/ideas.ts), from the IDEAS_BOARD setting (ideasBoardSetting): true only with
   * IDEAS_BOARD=on, and then this install runs the board: its routes exist, and the session's answer says so.
   * Absent: off, the default, and no route of the board exists.
   */
  ideasBoard?: true;
  /**
   * Where the dashboard's link to the ideas board leads, from the IDEAS_URL setting (ideasUrlConfig,
   * src/ideas-settings.ts): absent while the setting is unset or empty, and the link is then the product's own
   * board (IDEAS_URL_DEFAULT); null with IDEAS_URL=off or a value that cannot be used, and there is then no link;
   * else the address. The session's answer hands the link to the dashboard (ideasLinkOf).
   */
  ideasUrl?: string | null;
};

export type Deps = {
  db: Db;
  drafts: FileStore;
  pub: FileStore;
  config: Config;
  now: () => number;
  /** What sends mail. Absent: mail is off. Read it through mailOf. */
  mail?: Mailer;
  /**
   * Takes work that goes on after the answer was given (a mail being sent), so the target
   * can keep it alive and wait for it. Absent: the work just runs. Use it through deferOf.
   */
  defer?: (work: Promise<unknown>) => void;
  /**
   * The client billing reaches Stripe through (src/stripe.ts). The entries make it from the key
   * when billing is on; tests hand in a fake. Absent: no request can reach Stripe, and a billing
   * route that needs it answers that the payment service is unavailable.
   */
  stripe?: Stripe;
  /**
   * Writing straight to the private store (DirectStore). Absent on a store that cannot sign
   * upload addresses. The parts of images and clips use it (src/media-direct.ts); with it absent,
   * GET /api/v1/uploads/direct says so and every part goes through the server.
   */
  direct?: DirectStore;
  /**
   * Looking at and removing objects under a direct key (DirectObjects): present wherever the private
   * store is object storage, signing settings or not. Absent only on a site whose files are on disk.
   * Read it through directObjectsOf, which falls back to `direct` (a signer can always remove).
   */
  directObjects?: DirectObjects;
  /**
   * The app's own static files (card W4a): files built and committed with a content hash in their
   * names, served through the app with its own headers: the clip editor's worker (src/clip/assets.ts).
   * The Node server carries them in its build (src/node/statics.ts), the Worker reads them through its
   * ASSETS binding (src/cloudflare/statics.ts). Absent: none is served, and the clip editor says this
   * browser cannot make a clip.
   */
  statics?: StaticFiles;
};

/** The app's own static files by their path, or null for a path that is none of them. */
export type StaticFiles = { get(path: string): Promise<Uint8Array | null> };

/** The deps' remover of direct objects: `directObjects`, else the signer, else none (files on disk). */
export function directObjectsOf(deps: Pick<Deps, "direct" | "directObjects">): DirectObjects | undefined {
  return deps.directObjects ?? deps.direct;
}

/** The mailer of these deps: the one they carry, or the one that is off and sends nothing. */
export function mailOf(deps: Deps): Mailer {
  return deps.mail ?? NO_MAIL;
}

/**
 * True when the site can mail a link: it has a mailer and an address for links, which come
 * from the settings alone. Without either, nothing that depends on a mailed link (a sign-in
 * link, an email change) can work.
 */
export function canMailLinks(deps: Deps): boolean {
  return mailOf(deps) !== NO_MAIL && linkOrigin(deps.config) !== null;
}

/**
 * The one line written when deferred work fails. Fixed: the failure itself is never
 * written, since it could carry anything a mail server or a back end put in its message.
 */
export const DEFER_FAILED = "background: work after an answer failed";

/**
 * Hands work that outlives the answer to the target. The answer never waits for it, and
 * it must never be given something to retry: a mail that failed after its text was sent
 * may have been delivered. Without a `defer` of their own the deps let the work run, and
 * a failure is the fixed line, so no rejection is ever left unhandled.
 */
export function deferOf(deps: Deps): (work: Promise<unknown>) => void {
  return (
    deps.defer ??
    ((work) => {
      void Promise.resolve(work).catch(() => console.error(DEFER_FAILED));
    })
  );
}

/**
 * Keeps track of deferred work for a target that has to wait for it itself. `defer` takes
 * the work; `settle` resolves when everything taken so far, and anything that work took
 * in turn, has ended. Work that fails calls `onFailure` once, with nothing of the error,
 * and counts as ended; `settle` never rejects.
 */
export function deferTracker(onFailure: () => void): { defer(work: Promise<unknown>): void; settle(): Promise<void> } {
  const open = new Set<Promise<void>>();
  return {
    defer(work) {
      const tracked: Promise<void> = Promise.resolve(work)
        .then(
          () => {},
          () => {
            try {
              onFailure();
            } catch {
              // A handler that fails changes nothing: the work has ended.
            }
          },
        )
        .then(() => {
          open.delete(tracked);
        });
      open.add(tracked);
    },
    async settle() {
      while (open.size > 0) await Promise.all([...open]);
    },
  };
}
