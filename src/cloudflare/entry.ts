import { createApp } from "../app.ts";
import { billingFromSettings, type BillingSettings } from "../billing-rules.ts";
import { billingAddressProblem } from "../billing.ts";
import { billingAfterCheck, checkPrice, priceCheckOf, priceProblem, takePriceWarnings, type PriceCheck } from "../billing.ts";
import { stripeOverFetch } from "../stripe.ts";
import { mediaLimitsProblem } from "../limits.ts";
import { SUBREQUEST_BUDGET, withBudget } from "../budget.ts";
import { sweepWithinBudget, type SweepSummary } from "../billing-sweep.ts";
import { storageSweepWithinBudget, type StorageSweepSummary } from "../storage-alert.ts";
import { scheduledParts, type ScheduledParts } from "../scheduled.ts";
import { parseEmail } from "../accounts.ts";
import { auditTrimWithinBudget, type AuditTrimSummary } from "../audit-trim.ts";
import { auditTrimCounts, billingCounts, directCounts, monitorCounts, storageCounts } from "../job-counts.ts";
import type { ScheduledJob } from "../jobs.ts";
import { runTick, type JobRunner, type RunnerContext, type TickResult } from "../tick.ts";
import { setClientAddress } from "../client.ts";
import { creditLineSetting } from "../credit.ts";
import { SOURCE_URL_DEFAULT, downloadUrlSetting, homeUrlSetting, sourceUrlSetting } from "../https-address.ts";
import { DEFAULT_LIFETIMES, LIFETIME_SETTINGS, lifetimesSetting, sameLifetimes, type LifetimeSetting } from "../lifetimes.ts";
import { HOST_ROLES, hostSettingsFrom, normaliseHost, resolveHosts, settingOf, type Hosts, type HostsResult } from "../hosts.ts";
import { DEFER_FAILED, type Config, type Deps } from "../ports.ts";
import { setupCodeFromEnv } from "../setup.ts";
import { allowanceFromSetting } from "../usage.ts";
import { D1Db } from "./db.ts";
import { R2DirectObjects, R2DirectStore, R2FileStore } from "./files.ts";
import { directSettings, type DirectSigning } from "../direct.ts";
import { WORKER_SMTP_LIMITS, mailCheck, mailFromWorkerEnv, requestMailBound, workerMailSettings, type WorkerMailEnv, type WorkerMailOptions } from "./mail.ts";

/**
 * SETUP_CODE is a Worker secret, so `wrangler types` does not list it. Nor does it list
 * STORAGE_ALLOWANCE_BYTES, a var only an install that wants a limit adds to its own file,
 * or SITE_HOST, a var only a one-address install that wants sign-in links adds, or
 * IMG_HOST, the optional third address an install with two addresses may add, or
 * DOWNLOAD_URL, the address of the desktop app's download page an install may add, or
 * HOME_URL, the site's home page the brand links to, which an install may add, or
 * SOURCE_URL, the address of the copy's source code the pages' source line links to, or
 * CREDIT_LINE, which an install sets to off to show no "Made with Mythicshot" line, or
 * the three sign-in lifetimes, SESSION_MAX_DAYS, CONNECTION_IDLE_DAYS and
 * CONNECTION_MAX_DAYS (src/lifetimes.ts), which an install may add to change a default, nor
 * the four billing settings (src/billing-rules.ts): STRIPE_API_KEY and STRIPE_WEBHOOK_SECRET
 * as secrets, STRIPE_PRICE_ID and STRIPE_PUBLISHABLE_KEY as vars, only on an install that bills,
 * and the optional fifth, STRIPE_PRICE_ID_YEARLY, a var, only on one that also sells the yearly price,
 * and the optional sixth, STRIPE_PRICE_ID_PERSONAL, a var, only on one that also sells the Personal plan.
 * Nor the mail settings (src/cloudflare/mail.ts): MAIL_MODE, MAIL_FROM, SMTP_HOST, SMTP_PORT and
 * SMTP_USER as vars and SMTP_PASSWORD as a secret, and the optional second server's SMTP2_HOST,
 * SMTP2_PORT and SMTP2_USER as vars and SMTP2_PASSWORD as a secret, only on an install that mails.
 * Nor the audit trim's three (src/audit-trim.ts), AUDIT_KEEP_DAYS, AUDIT_TRIM and
 * AUDIT_TRIM_ALLOW_DUE, read by the scheduled handler only. Nor OPERATOR_MAIL_TO, the operator's address
 * for the monitor's mails, a var only the scheduled handler reads. Nor the four optional signing
 * settings of uploads straight to the private bucket (Plan 7a, src/direct.ts): R2_ACCOUNT_ID and
 * R2_PRIVATE_BUCKET as vars, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY as secrets, only on an
 * install that has made the second key; without them nothing changes.
 */
type WorkerEnv = WorkerMailEnv & Env & { R2_ACCOUNT_ID?: unknown; R2_PRIVATE_BUCKET?: unknown; R2_ACCESS_KEY_ID?: unknown; R2_SECRET_ACCESS_KEY?: unknown; OPERATOR_MAIL_TO?: unknown; SETUP_CODE?: string; STORAGE_ALLOWANCE_BYTES?: unknown; SITE_HOST?: unknown; INVITE_CONTACT?: unknown; IMG_HOST?: unknown; DOWNLOAD_URL?: unknown; HOME_URL?: unknown; SOURCE_URL?: unknown; CREDIT_LINE?: unknown; STRIPE_API_KEY?: unknown; STRIPE_WEBHOOK_SECRET?: unknown; STRIPE_PRICE_ID?: unknown; STRIPE_PUBLISHABLE_KEY?: unknown; STRIPE_PRICE_ID_YEARLY?: unknown; STRIPE_PRICE_ID_PERSONAL?: unknown; AUDIT_KEEP_DAYS?: unknown; AUDIT_TRIM?: unknown; AUDIT_TRIM_ALLOW_DUE?: unknown } & Partial<Record<LifetimeSetting, unknown>>;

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
  // A var that is not text, or not a usable address, is left out (downloadUrlSetting).
  const downloadUrl = downloadUrlSetting(env.DOWNLOAD_URL).url;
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
    ...(downloadUrl === null ? {} : { downloadUrl }),
    ...(homeUrl === null ? {} : { homeUrl }),
    ...(sourceUrl === null ? {} : { sourceUrl }),
    // The credit line (src/credit.ts): off only with CREDIT_LINE=off.
    ...(creditLineSetting(env.CREDIT_LINE) ? {} : { creditLine: false as const }),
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
  return {
    db: new D1Db(env.DB),
    drafts: new R2FileStore(env.DRAFTS),
    pub: new R2FileStore(env.PUB),
    config,
    now: () => Date.now(),
    ...(mail === null ? {} : { mail }),
    ...(billing === null ? {} : { stripe: stripeOverFetch(billing.apiKey) }),
    // Uploads straight to the private bucket (Plan 7a): signing only with all four signing settings. No route uses it yet.
    ...(signing === null ? {} : { direct: new R2DirectStore(env.DRAFTS, signing) }),
    // Looking at and removing objects under a direct key needs only the binding: always there, so the
    // clean-up and every removal of a handed-out address go on whatever the signing settings say.
    directObjects: new R2DirectObjects(env.DRAFTS),
    ...(ctx === undefined
      ? {}
      : {
          defer: (work: Promise<unknown>) => {
            // What the runtime waits for never rejects, and nothing of a failure is written.
            ctx.waitUntil(Promise.resolve(work).catch(() => console.error(DEFER_FAILED)));
          },
        }),
  };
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

/** The billing settings from the Worker's secrets and vars (billingFromSettings): all four, or billing is off; and the optional yearly and Personal prices beside them. */
export function billingFromWorkerEnv(env: { STRIPE_API_KEY?: unknown; STRIPE_WEBHOOK_SECRET?: unknown; STRIPE_PRICE_ID?: unknown; STRIPE_PUBLISHABLE_KEY?: unknown; STRIPE_PRICE_ID_YEARLY?: unknown; STRIPE_PRICE_ID_PERSONAL?: unknown }): ReturnType<typeof billingFromSettings> {
  return billingFromSettings({
    STRIPE_API_KEY: env.STRIPE_API_KEY,
    STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_ID: env.STRIPE_PRICE_ID,
    STRIPE_PUBLISHABLE_KEY: env.STRIPE_PUBLISHABLE_KEY,
    STRIPE_PRICE_ID_YEARLY: env.STRIPE_PRICE_ID_YEARLY,
    STRIPE_PRICE_ID_PERSONAL: env.STRIPE_PRICE_ID_PERSONAL,
  });
}

/** The price check of this isolate (src/billing.ts, checkPrice): asked on the first request with billing on, then kept. */
function checkedPrice(deps: Deps): Promise<PriceCheck> {
  if (!deps.config.billing) return Promise.resolve("not_checked");
  const known = priceCheckOf(deps.config);
  return known === "not_checked" ? checkPrice(deps) : Promise.resolve(known);
}

/** Whether this isolate has said the line for a DOWNLOAD_URL that cannot be used. */
let downloadSaid = false;
/** Whether this isolate has said the line for a HOME_URL that cannot be used. */
let homeSaid = false;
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
    return (await auditTrimWithinBudget(deps, { keep: env.AUDIT_KEEP_DAYS, trim: env.AUDIT_TRIM, allowDue: env.AUDIT_TRIM_ALLOW_DUE }, log, spent, dryRun)).summary;
  } catch (err) {
    // A database the migrations were not applied to: one clear line, and the step fails.
    if (/no such table: audit_hold\b/.test(String((err as Error)?.message ?? ""))) console.error(HOLD_TABLE_MISSING);
    throw err;
  }
}

/** The line for a database without migration 0029. */
export const HOLD_TABLE_MISSING = "audit trim: the audit hold table is missing: apply the migrations";

/** The one error a scheduled invocation ends with when steps failed: how many, never what they said. */
export const SCHEDULED_FAILED = (n: number, of: number): string => `scheduled: ${n} of ${of} steps failed; the lines above name ${n === 1 ? "it" : "them"}`;

export type ScheduledStep = { name: string; run: (env: WorkerEnv, used: { calls: number }) => Promise<unknown> };


/**
 * Runs every step, also after one failed: each failure is one fixed line naming the step, and a
 * failed step counts as having spent a whole budget in `used` (it may have made any number of calls
 * before it stopped). The steps of the scheduled handler (scheduledStepsFor): the monitor, the
 * billing sweep and the storage sweep share ONE call meter, the monitor first, and add what they
 * made to `used`; the audit trim, last, reads `used`, takes what is left of the one budget and
 * reads nothing when that is too little (or while it is off). So the invocation as a whole stays
 * within one SUBREQUEST_BUDGET. After the last step, one fixed error says how many failed, so the
 * invocation is reported as failed.
 */
export async function runScheduledSteps(steps: readonly ScheduledStep[], env: WorkerEnv): Promise<void> {
  const used = { calls: 0 };
  let failed = 0;
  for (const step of steps) {
    const before = used.calls;
    try {
      await step.run(env, used);
    } catch {
      failed += 1;
      used.calls = before + SUBREQUEST_BUDGET;
      // Fixed text only: the error could carry anything a back end put in its message.
      console.error(`scheduled: ${step.name} stopped on an unexpected error`);
    }
  }
  if (failed > 0) throw new Error(SCHEDULED_FAILED(failed, steps.length));
}

/**
 * The operator's address for the monitor's mails, from the Worker's var OPERATOR_MAIL_TO: the
 * address as parseEmail gives it, or null when it is unset, empty, not text or not an address.
 * Read by the scheduled handler only, never by a request; never logged.
 */
export function operatorMailFromWorkerEnv(env: { OPERATOR_MAIL_TO?: unknown }): string | null {
  return typeof env.OPERATOR_MAIL_TO === "string" && env.OPERATOR_MAIL_TO.trim() !== "" ? parseEmail(env.OPERATOR_MAIL_TO) : null;
}

/**
 * The monitor and the two sweeps as the scheduled handler runs them (src/scheduled.ts): on ONE call
 * meter, the monitor first, then the billing sweep and the storage sweep with what is left. The files
 * are always on R2. The deps carry the Worker's mailer when its mail settings are on (depsFromEnv):
 * the monitor then mails OPERATOR_MAIL_TO through it, and the sweeps' mails and the monitor's own are
 * recorded for its outgoing-mail check; with mail off it records every result and mails nothing. It
 * learns its interval from its own runs, since the cron trigger is the install's own. Settings that
 * cannot be used: null, and each of the three says so in its line; a billing address that cannot
 * be used leaves the billing sweep out.
 */
export function scheduledPartsFor(env: WorkerEnv & { BILLING_REMOVAL?: unknown }): ScheduledParts | null {
  const hosts = hostsFromWorkerEnv(env);
  const allowance = allowanceFromWorkerEnv(env);
  const billing = billingFromWorkerEnv(env);
  if (!hosts.ok || !allowance.ok || !billing.ok) return null;
  const deps = depsFromEnv(env, hosts.hosts, allowance.bytes, undefined, billing.billing);
  return scheduledParts(deps, { removalSetting: env.BILLING_REMOVAL, operatorTo: operatorMailFromWorkerEnv(env), billingSweep: billingAddressProblem(deps.config) === null });
}

/**
 * Every job at once, in order: the monitor, the billing sweep, the storage sweep and the clean-up of
 * unused upload addresses (src/direct-record.ts; nothing without the signing settings) on one meter
 * (scheduledPartsFor), then the audit trim with what they left (`used` follows the meter). With
 * settings that cannot be used, each of the four says so in one line and does nothing. This was the
 * scheduled handler before the tick (Plan 7c), which now runs one job per invocation through the same
 * parts (workerRunners); run with runScheduledSteps, it is the whole of the jobs in one call, as the
 * tests of each job on the Worker use it. No schedule is read and no run is recorded.
 */
export function scheduledStepsFor(env: WorkerEnv & { BILLING_REMOVAL?: unknown }): ScheduledStep[] {
  const parts = scheduledPartsFor(env);
  const step = (name: string, refused: string, run: (p: ScheduledParts) => Promise<unknown>): ScheduledStep => ({
    name,
    run: async (_env, used) => {
      if (parts === null) {
        console.error(refused);
        return;
      }
      const before = parts.calls();
      try {
        await run(parts);
      } finally {
        used.calls += parts.calls() - before;
      }
    },
  });
  return [
    step("the monitor", "monitor: a setting cannot be used; nothing was checked", (p) => p.monitor()),
    step("the billing sweep", "billing sweep: a setting cannot be used; nothing was swept", (p) => p.billing()),
    step("the storage sweep", "storage sweep: a setting cannot be used; nothing was swept", (p) => p.storage()),
    step("the upload clean-up", "upload clean-up: a setting cannot be used; nothing was cleaned up", (p) => p.direct()),
    { name: "the audit trim", run: (e, used) => scheduledAuditTrim(e, used) },
  ];
}

/** The monitor and the two sweeps alone, on one meter (tests, and a caller without the trim): null when a setting cannot be used. */
export async function scheduledAll(env: WorkerEnv & { BILLING_REMOVAL?: unknown }): Promise<{ calls: number } | null> {
  const parts = scheduledPartsFor(env);
  if (parts === null) {
    console.error("monitor: a setting cannot be used; nothing was checked");
    return null;
  }
  for (const run of [parts.monitor, parts.billing, parts.storage, parts.direct]) {
    try {
      await run();
    } catch {
      console.error("scheduled: a step stopped on an unexpected error");
    }
  }
  return { calls: parts.calls() };
}

/**
 * How many jobs one tick starts on the Worker: ONE. Each job's own budget is already sized to one
 * invocation (SUBREQUEST_BUDGET, 40 of the Free plan's 50 subrequests), and Cloudflare's limits for a
 * scheduled invocation (its CPU time, its subrequests) are not confirmed from Cloudflare's own pages
 * (Plan 7b), so a second job in the same invocation could not have a budget of its own. With 96 ticks a
 * day and five jobs, one per tick is enough: the longest overdue goes first and the Monitor first on a
 * tie (src/jobs.ts, candidatesOf), so a job that lost a tick goes first at the next, 15 minutes later,
 * and none is late for it unless three jobs want the same tick.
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
    "audit-trim": async (ctx) => auditTrimCounts(await workerAuditTrim(ctx.deps, env, ctx.calls?.() ?? 0, ctx.trial, ctx.log)),
    "direct-sweep": async (ctx) => {
      if (!usable) refusedRun("upload clean-up: a setting cannot be used; nothing was cleaned up");
      return directCounts(await parts(ctx).direct({ dryRun: ctx.trial }));
    },
  };
}

/**
 * One tick on the Worker: the schedule read from the database and what is due run, at most
 * WORKER_JOBS_PER_TICK jobs, within one SUBREQUEST_BUDGET. The deps are the site's own when its
 * settings can be used, and the database's alone otherwise (workerRunners says what then runs).
 */
export async function scheduledTick(env: WorkerEnv & { BILLING_REMOVAL?: unknown }): Promise<TickResult> {
  const hosts = hostsFromWorkerEnv(env);
  const allowance = allowanceFromWorkerEnv(env);
  const billing = billingFromWorkerEnv(env);
  const deps = hosts.ok && allowance.ok && billing.ok ? depsFromEnv(env, hosts.hosts, allowance.bytes, undefined, billing.billing) : depsFromEnv(env, null);
  return runTick(deps, workerRunners(env, hosts.ok && allowance.ok && billing.ok), { maxJobs: WORKER_JOBS_PER_TICK, budget: SUBREQUEST_BUDGET });
}

/** The answer to every request while a setting cannot be used. */
function misconfigured(): Response {
  return new Response('{"error":"misconfigured"}', { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export default {
  // The tick (Plan 7c), from the one Cron Trigger in wrangler.jsonc, every 15 minutes: the schedule
  // in the database says what is due, and one job runs (scheduledTick). A run that failed, or a
  // database without the schedule, fails the invocation at the end with one fixed line, so the
  // dashboard shows it. And the operator's mail check, for the one cron name no schedule has
  // (MAIL_CHECK_CRON).
  async scheduled(controller: ScheduledController, env: WorkerEnv & { BILLING_REMOVAL?: unknown }, _ctx: ExecutionContext): Promise<void> {
    // The operator's mail check, run by hand: it sends nothing, sweeps nothing and trims nothing.
    if ((controller as { cron?: unknown } | undefined)?.cron === MAIL_CHECK_CRON) {
      await scheduledMailCheck(env);
      return;
    }
    const r = await scheduledTick(env);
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
    // Nor does a home page that cannot be used: the logo is no link, and its one fixed
    // line, which holds no value, is written once for the life of the isolate.
    if (!homeSaid) {
      const home = homeUrlSetting(env.HOME_URL);
      if (home.problem !== null) {
        homeSaid = true;
        console.error(home.problem);
      }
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
    // Without billing, as before: nothing more is asked.
    if (!deps.config.billing) return withBudget(deps, request.method, async (metered) => createApp(metered).fetch(request, env, ctx));
    // With billing, Stripe is asked once per isolate, on its first request, for the configured
    // price: a definite "no such price" closes every path; anything else leaves the site serving.
    return checkedPrice(deps).then((price) => {
      const problem = priceProblem(price);
      if (problem !== null) {
        console.error(problem);
        return misconfigured();
      }
      // 0.1.76: a price Stripe answers otherwise than the pages state is sold no more, with its
      // line once per isolate; every other path serves.
      const billing = deps.config.billing!;
      for (const line of takePriceWarnings(billing)) console.error(line);
      deps.config = { ...deps.config, billing: billingAfterCheck(billing) };
      return withBudget(deps, request.method, async (metered) => createApp(metered).fetch(request, env, ctx));
    });
  },
} satisfies ExportedHandler<WorkerEnv>;
