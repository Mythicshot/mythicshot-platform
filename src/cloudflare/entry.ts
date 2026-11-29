import { createApp } from "../app.ts";
import { billingFromSettings, type BillingSettings } from "../billing-rules.ts";
import { billingAddressProblem } from "../billing.ts";
import { billingAfterCheck, checkPrice, priceCheckOf, priceProblem, takePriceWarnings, type PriceCheck } from "../billing.ts";
import { stripeOverFetch } from "../stripe.ts";
import { mediaLimitsProblem } from "../limits.ts";
import { SUBREQUEST_BUDGET, withBudget } from "../budget.ts";
import { sweepWithinBudget, type SweepSummary } from "../billing-sweep.ts";
import { storageSweepWithinBudget, type StorageSweepSummary } from "../storage-alert.ts";
import { auditTrimWithinBudget, type AuditTrimSummary } from "../audit-trim.ts";
import { setClientAddress } from "../client.ts";
import { SOURCE_URL_DEFAULT, downloadUrlSetting, homeUrlSetting, sourceUrlSetting } from "../https-address.ts";
import { DEFAULT_LIFETIMES, LIFETIME_SETTINGS, lifetimesSetting, sameLifetimes, type LifetimeSetting } from "../lifetimes.ts";
import { HOST_ROLES, hostSettingsFrom, normaliseHost, resolveHosts, settingOf, type Hosts, type HostsResult } from "../hosts.ts";
import { DEFER_FAILED, type Deps } from "../ports.ts";
import { setupCodeFromEnv } from "../setup.ts";
import { allowanceFromSetting } from "../usage.ts";
import { D1Db } from "./db.ts";
import { R2FileStore } from "./files.ts";

/**
 * SETUP_CODE is a Worker secret, so `wrangler types` does not list it. Nor does it list
 * STORAGE_ALLOWANCE_BYTES, a var only an install that wants a limit adds to its own file,
 * or SITE_HOST, a var only a one-address install that wants sign-in links adds, or
 * IMG_HOST, the optional third address an install with two addresses may add, or
 * DOWNLOAD_URL, the address of the desktop app's download page an install may add, or
 * HOME_URL, the site's home page the brand links to, which an install may add, or
 * SOURCE_URL, the address of the copy's source code the pages' source line links to, or
 * the three sign-in lifetimes, SESSION_MAX_DAYS, CONNECTION_IDLE_DAYS and
 * CONNECTION_MAX_DAYS (src/lifetimes.ts), which an install may add to change a default, nor
 * the four billing settings (src/billing-rules.ts): STRIPE_API_KEY and STRIPE_WEBHOOK_SECRET
 * as secrets, STRIPE_PRICE_ID and STRIPE_PUBLISHABLE_KEY as vars, only on an install that bills,
 * and the optional fifth, STRIPE_PRICE_ID_YEARLY, a var, only on one that also sells the yearly price,
 * nor the audit trim's three (src/audit-trim.ts), AUDIT_KEEP_DAYS, AUDIT_TRIM and
 * AUDIT_TRIM_ALLOW_DUE, read by the scheduled handler only.
 */
type WorkerEnv = Env & { SETUP_CODE?: string; STORAGE_ALLOWANCE_BYTES?: unknown; SITE_HOST?: unknown; INVITE_CONTACT?: unknown; IMG_HOST?: unknown; DOWNLOAD_URL?: unknown; HOME_URL?: unknown; SOURCE_URL?: unknown; STRIPE_API_KEY?: unknown; STRIPE_WEBHOOK_SECRET?: unknown; STRIPE_PRICE_ID?: unknown; STRIPE_PUBLISHABLE_KEY?: unknown; STRIPE_PRICE_ID_YEARLY?: unknown; AUDIT_KEEP_DAYS?: unknown; AUDIT_TRIM?: unknown; AUDIT_TRIM_ALLOW_DUE?: unknown } & Partial<Record<LifetimeSetting, unknown>>;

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
 * links only, so a value that cannot be used closes no path, and this target sends no
 * mail in this phase, so there is nothing to say about it either.
 */
export function siteHostFromWorkerEnv(env: { SITE_HOST?: unknown }, hosts: Hosts | null): string | null {
  if (hosts !== null || typeof env.SITE_HOST !== "string") return null;
  return normaliseHost(env.SITE_HOST);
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
 * The deps carry no mailer: this target sends no mail in this phase, whatever mail
 * settings its vars hold, so mail is off. `ctx` is the request's context: with it,
 * deferred work is handed to the runtime (`waitUntil`), which keeps the Worker alive
 * until the work ends; a failure of that work is one fixed line.
 */
export function depsFromEnv(
  env: WorkerEnv,
  hosts: Hosts | null,
  storageAllowanceBytes: number | null = null,
  ctx?: { waitUntil(work: Promise<unknown>): void },
  billing: BillingSettings | null = null,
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
  return {
    db: new D1Db(env.DB),
    drafts: new R2FileStore(env.DRAFTS),
    pub: new R2FileStore(env.PUB),
    config: {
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
      ...(sameLifetimes(lifetimes, DEFAULT_LIFETIMES) ? {} : { lifetimes }),
      ...(billing === null ? {} : { billing }),
    },
    now: () => Date.now(),
    ...(billing === null ? {} : { stripe: stripeOverFetch(billing.apiKey) }),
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

/**
 * The address of this copy's source code from the Worker's var SOURCE_URL (sourceUrlSetting):
 * unset or empty is the default, a strict https address is kept, and anything else, a var that
 * is not text included, gives the one fixed line. The fetch handler then closes every path, as
 * it does for the other settings Node refuses at the start.
 */
export function sourceUrlFromWorkerEnv(env: { SOURCE_URL?: unknown }): ReturnType<typeof sourceUrlSetting> {
  return sourceUrlSetting(env.SOURCE_URL);
}

/** The billing settings from the Worker's secrets and vars (billingFromSettings): all four, or billing is off; and the optional yearly price beside them. */
export function billingFromWorkerEnv(env: { STRIPE_API_KEY?: unknown; STRIPE_WEBHOOK_SECRET?: unknown; STRIPE_PRICE_ID?: unknown; STRIPE_PUBLISHABLE_KEY?: unknown; STRIPE_PRICE_ID_YEARLY?: unknown }): ReturnType<typeof billingFromSettings> {
  return billingFromSettings({ STRIPE_API_KEY: env.STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID: env.STRIPE_PRICE_ID, STRIPE_PUBLISHABLE_KEY: env.STRIPE_PUBLISHABLE_KEY, STRIPE_PRICE_ID_YEARLY: env.STRIPE_PRICE_ID_YEARLY });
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

/** The three sign-in lifetime vars of the env, by name. */
function lifetimeVars(env: Partial<Record<LifetimeSetting, unknown>>): Partial<Record<LifetimeSetting, unknown>> {
  return Object.fromEntries(LIFETIME_SETTINGS.map((name) => [name, env[name]]));
}

/**
 * The billing sweep on Workers (src/billing-sweep.ts, 0.1.62): what the scheduled handler below
 * runs, one sweep within the call budget of one invocation. BILLING_REMOVAL is a var only an
 * install that wants removal adds (removalSwitchedOn: `on`, else off). Settings that cannot be
 * used make it do nothing, with the same one line each the fetch handler writes; so does a site
 * without billing. Each summary line is logged; none holds a value of the settings. This target
 * sends no mail in this phase, so no warning is ever recorded here and nothing is ever removed:
 * only takes effect once the Worker can send mail. NOT wired: wrangler.jsonc has no cron trigger,
 * so the handler never runs until an install adds one (README, "The billing sweep").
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
 * of one invocation, with or without billing. This target sends no mail in this version, so the
 * deps carry no mailer and the sweep reads and sends nothing (it says mail is off). NOT wired:
 * wrangler.jsonc has no cron trigger, so it runs only once an install adds one, beside the
 * billing sweep in the same scheduled handler. Settings that cannot be used make it do nothing.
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
 * NOT wired: wrangler.jsonc has no cron trigger, so it runs only once an install adds one, beside
 * the two sweeps in the same scheduled handler, after them: `used` holds the calls they made (or
 * a failed step's whole budget), and the trim takes only what is left, reading nothing (null)
 * when that is too little for the probe and one delete. Each line it logs holds counts and times
 * only.
 */
export async function scheduledAuditTrim(env: WorkerEnv, used: { calls: number } = { calls: 0 }): Promise<AuditTrimSummary | null> {
  const deps = depsFromEnv(env, null);
  try {
    return (await auditTrimWithinBudget(deps, { keep: env.AUDIT_KEEP_DAYS, trim: env.AUDIT_TRIM, allowDue: env.AUDIT_TRIM_ALLOW_DUE }, undefined, used.calls)).summary;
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

type ScheduledStep = { name: string; run: (env: WorkerEnv, used: { calls: number }) => Promise<unknown> };

/** The scheduled handler's steps, in order: the billing sweep, the storage sweep, the audit trim. */
const SCHEDULED_STEPS: ScheduledStep[] = [
  { name: "the billing sweep", run: (env, used) => scheduledSweep(env, used) },
  { name: "the storage sweep", run: (env, used) => scheduledStorageSweep(env, used) },
  { name: "the audit trim", run: (env, used) => scheduledAuditTrim(env, used) },
];

/**
 * Runs every step, also after one failed: each failure is one fixed line naming the step, and a
 * failed step counts as having spent a whole budget in `used` (it may have made any number of
 * calls before it stopped). Only the audit trim reads `used`: it takes what is left and reads
 * nothing when that is too little. The two sweeps do not read it; each meters its own calls
 * against a whole SUBREQUEST_BUDGET of its own and only adds what it made, so a sweep after a
 * failed one still runs in full, and the invocation as a whole may make up to two budgets' worth
 * of calls (the two sweeps' own; the trim only fills what they left of one).
 * After the last step, one fixed error says how many failed, so the invocation is reported as failed.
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

/** The answer to every request while a setting cannot be used. */
function misconfigured(): Response {
  return new Response('{"error":"misconfigured"}', { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

export default {
  // The billing sweep, the storage sweep and the audit trim, for a cron trigger an install may add
  // (scheduledSweep, scheduledStorageSweep and scheduledAuditTrim above); none is configured. The
  // trim takes only the calls the two sweeps left of one budget; the sweeps each run within a
  // budget of their own and do not look at what the others used. A failure of one step never stops
  // the next, and the invocation still fails at the end (runScheduledSteps).
  async scheduled(_controller: ScheduledController, env: WorkerEnv, _ctx: ExecutionContext): Promise<void> {
    await runScheduledSteps(SCHEDULED_STEPS, env);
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
