import { BufferedLog, MarkerPresence, ReceiptedDirect, ReceiptedObjects, withReceipts } from "../deletion-receipts.ts";
import { createApp } from "../app.ts";
import { AssetStatics } from "./statics.ts";
import { billingFromSettings, type BillingSettings } from "../billing-rules.ts";
import { billingAddressProblem } from "../billing.ts";
import { stripeOverFetch } from "../stripe.ts";
import { mediaLimitsProblem } from "../limits.ts";
import { SUBREQUEST_BUDGET, withBudget } from "../budget.ts";
import { sweepWithinBudget, type SweepSummary } from "../billing-sweep.ts";
import { storageSweepWithinBudget, type StorageSweepSummary } from "../storage-alert.ts";
import { scheduledParts, type ScheduledParts } from "../scheduled.ts";
import { parseEmail } from "../accounts.ts";
import { auditTrimSwitchedOn, auditTrimWithinBudget, type AuditTrimSummary } from "../audit-trim.ts";
import { auditTrimCounts, billingCounts, directCounts, monitorCounts, storageCounts } from "../job-counts.ts";
import { LEASE_WORKER_MS, type ScheduledJob } from "../jobs.ts";
import { runTick, type JobRunner, type RunnerContext, type TickResult } from "../tick.ts";
import { setClientAddress } from "../client.ts";
import { creditLineSetting } from "../credit.ts";
import { embeddingSetting } from "../embed.ts";
import { ideasBoardSetting, ideasUrlConfig, ideasUrlSetting } from "../ideas-settings.ts";
import { signupNextUrlSetting, signupSetting } from "../signup.ts";
import { SOURCE_URL_DEFAULT, downloadUrlSetting, helpUrlSetting, homeUrlSetting, sourceUrlSetting } from "../https-address.ts";
import { DEFAULT_LIFETIMES, LIFETIME_SETTINGS, lifetimesSetting, sameLifetimes, type LifetimeSetting } from "../lifetimes.ts";
import { HOST_ROLES, hostSettingsFrom, normaliseHost, resolveHosts, settingOf, type Hosts, type HostsResult } from "../hosts.ts";
import { DEFER_FAILED, type Config, type Deps } from "../ports.ts";
import { setupCodeFromEnv } from "../setup.ts";
import { allowanceFromSetting } from "../usage.ts";
import { D1Db } from "./db.ts";
import { R2DirectObjects, R2DirectStore, R2FileStore } from "./files.ts";
import { directSettings, directUploadsFromWorkerEnv, type DirectSigning } from "../direct.ts";
import { WORKER_SMTP_LIMITS, mailCheck, mailFromWorkerEnv, requestMailBound, workerMailSettings, type WorkerMailEnv, type WorkerMailOptions } from "./mail.ts";

/**
 * SETUP_CODE is a Worker secret, so `wrangler types` does not list it. Nor does it list
 * STORAGE_ALLOWANCE_BYTES, a var only an install that wants a limit adds to its own file,
 * or SITE_HOST, a var only a one-address install that wants sign-in links adds, or
 * IMG_HOST, the optional third address an install with two addresses may add, or
 * DOWNLOAD_URL, the address of the desktop app's download page an install may add, or
 * HELP_URL, the address of the site's help page for the account menu's Help item, or
 * HOME_URL, the site's home page the brand links to, which an install may add, or
 * SOURCE_URL, the address of the copy's source code the pages' source line links to, or
 * CREDIT_LINE, which an install sets to off to show no "Made with Mythicshot" line, or
 * EMBEDDING, which an install sets to on to let tours be shown inside other websites, or
 * SIGNUP, which an install sets to open to let anyone make an account, with SIGNUP_DAILY_LIMIT and
 * SIGNUP_NEXT_URL, or
 * IDEAS_BOARD, which an install sets to on to run the ideas board, and IDEAS_URL, where the dashboard's link to
 * the board leads (unset or empty: the product's own board; off: no link), or
 * the three sign-in lifetimes, SESSION_MAX_DAYS, CONNECTION_IDLE_DAYS and
 * CONNECTION_MAX_DAYS (src/lifetimes.ts), which an install may add to change a default, nor
 * the three billing settings (src/billing-rules.ts): STRIPE_API_KEY and STRIPE_WEBHOOK_SECRET
 * as secrets and STRIPE_PUBLISHABLE_KEY as a var, only on an install that bills, and the three
 * optional price overrides, STRIPE_PRICE_ID, STRIPE_PRICE_ID_YEARLY and STRIPE_PRICE_ID_PERSONAL,
 * vars, only on one that names its prices instead of finding them by their lookup keys, and the
 * optional STRIPE_PLANS, a var, the list of the plans sold.
 * Nor the mail settings (src/cloudflare/mail.ts): MAIL_MODE, MAIL_FROM, SMTP_HOST, SMTP_PORT and
 * SMTP_USER as vars and SMTP_PASSWORD as a secret, and the optional second server's SMTP2_HOST,
 * SMTP2_PORT and SMTP2_USER as vars and SMTP2_PASSWORD as a secret, only on an install that mails.
 * Nor the audit trim's four (src/audit-trim.ts), AUDIT_KEEP_DAYS, AUDIT_ADMIN_KEEP_DAYS, AUDIT_TRIM and
 * AUDIT_TRIM_ALLOW_DUE, read by the scheduled handler only. Nor OPERATOR_MAIL_TO, the operator's address
 * for the monitor's mails, a var only the scheduled handler reads. Nor the four optional signing
 * settings of uploads straight to the private bucket (Plan 7a, src/direct.ts): R2_ACCOUNT_ID and
 * R2_PRIVATE_BUCKET as vars, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY as secrets, only on an
 * install that has made the second key; without them nothing changes. Nor DIRECT_UPLOADS, a var:
 * exactly `on` lets an install with the four hand out those addresses (src/media-direct.ts); unset,
 * empty or off is off, and any other value is off with its one line, said once per isolate.
 */
type WorkerEnv = WorkerMailEnv & Env & { R2_ACCOUNT_ID?: unknown; R2_PRIVATE_BUCKET?: unknown; R2_ACCESS_KEY_ID?: unknown; R2_SECRET_ACCESS_KEY?: unknown; OPERATOR_MAIL_TO?: unknown; SETUP_CODE?: string; STORAGE_ALLOWANCE_BYTES?: unknown; SITE_HOST?: unknown; INVITE_CONTACT?: unknown; SUPPORT_CONTACT?: unknown; IMG_HOST?: unknown; DOWNLOAD_URL?: unknown; HELP_URL?: unknown; HOME_URL?: unknown; SOURCE_URL?: unknown; CREDIT_LINE?: unknown; DIRECT_UPLOADS?: unknown; EMBEDDING?: unknown; SIGNUP?: unknown; SIGNUP_DAILY_LIMIT?: unknown; SIGNUP_NEXT_URL?: unknown; IDEAS_BOARD?: unknown; IDEAS_URL?: unknown; STRIPE_API_KEY?: unknown; STRIPE_WEBHOOK_SECRET?: unknown; STRIPE_PRICE_ID?: unknown; STRIPE_PUBLISHABLE_KEY?: unknown; STRIPE_PRICE_ID_YEARLY?: unknown; STRIPE_PRICE_ID_PERSONAL?: unknown; AUDIT_KEEP_DAYS?: unknown; AUDIT_ADMIN_KEEP_DAYS?: unknown; AUDIT_TRIM?: unknown; AUDIT_TRIM_ALLOW_DUE?: unknown } & Partial<Record<LifetimeSetting, unknown>>;

/**
 * Who to ask for an invite, from the Worker's var INVITE_CONTACT, trimmed, or null when it
 * is unset, empty or not text. It is passed on as written: the sign-in page checks it and
 * leaves out a value it cannot use, so no value closes any path.
 */
export function inviteContactFromWorkerEnv(env: { INVITE_CONTACT?: unknown }): string | null {
  if (typeof env.INVITE_CONTACT !== "string") return null;
  const text = env.INVITE_CONTACT.trim();
  return text === "" ? null : text;
}

/**
 * The host name sign-in links use on a one-address install, from the Worker's var
 * SITE_HOST, or null. With two addresses it is ignored: links then use the app address.
 * Unset, empty, not text or not a host name is null and nothing else: it is used for
 * links only, so a value that cannot be used closes no path; with mail switched on, the
 * mail settings' line names it (workerMailSettings).
 */
export function siteHostFromWorkerEnv(env: { SITE_HOST?: unknown }, hosts: Hosts | null): string | null {
  if (hosts !== null || typeof env.SITE_HOST !== "string") return null;
  return normaliseHost(env.SITE_HOST);
}

/** The site host as a config key, for reading the mail settings before the deps are made. */
function siteHostConfig(env: { SITE_HOST?: unknown }, hosts: Hosts | null): { siteHost?: string } {
  const siteHost = siteHostFromWorkerEnv(env, hosts);
  return siteHost === null ? {} : { siteHost };
}

/**
 * The addresses from the Worker's vars: TOURS_HOST and APP_HOST, and beside them the
 * optional IMG_HOST (every `<ROLE>_HOST` of HOST_ROLES). All empty or unset is one-address
 * mode; addresses that cannot be used give their problem, a fixed line that names the vars
 * and never repeats a value. A var that is present but is not text (a JSON var, or a
 * binding given that name) is a value that cannot be used, never an unset one: reading it
 * as unset could quietly turn two addresses into one.
 */
export function hostsFromWorkerEnv(env: { TOURS_HOST?: unknown; APP_HOST?: unknown; IMG_HOST?: unknown }): HostsResult {
  const vars = hostSettingsFrom<unknown>(env);
  for (const role of HOST_ROLES) {
    const value = vars[role];
    if (value !== undefined && typeof value !== "string") {
      return { ok: false, problem: `${settingOf(role)} is not a host name. Write it like ${role}.example.com, without https:// and without a path.` };
    }
  }
  return resolveHosts(vars as Partial<Record<(typeof HOST_ROLES)[number], string>>);
}

/**
 * The site's default storage allowance from the Worker's var STORAGE_ALLOWANCE_BYTES:
 * unset or empty is no limit, digits are the limit. A var that is present but is not text
 * (a JSON number, or a binding given that name) is a value that cannot be used, never an
 * unset one: reading it as unset would quietly lift the limit.
 */
export function allowanceFromWorkerEnv(env: { STORAGE_ALLOWANCE_BYTES?: unknown }): ReturnType<typeof allowanceFromSetting> {
  const value = env.STORAGE_ALLOWANCE_BYTES;
  // Any text that is not digits gives the one fixed line, which is all that is wanted here.
  if (value !== undefined && typeof value !== "string") return allowanceFromSetting("not text");
  return allowanceFromSetting(value);
}

/**
 * `hosts` is what hostsFromWorkerEnv gave for this env: both addresses, or null for
 * one-address mode. `storageAllowanceBytes` is what allowanceFromWorkerEnv gave: with
 * null (no limit) the config has no such key, as before the setting existed.
 *
 * The deps carry the mailer of the mail settings (mailFromWorkerEnv, src/cloudflare/mail.ts)
 * when MAIL_MODE is `smtp` and every mail setting can be used, and no mailer otherwise, so
 * mail is then off exactly as before this target could send any. Making it contacts nothing.
 * `mailOptions` replaces how its connections are made (tests). `ctx` is the request's
 * context: with it, deferred work (a mail being sent after the answer, as on the Node target)
 * is handed to the runtime (`waitUntil`), which keeps the Worker alive until the work ends;
 * a failure of that work is one fixed line.
 */
export function depsFromEnv(
  env: WorkerEnv,
  hosts: Hosts | null,
  storageAllowanceBytes: number | null = null,
  ctx?: { waitUntil(work: Promise<unknown>): void },
  billing: BillingSettings | null = null,
  mailOptions: WorkerMailOptions = {},
): Deps {
  const siteHost = siteHostFromWorkerEnv(env, hosts);
  const inviteContact = inviteContactFromWorkerEnv(env);
  // Who to write to (the deletion notice), passed on as written: the mail checks it.
  const supportContact = typeof env.SUPPORT_CONTACT === "string" && env.SUPPORT_CONTACT.trim() !== "" ? env.SUPPORT_CONTACT.trim() : null;
  // A var that is not text, or not a usable address, is left out (downloadUrlSetting).
  const downloadUrl = downloadUrlSetting(env.DOWNLOAD_URL).url;
  // The site's help page: a var that is not text, or not a usable address, is left out (helpUrlSetting).
  const helpUrl = helpUrlSetting(env.HELP_URL).url;
  // The site's home page: a var that is not text, or not a usable address, is left out (homeUrlSetting).
  const homeUrl = homeUrlSetting(env.HOME_URL).url;
  // The source line's address: the default unless the var names another usable one. The fetch
  // handler has refused a var that cannot be used before it gets here (sourceUrlFromWorkerEnv).
  const source = sourceUrlFromWorkerEnv(env);
  const sourceUrl = source.ok && source.url !== SOURCE_URL_DEFAULT ? source.url : null;
  // The sign-in lifetimes: a var that cannot be used is its default (lifetimesSetting).
  const { lifetimes } = lifetimesSetting(lifetimeVars(env));
  const config: Config = {
    // Empty by default: the app serves published images on /p/<name> through the PUB
    // binding. When set, the public bucket serves them itself on its own custom domain,
    // so the app cannot add headers to them, and that domain MUST carry a response-header
    // rule adding `X-Content-Type-Options: nosniff` and
    // `Content-Security-Policy: default-src 'none'; sandbox` (see wrangler.jsonc).
    publicImageBase: env.PUBLIC_IMAGE_BASE ?? "",
    setupCode: setupCodeFromEnv(env.SETUP_CODE),
    hosts,
    ...(storageAllowanceBytes === null ? {} : { storageAllowanceBytes }),
    ...(siteHost === null ? {} : { siteHost }),
    ...(inviteContact === null ? {} : { inviteContact }),
    ...(supportContact === null ? {} : { supportContact }),
    ...(downloadUrl === null ? {} : { downloadUrl }),
    ...(helpUrl === null ? {} : { helpUrl }),
    ...(homeUrl === null ? {} : { homeUrl }),
    ...(sourceUrl === null ? {} : { sourceUrl }),
    // The credit line (src/credit.ts): off only with CREDIT_LINE=off.
    ...(creditLineSetting(env.CREDIT_LINE) ? {} : { creditLine: false as const }),
    // Embedding (src/embed.ts): on only with EMBEDDING=on; a var that is not that text is off.
    ...(embeddingSetting(env.EMBEDDING).on ? { embedding: true as const } : {}),
    // Open sign-up (src/signup.ts): only with SIGNUP=open; a var that is not that text is invite-only.
    ...signupConfigOf(env),
    // Where a new account made by sign-up lands once (src/signup.ts): only a usable address.
    ...(signupNextUrlSetting(env.SIGNUP_NEXT_URL).url === null ? {} : { signupNextUrl: signupNextUrlSetting(env.SIGNUP_NEXT_URL).url as string }),
    // The ideas board (src/ideas.ts): on only with IDEAS_BOARD=on exactly; the link as IDEAS_URL says (ideasUrlConfig).
    ...(ideasBoardSetting(env.IDEAS_BOARD).on ? { ideasBoard: true as const } : {}),
    ...ideasUrlConfig(env.IDEAS_URL),
    // Uploads straight to storage (src/media-direct.ts): on only with DIRECT_UPLOADS=on exactly.
    ...(directUploadsFromWorkerEnv(env) ? { directUploads: true as const } : {}),
    ...(sameLifetimes(lifetimes, DEFAULT_LIFETIMES) ? {} : { lifetimes }),
    ...(billing === null ? {} : { billing }),
  };
  // No mailer at all while mail is off, so the deps are then the ones of a site without mail.
  // A request's mail (it has a context, so its mail runs in waitUntil) is held to one bound
  // in all; a scheduled run's mails each have their own time.
  const limits = mailOptions.limits ?? WORKER_SMTP_LIMITS;
  const options = ctx === undefined || mailOptions.boundMs !== undefined ? mailOptions : { ...mailOptions, boundMs: requestMailBound(limits) };
  const mail = mailFromWorkerEnv(env, config, options).mailer;
  const signing = directSigningFromWorkerEnv(env);
  // Every delete is noted for a deletion receipt, written once at the end of the invocation, for the
  // safety copy (src/deletion-receipts.ts): a request's, with the work it deferred, by the fetch handler
  // (INVOCATIONS); a run without a context (a scheduled one) by flushReceipts, its logs kept in PENDING_LOGS.
  const log: BufferedLog = new BufferedLog(new R2FileStore(env.DRAFTS), WORKER_PRESENCE, undefined, ctx === undefined ? () => void PENDING_LOGS.add(log) : undefined);
  const stores = withReceipts(new R2FileStore(env.DRAFTS), new R2FileStore(env.PUB), log);
  const deferred = new Set<Promise<unknown>>();
  const deps: Deps = {
    db: new D1Db(env.DB),
    drafts: stores.drafts,
    pub: stores.pub,
    config,
    now: () => Date.now(),
    ...(mail === null ? {} : { mail }),
    ...(billing === null ? {} : { stripe: stripeOverFetch(billing.apiKey) }),
    // Uploads straight to the private bucket (Plan 7a): signing only with all four signing settings; images and clips use it (src/media-direct.ts).
    ...(signing === null ? {} : { direct: new ReceiptedDirect(new R2DirectStore(env.DRAFTS, signing), log) }),
    // Looking at and removing objects under a direct key needs only the binding: always there, so the
    // clean-up and every removal of a handed-out address go on whatever the signing settings say.
    directObjects: new ReceiptedObjects(new R2DirectObjects(env.DRAFTS), log),
    // The app's own static files (src/cloudflare/statics.ts): the clip editor's worker, through the ASSETS binding.
    ...(env.ASSETS === undefined ? {} : { statics: new AssetStatics(env.ASSETS) }),
    ...(ctx === undefined
      ? {}
      : {
          defer: (work: Promise<unknown>) => {
            // What the runtime waits for never rejects, and nothing of a failure is written. The
            // request's one receipt waits for every piece of it (INVOCATIONS).
            const p: Promise<unknown> = Promise.resolve(work).catch(() => console.error(DEFER_FAILED));
            deferred.add(p);
            void p.finally(() => deferred.delete(p));
            ctx.waitUntil(p);
          },
        }),
  };
  INVOCATIONS.set(deps, {
    log,
    settle: async () => {
      while (deferred.size > 0) await Promise.all([...deferred]);
    },
  });
  return deps;
}

/** Each request's deps: its own receipt log, and a wait for the work it deferred (fetch flushes once). */
const INVOCATIONS = new WeakMap<Deps, { log: BufferedLog; settle: () => Promise<void> }>();

/** Writes the one deletion receipt of a request, once its answer and every piece of work it deferred have ended; never throws. */
export async function flushRequestReceipts(deps: Deps): Promise<void> {
  const inv = INVOCATIONS.get(deps);
  if (inv === undefined) return;
  try {
    await inv.settle();
  } finally {
    await inv.log.flush();
  }
}

/** Whether the safety copy is set up, looked at once an hour at most per isolate (src/deletion-receipts.ts). */
const WORKER_PRESENCE = new MarkerPresence();
/** The receipt logs of this isolate's runs without a context (the scheduled ones) not flushed yet. */
const PENDING_LOGS = new Set<BufferedLog>();

/**
 * Writes the gathered deletion receipts of the scheduled runs (one per deps that deleted anything);
 * never throws. A log's keys are pushed before it is added here, so keys noted during a flush wait
 * for the next one, never lost.
 */
export async function flushReceipts(): Promise<void> {
  const logs = [...PENDING_LOGS];
  PENDING_LOGS.clear();
  await Promise.all(logs.map((l) => l.flush()));
}

/** Whether this isolate has said the line for signing settings that cannot be used. */
let directSaid = false;


/**
 * The signing settings of uploads straight to the private bucket (directSettings, src/direct.ts):
 * all four, or null. None is the default and says nothing; some, or one of the wrong shape, is
 * null too, with its fixed line said once per isolate (it names settings, never a value), so
 * nothing breaks and uploads keep going through the Worker.
 */
export function directSigningFromWorkerEnv(env: { R2_ACCOUNT_ID?: unknown; R2_PRIVATE_BUCKET?: unknown; R2_ACCESS_KEY_ID?: unknown; R2_SECRET_ACCESS_KEY?: unknown }): DirectSigning | null {
  const checked = directSettings(env);
  if (checked.ok) return checked.signing;
  if (!directSaid) {
    directSaid = true;
    console.error(checked.problem);
  }
  return null;
}

/**
 * The address of this copy's source code from the Worker's var SOURCE_URL (sourceUrlSetting):
 * unset or empty is the default, a strict https address is kept, and anything else, a var that
 * is not text included, gives the one fixed line. The fetch handler then closes every path, as
 * it does for the other settings Node refuses at the start.
 */
export function sourceUrlFromWorkerEnv(env: { SOURCE_URL?: unknown }): ReturnType<typeof sourceUrlSetting> {
  return sourceUrlSetting(env.SOURCE_URL);
}

/** The billing settings from the Worker's secrets and vars (billingFromSettings): all three, or billing is off; and the optional price overrides beside them. */
export function billingFromWorkerEnv(env: { STRIPE_API_KEY?: unknown; STRIPE_WEBHOOK_SECRET?: unknown; STRIPE_PRICE_ID?: unknown; STRIPE_PUBLISHABLE_KEY?: unknown; STRIPE_PRICE_ID_YEARLY?: unknown; STRIPE_PRICE_ID_PERSONAL?: unknown; STRIPE_PLANS?: unknown }): ReturnType<typeof billingFromSettings> {
  return billingFromSettings({
    STRIPE_API_KEY: env.STRIPE_API_KEY,
    STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_ID: env.STRIPE_PRICE_ID,
    STRIPE_PUBLISHABLE_KEY: env.STRIPE_PUBLISHABLE_KEY,
    STRIPE_PRICE_ID_YEARLY: env.STRIPE_PRICE_ID_YEARLY,
    STRIPE_PRICE_ID_PERSONAL: env.STRIPE_PRICE_ID_PERSONAL,
    STRIPE_PLANS: env.STRIPE_PLANS,
  });
}

/** Whether this isolate has said the line for a HELP_URL that cannot be used. */
let helpSaid = false;
/** Whether this isolate has said the line for a DOWNLOAD_URL that cannot be used. */
let downloadSaid = false;
/** Whether this isolate has said the line for a HOME_URL that cannot be used. */
let homeSaid = false;
/** Whether this isolate has said the line for an EMBEDDING that is neither on nor off. */
let embeddingSaid = false;
/** Whether this isolate has said the lines for the ideas board's settings that cannot be used. */
let ideasSaid = false;
/** Whether this isolate has said the lines for open sign-up's settings that cannot be used. */
let signupSaid = false;

/** The config's open sign-up key from the Worker's vars, or nothing on an invite-only site. */
function signupConfigOf(env: { SIGNUP?: unknown; SIGNUP_DAILY_LIMIT?: unknown }): { signup?: { dailyLimit: number } } {
  const read = signupSetting(env.SIGNUP, env.SIGNUP_DAILY_LIMIT);
  return read.signup === null ? {} : { signup: read.signup };
}
/** Whether this isolate has said the lines for the sign-in lifetimes that cannot be used. */
let lifetimesSaid = false;
/** Whether this isolate has said the lines for mail settings that cannot be used. */
let mailSaid = false;

/**
 * The cron name of the operator's mail check (mailCheck, src/cloudflare/mail.ts). It is not a
 * schedule, so no Cron Trigger ever sends it: only an operator running the scheduled handler by
 * hand, with `wrangler dev --test-scheduled` and `/__scheduled?cron=mail-check` (the Cloudflare
 * runbook, "Mail"), reaches the check. No request reaches it.
 */
export const MAIL_CHECK_CRON = "mail-check";

/**
 * The operator's mail check from the scheduled handler: the settings read as a request reads
 * them, then each mail server is connected to, signed in to and left, with nothing sent. Each
 * line is logged; none holds a value. Settings of the site that cannot be used check nothing.
 */
export async function scheduledMailCheck(env: WorkerEnv, opts: WorkerMailOptions = {}): Promise<string[]> {
  const hosts = hostsFromWorkerEnv(env);
  if (!hosts.ok) {
    console.log("mail check: a setting of the site cannot be used; nothing was checked.");
    return [];
  }
  const config: Config = { publicImageBase: "", setupCode: null, hosts: hosts.hosts, ...siteHostConfig(env, hosts.hosts) };
  const lines = await mailCheck(env, config, opts);
  for (const line of lines) console.log(line);
  return lines;
}

/** The three sign-in lifetime vars of the env, by name. */
function lifetimeVars(env: Partial<Record<LifetimeSetting, unknown>>): Partial<Record<LifetimeSetting, unknown>> {
  return Object.fromEntries(LIFETIME_SETTINGS.map((name) => [name, env[name]]));
}

/**
 * The billing sweep on Workers (src/billing-sweep.ts, 0.1.62): what the scheduled handler below
 * runs, one sweep within the call budget of one invocation. BILLING_REMOVAL is a var only an
 * install that wants removal adds (removalSwitchedOn: `on`, else off). Settings that cannot be
 * used make it do nothing, with the same one line each the fetch handler writes; so does a site
 * without billing. Each summary line is logged; none holds a value of the settings. With mail off
 * (no mail settings, or settings that cannot be used) no warning is ever recorded here and nothing
 * is ever removed, as on the Node target; with mail on, the warnings go out through the Worker's
 * mailer (src/cloudflare/mail.ts), and removal follows them as on Node. The scheduled handler runs
 * the sweep through the tick (workerRunners, Plan 7c); this form, on a meter of its own, is the
 * sweep alone.
 */
export async function scheduledSweep(env: WorkerEnv & { BILLING_REMOVAL?: unknown }, used?: { calls: number }): Promise<SweepSummary | null> {
  const hosts = hostsFromWorkerEnv(env);
  const allowance = allowanceFromWorkerEnv(env);
  const billing = billingFromWorkerEnv(env);
  if (!hosts.ok || !allowance.ok || !billing.ok) {
    console.error("billing sweep: a setting cannot be used; nothing was swept");
    return null;
  }
  const deps = depsFromEnv(env, hosts.hosts, allowance.bytes, undefined, billing.billing);
  if (billingAddressProblem(deps.config) !== null) {
    console.error("billing sweep: a setting cannot be used; nothing was swept");
    return null;
  }
  const run = await sweepWithinBudget(deps, env.BILLING_REMOVAL);
  if (used !== undefined) used.calls += run.calls;
  return run.summary;
}

/**
 * The storage sweep on Workers (src/storage-alert.ts, 0.1.66): the low storage mails a request's
 * own check did not send, and the re-arming of workspaces seen below 70%, within the call budget
 * of one invocation, with or without billing. With mail off the deps carry no mailer and the
 * sweep reads and sends nothing (it says mail is off); with mail on it sends through the Worker's
 * mailer (src/cloudflare/mail.ts), one mail at a time, as on the Node target. The scheduled
 * handler runs it through the tick (workerRunners, Plan 7c); this form is the sweep alone.
 * Settings that cannot be used make it do nothing.
 */
export async function scheduledStorageSweep(env: WorkerEnv, used?: { calls: number }): Promise<StorageSweepSummary | null> {
  const hosts = hostsFromWorkerEnv(env);
  const allowance = allowanceFromWorkerEnv(env);
  const billing = billingFromWorkerEnv(env);
  if (!hosts.ok || !allowance.ok || !billing.ok) {
    console.error("storage sweep: a setting cannot be used; nothing was swept");
    return null;
  }
  const deps = depsFromEnv(env, hosts.hosts, allowance.bytes, undefined, billing.billing);
  const run = await storageSweepWithinBudget(deps);
  if (used !== undefined) used.calls += run.calls;
  return run.summary;
}

/**
 * The audit trim on Workers (src/audit-trim.ts, 0.1.78): one trim within the call budget of one
 * invocation, from the vars AUDIT_KEEP_DAYS and AUDIT_TRIM, which only an install that wants them
 * adds. It deletes only with AUDIT_TRIM=on; otherwise it reads nothing at all (no scan of the
 * record, and no failed run on a database without migration 0029) and says so in one line, and
 * null is answered. It needs the database alone, so it runs with or without billing, and no other
 * setting stops it: the deps are made without addresses or billing, which the trim never reads.
 * The scheduled handler runs it through the tick (workerRunners, Plan 7c); in the steps of
 * scheduledStepsFor it comes after the two sweeps: `used` holds the calls they made (or a failed
 * step's whole budget), and the trim takes only what is left, reading nothing (null) when that is
 * too little for the probe and one delete. Each line it logs holds counts and times only.
 */
export async function scheduledAuditTrim(env: WorkerEnv, used: { calls: number } = { calls: 0 }): Promise<AuditTrimSummary | null> {
  return workerAuditTrim(depsFromEnv(env, null), env, used.calls, false);
}

/**
 * The audit trim from the Worker's vars on `deps`, after `spent` calls of the same invocation, as a
 * dry run with `dryRun` (a trial run of the tick: it counts, whatever AUDIT_TRIM says). A database
 * without migration 0029: its one clear line, and it throws.
 */
async function workerAuditTrim(deps: Deps, env: WorkerEnv, spent: number, dryRun: boolean, log?: (line: string) => void): Promise<AuditTrimSummary | null> {
  try {
    return (await auditTrimWithinBudget(deps, { keep: env.AUDIT_KEEP_DAYS, adminKeep: env.AUDIT_ADMIN_KEEP_DAYS, trim: env.AUDIT_TRIM, allowDue: env.AUDIT_TRIM_ALLOW_DUE }, log, spent, dryRun)).summary;
  } catch (err) {
    // A database the migrations were not applied to: one clear line, and the step fails.
    if (/no such table: audit_hold\b/.test(String((err as Error)?.message ?? ""))) console.error(HOLD_TABLE_MISSING);
    throw err;
  }
}

/** The line for a database without migration 0029. */
export const HOLD_TABLE_MISSING = "audit trim: the audit hold table is missing: apply the migrations";

/**
 * The operator's address for the monitor's mails, from the Worker's var OPERATOR_MAIL_TO: the
 * address as parseEmail gives it, or null when it is unset, empty, not text or not an address.
 * Read by the scheduled handler only, never by a request; never logged.
 */
export function operatorMailFromWorkerEnv(env: { OPERATOR_MAIL_TO?: unknown }): string | null {
  return typeof env.OPERATOR_MAIL_TO === "string" && env.OPERATOR_MAIL_TO.trim() !== "" ? parseEmail(env.OPERATOR_MAIL_TO) : null;
}

/**
 * How many jobs one tick starts on the Worker: ONE. Each job's own budget is already sized to one
 * invocation (SUBREQUEST_BUDGET, 40 of the Free plan's 50 subrequests), and Cloudflare's limits for a
 * scheduled invocation (its CPU time, its subrequests) are not confirmed from Cloudflare's own pages
 * (Plan 7b), so a second job in the same invocation could not have a budget of its own. The Cron
 * Trigger fires every 5 minutes on the 15-minute grid of slots, so three jobs can run inside one slot;
 * the order (src/jobs.ts, candidatesOf) takes the soonest deadline first, so every job runs in every
 * one of its slots and none turns late from waiting (test/jobs.test.ts simulates it).
 */
export const WORKER_JOBS_PER_TICK = 1;

/** The one error a tick ends with when its run failed, or when the schedule is missing, so the invocation is reported as failed. Fixed text. */
export const TICK_FAILED = "tick: a run failed or the schedule is missing; the line above says which";

/** Thrown by a runner whose settings cannot be used, after its own fixed line: the run is recorded as failed. */
function refusedRun(line: string): never {
  console.error(line);
  throw new Error(line);
}

/**
 * Each job's runner on the Worker (src/tick.ts): the parts of src/scheduled.ts and the audit trim, on
 * the tick's meter, each counting the tick's calls before it (`spent`), each a dry run in a trial run,
 * each answering its counts (src/job-counts.ts). `usable` is false when a setting of the site cannot be
 * used: then the Monitor, the two sweeps and the clean-up fail with their one line each, and the trim,
 * which needs the database alone, still runs.
 */
export function workerRunners(env: WorkerEnv & { BILLING_REMOVAL?: unknown }, usable: boolean): Record<ScheduledJob, JobRunner> {
  const parts = (ctx: RunnerContext): ScheduledParts => {
    const spent = ctx.calls?.() ?? 0;
    return scheduledParts(ctx.deps, { removalSetting: env.BILLING_REMOVAL, operatorTo: operatorMailFromWorkerEnv(env), billingSweep: billingAddressProblem(ctx.deps.config) === null, spent: () => spent }, ctx.log);
  };
  return {
    monitor: async (ctx) => {
      if (!usable) refusedRun("monitor: a setting cannot be used; nothing was checked");
      return monitorCounts(await parts(ctx).monitor());
    },
    "billing-sweep": async (ctx) => {
      if (!usable) refusedRun("billing sweep: a setting cannot be used; nothing was swept");
      const s = await parts(ctx).billing({ dryRun: ctx.trial });
      // Left out, after its line: a billing address that cannot be used.
      if (s === null) throw new Error("billing sweep: left out");
      return billingCounts(s);
    },
    "storage-sweep": async (ctx) => {
      if (!usable) refusedRun("storage sweep: a setting cannot be used; nothing was swept");
      return storageCounts(await parts(ctx).storage({ dryRun: ctx.trial }));
    },
    // Read nothing: off, or (switched on, or a trial) too little of the budget left, which says so and goes on at the next tick.
    "audit-trim": async (ctx) => auditTrimCounts(await workerAuditTrim(ctx.deps, env, ctx.calls?.() ?? 0, ctx.trial, ctx.log), ctx.trial || auditTrimSwitchedOn(env.AUDIT_TRIM)),
    "direct-sweep": async (ctx) => {
      if (!usable) refusedRun("upload clean-up: a setting cannot be used; nothing was cleaned up");
      return directCounts(await parts(ctx).direct({ dryRun: ctx.trial }));
    },
  };
}

/**
 * One tick on the Worker: the schedule read from the database and what is due run, at most
 * WORKER_JOBS_PER_TICK jobs, within one SUBREQUEST_BUDGET; the slots are read at `slotAt`, the trigger's
 * scheduled time (the clock when absent). Before an admin started the jobs it only notes that it ticked. The deps are the site's own when its
 * settings can be used, and the database's alone otherwise (workerRunners says what then runs).
 */
export async function scheduledTick(env: WorkerEnv & { BILLING_REMOVAL?: unknown }, slotAt?: number): Promise<TickResult> {
  const hosts = hostsFromWorkerEnv(env);
  const allowance = allowanceFromWorkerEnv(env);
  const billing = billingFromWorkerEnv(env);
  const deps = hosts.ok && allowance.ok && billing.ok ? depsFromEnv(env, hosts.hosts, allowance.bytes, undefined, billing.billing) : depsFromEnv(env, null);
  return runTick(deps, workerRunners(env, hosts.ok && allowance.ok && billing.ok), { maxJobs: WORKER_JOBS_PER_TICK, budget: SUBREQUEST_BUDGET, leaseMs: LEASE_WORKER_MS, ...(slotAt === undefined ? {} : { slotAt }) });
}

/** The answer to every request while a setting cannot be used. */
function misconfigured(): Response {
  return new Response('{"error":"misconfigured"}', { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export default {
  // The tick (Plan 7c), from the one Cron Trigger in wrangler.jsonc, every 5 minutes: the schedule in
  // the database says what is due, and one job runs (scheduledTick), its slot read at the trigger's
  // scheduled time. Until an admin starts the jobs, the tick only notes that it ticked. A run that failed, or a
  // database without the schedule, fails the invocation at the end with one fixed line, so the
  // dashboard shows it. And the operator's mail check, for the one cron name no schedule has
  // (MAIL_CHECK_CRON).
  async scheduled(controller: ScheduledController, env: WorkerEnv & { BILLING_REMOVAL?: unknown }, _ctx: ExecutionContext): Promise<void> {
    // The operator's mail check, run by hand: it sends nothing, sweeps nothing and trims nothing.
    if ((controller as { cron?: unknown } | undefined)?.cron === MAIL_CHECK_CRON) {
      await scheduledMailCheck(env);
      return;
    }
    const scheduled = (controller as { scheduledTime?: unknown } | undefined)?.scheduledTime;
    let r: Awaited<ReturnType<typeof scheduledTick>>;
    try {
      r = await scheduledTick(env, typeof scheduled === "number" && Number.isFinite(scheduled) ? scheduled : undefined);
    } finally {
      // What the run deleted, in its deletion receipts (src/deletion-receipts.ts).
      await flushReceipts();
    }
    if (!r.ready || r.ran.some((x) => x.outcome === "failed")) throw new Error(TICK_FAILED);
  },
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Response | Promise<Response> {
    // A Worker cannot refuse to start, so a pair of addresses that cannot be used closes
    // every path instead, health included: serving one address quietly would put what
    // belongs on two addresses on one. No binding is used and nothing of the request or
    // of the values is logged.
    const hosts = hostsFromWorkerEnv(env);
    if (!hosts.ok) {
      console.error(`hosts: ${hosts.problem}`);
      return misconfigured();
    }
    // The same for a storage allowance that cannot be read: serving without it would
    // quietly lift the limit the install asked for.
    const allowance = allowanceFromWorkerEnv(env);
    if (!allowance.ok) {
      console.error(`storage: ${allowance.problem}`);
      return misconfigured();
    }
    // The same for billing settings of the wrong shape: the line names the setting, never its value.
    const billing = billingFromWorkerEnv(env);
    if (!billing.ok) {
      console.error(billing.problem);
      return misconfigured();
    }
    // The same for an address of the source code that cannot be used: the pages' source line
    // must lead to this copy's source, never quietly elsewhere. The line never holds the value.
    const source = sourceUrlFromWorkerEnv(env);
    if (!source.ok) {
      console.error(source.problem);
      return misconfigured();
    }
    // The client address, for rate limits only: the connecting address as Cloudflare gives
    // it, which a visitor cannot set. No other header is read for it, and it is kept only
    // when it is one bare IP address (setClientAddress checks); else it is unknown.
    setClientAddress(request, request.headers.get("cf-connecting-ip"));
    // A download page that cannot be used closes nothing: the link is left out, and its
    // one fixed line, which holds no value, is written once for the life of the isolate.
    if (!downloadSaid) {
      const download = downloadUrlSetting(env.DOWNLOAD_URL);
      if (download.problem !== null) {
        downloadSaid = true;
        console.error(download.problem);
      }
    }
    // Nor does a help page that cannot be used: the account menu shows no Help item, and its one fixed
    // line, which holds no value, is written once for the life of the isolate.
    if (!helpSaid) {
      const help = helpUrlSetting(env.HELP_URL);
      if (help.problem !== null) {
        helpSaid = true;
        console.error(help.problem);
      }
    }
    // Nor does a home page that cannot be used: the logo is no link, and its one fixed
    // line, which holds no value, is written once for the life of the isolate.
    if (!homeSaid) {
      const home = homeUrlSetting(env.HOME_URL);
      if (home.problem !== null) {
        homeSaid = true;
        console.error(home.problem);
      }
    }
    // Nor does an EMBEDDING that is neither on nor off: embedding is off, never on, and its one
    // fixed line, which holds no value, is written once for the life of the isolate.
    if (!embeddingSaid) {
      const embedding = embeddingSetting(env.EMBEDDING);
      if (embedding.problem !== null) {
        embeddingSaid = true;
        console.error(embedding.problem);
      }
    }
    // Nor does a SIGNUP that is neither invite nor open (the site stays invite-only), or a
    // SIGNUP_DAILY_LIMIT that cannot be used (200): each one fixed line, which holds no value, is
    // written once for the life of the isolate.
    if (!signupSaid) {
      signupSaid = true;
      for (const line of signupSetting(env.SIGNUP, env.SIGNUP_DAILY_LIMIT).problems) console.error(line);
      const signupNext = signupNextUrlSetting(env.SIGNUP_NEXT_URL);
      if (signupNext.problem !== null) console.error(signupNext.problem);
    }
    // Nor do the ideas board's settings: an IDEAS_BOARD that is neither on nor off leaves the board off, an IDEAS_URL
    // that cannot be used leaves no link; each one fixed line, which holds no value, is written once for the life of the isolate.
    if (!ideasSaid) {
      ideasSaid = true;
      for (const problem of [ideasBoardSetting(env.IDEAS_BOARD).problem, ideasUrlSetting(env.IDEAS_URL).problem]) if (problem !== null) console.error(problem);
    }
    // Nor do sign-in lifetimes that cannot be used: each is its default, and its one fixed
    // line, which holds no value, is written once for the life of the isolate.
    if (!lifetimesSaid) {
      lifetimesSaid = true;
      for (const line of lifetimesSetting(lifetimeVars(env)).problems) console.error(line);
    }
    // Nor do mail settings that cannot be used: mail is off (or goes through the first server
    // only), and each one fixed line, which holds no value, is written once for the life of the
    // isolate. The mail server is not contacted here: the first mail does that.
    if (!mailSaid) {
      mailSaid = true;
      for (const line of workerMailSettings(env, { publicImageBase: "", setupCode: null, hosts: hosts.hosts, ...siteHostConfig(env, hosts.hosts) }).lines) console.error(line);
    }
    // Each request gets its own metered ports, so one that goes over the call budget is logged.
    const defers = typeof (ctx as { waitUntil?: unknown } | undefined)?.waitUntil === "function" ? ctx : undefined;
    const deps = depsFromEnv(env, hosts.hosts, allowance.bytes, defers, billing.billing);
    // With billing on, Stripe's return address must be the site's own https address.
    const address = billingAddressProblem(deps.config);
    if (address !== null) {
      console.error(address);
      return misconfigured();
    }
    // And limits of shared items that would need more parts than an item may have.
    const media = mediaLimitsProblem(deps.config);
    if (media !== null) {
      console.error(media);
      return misconfigured();
    }
    // With billing on or off, nothing more is asked here: the plans' prices are read from Stripe
    // when a page or a checkout first needs them (src/billing-prices.ts), kept in this isolate's
    // memory a short time, so no request waits on Stripe or fails for it before it is needed.
    // What the request deleted goes in its deletion receipt after the answer (src/deletion-receipts.ts).
    const answered = withBudget(deps, request.method, async (metered) => createApp(metered).fetch(request, env, ctx));
    const flush = () => flushRequestReceipts(deps);
    const flushed = answered.then(flush, flush);
    if (defers !== undefined) {
      defers.waitUntil(flushed);
      return answered;
    }
    return flushed.then(() => answered);
  },
} satisfies ExportedHandler<WorkerEnv>;
