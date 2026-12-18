// The Node target's settings, read from the environment, and the guard it puts in front
// of the app. Pure: no file, no network and no listener, so all of it can be tested
// without starting the app. (The mailer it makes for a usable mail block starts its
// worker thread, and opens its first connection, only when a mail is sent.)
import { parseEmail } from "../accounts.ts";
import { billingFromSettings } from "../billing-rules.ts";
import { billingAddressProblem } from "../billing.ts";
import { canonicalAddress } from "../client.ts";
import { creditLineSetting } from "../credit.ts";
import { directUploadsSetting } from "../direct.ts";
import { embeddingSetting } from "../embed.ts";
import { ideasBoardSetting, ideasUrlConfig } from "../ideas-settings.ts";
import { signupNextUrlSetting, signupSetting } from "../signup.ts";
import { hasNetwork } from "../rate.ts";
import { misdirected } from "../host-gate.ts";
import { hostSettingsFrom, normaliseHost, resolveHosts, type Hosts } from "../hosts.ts";
import { SOURCE_URL_DEFAULT, downloadUrlSetting, helpUrlSetting, homeUrlSetting, sourceUrlSetting } from "../https-address.ts";
import { DEFAULT_LIFETIMES, lifetimesSetting, sameLifetimes } from "../lifetimes.ts";
import { NO_MAIL, type Mailer } from "../mail.ts";
import { smtpSettingsFrom } from "../mail-settings.ts";
import type { Config } from "../ports.ts";
import { setupCodeFromEnv } from "../setup.ts";
import { allowanceFromSetting } from "../usage.ts";
import { fileStoreFromSettings, type FileStoreSettings } from "./file-stores.ts";
import { workerMailer } from "./mail-thread.ts";
import type { SmtpSettings } from "./smtp.ts";

/**
 * Every setting the Node target reads from the environment, here and in entry.ts. A test
 * holds this list equal to what the two files read, so a new setting cannot be left out:
 * the admin command's startup clears each of them before it reads the settings file.
 */
export const NODE_SETTINGS: readonly string[] = [
  "APP_HOST", "CLIENT_ADDRESS_HEADER", "DATA_DIR", "MAIL_FROM", "MAIL_MODE", "PORT", "PUBLIC_IMAGE_BASE", "SETUP_CODE",
  "SITE_HOST", "SMTP_HOST", "SMTP_PASSWORD", "SMTP_PORT", "SMTP_USER", "STORAGE_ALLOWANCE_BYTES", "TOURS_HOST",
  "INVITE_CONTACT", "SUPPORT_CONTACT", "IMG_HOST", "DOWNLOAD_URL", "HELP_URL", "SESSION_MAX_DAYS", "CONNECTION_IDLE_DAYS", "CONNECTION_MAX_DAYS",
  "HOME_URL", "STRIPE_API_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ID", "STRIPE_PUBLISHABLE_KEY", "MAIL_FOOTER",
  "STRIPE_PRICE_ID_YEARLY",
  "STRIPE_PRICE_ID_PERSONAL",
  "STRIPE_PLANS",
  "SOURCE_URL",
  "CREDIT_LINE",
  "DIRECT_UPLOADS",
  "EMBEDDING",
  "SIGNUP", "SIGNUP_DAILY_LIMIT", "SIGNUP_NEXT_URL",
  "IDEAS_BOARD", "IDEAS_URL",
  "FILE_STORE", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_PRIVATE_BUCKET", "R2_PUBLIC_BUCKET",
  "OPERATOR_MAIL_TO",
];

/**
 * The app's configuration from the environment: PUBLIC_IMAGE_BASE, SETUP_CODE and the
 * optional addresses, TOURS_HOST and APP_HOST, and beside those two the optional third,
 * IMG_HOST, for shared images and clips. With no address set, `hosts` is null and the app
 * serves one address as before. Addresses that cannot be used (one of the pair without
 * the other, IMG_HOST without the pair, a value that is not a host name, the same name
 * twice) throw an Error whose message is the one fixed line to show; it names the
 * settings and never repeats a value. Every `<ROLE>_HOST` of HOST_ROLES is read here.
 *
 * STORAGE_ALLOWANCE_BYTES is the site's default storage allowance per workspace. Unset or
 * empty, the config has no such key and nothing is limited, as before the setting
 * existed. A value that is not digits only throws its own fixed line the same way: a
 * mistyped limit stops the start rather than quietly lifting the limit.
 *
 * SITE_HOST is the host name sign-in links use on a one-address site. It is read only
 * when the two addresses are not set (with them, links use the app address and SITE_HOST
 * is ignored), and it never stops the start: unset, empty or not a host name, the config
 * has no such key and the site has no address for links. mailFromEnv says so when mail
 * is switched on.
 *
 * DOWNLOAD_URL is the address of the public page the desktop app is downloaded from, for
 * the dashboard's link (downloadUrlSetting, src/https-address.ts). Unset, empty or not
 * usable, the config has no such key; it never stops the start, and the entry writes the
 * one line for a value that cannot be used.
 *
 * HELP_URL is the address of the site's help page, for the Help item of the dashboard's account
 * menu (helpUrlSetting, src/https-address.ts), read as DOWNLOAD_URL is: unset, empty or not usable,
 * the config has no such key; it never stops the start, and the entry writes the one line for it.
 *
 * HOME_URL is the site's home page, where the mark and the name at the top of the
 * dashboard, sign-in and invite pages lead (homeUrlSetting, src/https-address.ts). Unset or
 * empty, the config has no such key and they are no link. A value that cannot be used is
 * left out the same way; it never stops the start (the link is cosmetic), and the entry
 * writes the one line for it, as for DOWNLOAD_URL.
 *
 * SOURCE_URL is the address of this copy's source code, where "Source code" at the foot of the
 * sign-in pages, the dashboard and the API documentation leads (sourceUrlSetting,
 * src/https-address.ts). Unset, empty or the default, the config has no such key and the line
 * links to the default. A value that is not a strict https address throws its own fixed line:
 * the link is how the copy's users are offered its source, so a mistyped one stops the start
 * rather than pointing somewhere else. With `forCommands` (the admin command, src/node/admin.ts,
 * which shows no page) such a value is the default instead, so it never closes the recovery
 * commands.
 *
 * CREDIT_LINE=off turns the "Made with Mythicshot" line off on every tour, image and clip page
 * (creditLineSetting, src/credit.ts); unset, empty or anything else is on, and the config then
 * has no such key. It never stops the start.
 *
 * EMBEDDING=on lets tours be shown inside other websites, with the Embed box in the dashboard
 * (embeddingSetting, src/embed.ts); only that exact value is on. Unset, empty, off or anything else
 * is off, and the config then has no such key. It never stops the start: the entry writes the one
 * line for a value that is neither on nor off.
 * SIGNUP=open lets anyone make an account from the sign-in page, at most SIGNUP_DAILY_LIMIT (200
 * unless set) new accounts a day (signupSetting, src/signup.ts); only that exact value is open.
 * Unset, empty, invite or anything else is invite-only, and the config then has no such key. It
 * never stops the start: the entry writes the one line for a value that cannot be used.
 * IDEAS_BOARD=on (exactly) makes this install run the ideas board (ideasBoardSetting, src/ideas-settings.ts);
 * unset, empty, off or anything else is off, and the config then has no such key. IDEAS_URL is where the
 * dashboard's link to the board leads (ideasUrlConfig): unset or empty, the config has no such key and the link is
 * the product's own board; off is no link, and so is a value that is not a usable https address. Neither ever stops the start: the entry writes the one
 * line for a value that cannot be used.
 * DIRECT_UPLOADS=on (exactly) lets a site whose files are on R2 hand out upload addresses for the
 * parts of images and clips (directUploadsSetting, src/direct.ts). Unset, empty or off is off, and
 * the config has no such key; any other value is off too, and the entry writes the one line for
 * it. It never stops the start.
 *
 * SESSION_MAX_DAYS, CONNECTION_IDLE_DAYS and CONNECTION_MAX_DAYS are the sign-in lifetimes
 * (lifetimesSetting, src/lifetimes.ts): unset or empty is the default (the config then has no
 * such key, as before the settings existed),
 * 0 or off switches one off, and a value that cannot be used is the default; it never stops
 * the start, and the entry writes the one line for each such value.
 */
/** The config's open sign-up key, or nothing on an invite-only site. */
function signupNextConfig(raw: unknown): { signupNextUrl?: string } {
  const read = signupNextUrlSetting(raw);
  return read.url === null ? {} : { signupNextUrl: read.url };
}

function signupConfig(raw: unknown, rawLimit: unknown): { signup?: { dailyLimit: number } } {
  const read = signupSetting(raw, rawLimit);
  return read.signup === null ? {} : { signup: read.signup };
}

export function configFromEnv(env: NodeJS.ProcessEnv, opts: { forCommands?: boolean } = {}): Config {
  // The settings by name, so the list in NODE_SETTINGS is checked against them:
  // env.TOURS_HOST, env.APP_HOST, env.IMG_HOST.
  const hosts = resolveHosts(hostSettingsFrom<string>(env));
  if (!hosts.ok) throw new Error(hosts.problem);
  const allowance = allowanceFromSetting(env.STORAGE_ALLOWANCE_BYTES);
  if (!allowance.ok) throw new Error(allowance.problem);
  // Billing: all three settings, or none of it. A setting of the wrong shape stops the start
  // with a line that names it and never its value. Read by name: env.STRIPE_API_KEY,
  // env.STRIPE_WEBHOOK_SECRET, env.STRIPE_PUBLISHABLE_KEY, and the optional price overrides beside
  // them, env.STRIPE_PRICE_ID, env.STRIPE_PRICE_ID_YEARLY and env.STRIPE_PRICE_ID_PERSONAL, and the
  // optional list of the plans sold, env.STRIPE_PLANS.
  const billing = billingFromSettings({
    STRIPE_API_KEY: env.STRIPE_API_KEY,
    STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET,
    STRIPE_PRICE_ID: env.STRIPE_PRICE_ID,
    STRIPE_PUBLISHABLE_KEY: env.STRIPE_PUBLISHABLE_KEY,
    STRIPE_PRICE_ID_YEARLY: env.STRIPE_PRICE_ID_YEARLY,
    STRIPE_PRICE_ID_PERSONAL: env.STRIPE_PRICE_ID_PERSONAL,
    STRIPE_PLANS: env.STRIPE_PLANS,
  });
  if (!billing.ok) throw new Error(billing.problem);
  // The address of this copy's source code: a value that cannot be used stops the start, with a
  // line that never holds it. The admin command shows no page, so for it (`forCommands`) such a
  // value is the default and never closes the recovery commands.
  const read = sourceUrlSetting(env.SOURCE_URL);
  if (!read.ok && opts.forCommands !== true) throw new Error(read.problem);
  const source = read.ok ? read : { ok: true as const, url: SOURCE_URL_DEFAULT };
  // Where the files are: checked here so a bad or half-filled set stops the start like any
  // other setting; the stores are made from fileStoreFromEnv, and nothing of it is in the config.
  // The admin command (`forCommands`) does not stop on it here: every command that touches a
  // file reads the file settings itself, so a bad set never closes the recovery commands.
  if (opts.forCommands !== true) fileStoreFromEnv(env);
  const siteHost = hosts.hosts === null && typeof env.SITE_HOST === "string" ? normaliseHost(env.SITE_HOST) : null;
  // Who to ask for an invite: passed on as written, checked by the sign-in page, never a reason to stop.
  const inviteContact = typeof env.INVITE_CONTACT === "string" ? env.INVITE_CONTACT.trim() : "";
  // Who to write to (the deletion notice): passed on as written, checked by the mail, never a reason to stop.
  const supportContact = typeof env.SUPPORT_CONTACT === "string" ? env.SUPPORT_CONTACT.trim() : "";
  // The operator's line at the foot of a designed mail: passed on as written, checked by the mail, never a reason to stop.
  const mailFooter = typeof env.MAIL_FOOTER === "string" ? env.MAIL_FOOTER.trim() : "";
  // The app's download page: kept only when usable, never a reason to stop (the entry says
  // the one line for a value that cannot be used, from downloadUrlSetting).
  const downloadUrl = downloadUrlSetting(env.DOWNLOAD_URL).url;
  // The site's help page: kept only when usable, never a reason to stop (the entry says its one line).
  const helpUrl = helpUrlSetting(env.HELP_URL).url;
  // The site's home page: kept only when usable, never a reason to stop (the entry says
  // the one line for a value that cannot be used, from homeUrlSetting).
  const homeUrl = homeUrlSetting(env.HOME_URL).url;
  // The sign-in lifetimes, read by name: env.SESSION_MAX_DAYS, env.CONNECTION_IDLE_DAYS, env.CONNECTION_MAX_DAYS.
  const { lifetimes } = lifetimesSetting({ SESSION_MAX_DAYS: env.SESSION_MAX_DAYS, CONNECTION_IDLE_DAYS: env.CONNECTION_IDLE_DAYS, CONNECTION_MAX_DAYS: env.CONNECTION_MAX_DAYS });
  const config: Config = {
    publicImageBase: env.PUBLIC_IMAGE_BASE ?? "",
    setupCode: setupCodeFromEnv(env.SETUP_CODE),
    hosts: hosts.hosts,
    ...(allowance.bytes === null ? {} : { storageAllowanceBytes: allowance.bytes }),
    ...(siteHost === null ? {} : { siteHost }),
    ...(inviteContact === "" ? {} : { inviteContact }),
    ...(supportContact === "" ? {} : { supportContact }),
    ...(mailFooter === "" ? {} : { mailFooter }),
    ...(downloadUrl === null ? {} : { downloadUrl }),
    ...(helpUrl === null ? {} : { helpUrl }),
    ...(homeUrl === null ? {} : { homeUrl }),
    ...(source.url === SOURCE_URL_DEFAULT ? {} : { sourceUrl: source.url }),
    // The credit line (src/credit.ts): off only with CREDIT_LINE=off, never a reason to stop.
    ...(creditLineSetting(env.CREDIT_LINE) ? {} : { creditLine: false as const }),
    // Embedding (src/embed.ts): on only with EMBEDDING=on, never a reason to stop.
    ...(embeddingSetting(env.EMBEDDING).on ? { embedding: true as const } : {}),
    // Uploads straight to storage (src/media-direct.ts): on only with DIRECT_UPLOADS=on exactly.
    ...(directUploadsSetting(env.DIRECT_UPLOADS).on ? { directUploads: true as const } : {}),
    // Open sign-up (src/signup.ts): only with SIGNUP=open, never a reason to stop.
    ...signupConfig(env.SIGNUP, env.SIGNUP_DAILY_LIMIT),
    // Where a new account made by sign-up lands once (src/signup.ts): only a usable address, never a reason to stop.
    ...signupNextConfig(env.SIGNUP_NEXT_URL),
    // The ideas board (src/ideas.ts): on only with IDEAS_BOARD=on exactly; the link as IDEAS_URL says (ideasUrlConfig).
    ...(ideasBoardSetting(env.IDEAS_BOARD).on ? { ideasBoard: true as const } : {}),
    ...ideasUrlConfig(env.IDEAS_URL),
    ...(sameLifetimes(lifetimes, DEFAULT_LIFETIMES) ? {} : { lifetimes }),
    ...(billing.billing === null ? {} : { billing: billing.billing }),
  };
  // With billing on, Stripe's return address is the site's own https address, never a request's Host.
  const address = billingAddressProblem(config);
  if (address !== null) throw new Error(address);
  return config;
}

/**
 * The file settings (src/node/file-stores.ts, 0.1.71), read by name: env.FILE_STORE,
 * env.R2_ACCOUNT_ID, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY, env.R2_PRIVATE_BUCKET,
 * env.R2_PUBLIC_BUCKET. Throws an Error whose message is the one fixed line to stop with; it
 * names the setting and never repeats a value. The secret goes into the R2 settings only,
 * which are never part of the app's config.
 */
export function fileStoreFromEnv(env: NodeJS.ProcessEnv): FileStoreSettings {
  const files = fileStoreFromSettings({
    FILE_STORE: env.FILE_STORE,
    R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY,
    R2_PRIVATE_BUCKET: env.R2_PRIVATE_BUCKET,
    R2_PUBLIC_BUCKET: env.R2_PUBLIC_BUCKET,
  });
  // With the files on disk, R2 settings that cannot be used yet never stop the site: it runs on
  // disk and says the line at its start, and r2-check and files-copy refuse with it.
  if (!files.ok && files.mode === "disk") return { mode: "disk", r2: null, r2Problem: files.problem };
  if (!files.ok) throw new Error(files.problem);
  return files.settings;
}

/** The one line for an OPERATOR_MAIL_TO that is not an email address. It never repeats the value. */
export const OPERATOR_MAIL_PROBLEM = "monitor: OPERATOR_MAIL_TO is not an email address, so the monitor mails nobody. It still records every result.";

/**
 * The operator's address for the monitor's mails (src/monitor.ts), from OPERATOR_MAIL_TO: the
 * address as parseEmail gives it, or null when it is unset or empty (no `problem`) or not an
 * address (`problem` is then the one fixed line). Read by the admin command `monitor` only: the
 * app never reads it, it is no part of the app's config, and no route or log line ever holds it.
 */
export function operatorMailFromEnv(env: NodeJS.ProcessEnv): { to: string | null; problem: string | null } {
  const raw = typeof env.OPERATOR_MAIL_TO === "string" ? env.OPERATOR_MAIL_TO.trim() : "";
  if (raw === "") return { to: null, problem: null };
  const to = parseEmail(raw);
  return to === null ? { to: null, problem: OPERATOR_MAIL_PROBLEM } : { to, problem: null };
}

/**
 * The mailer from the mail settings, and what to say at the start. Never throws and
 * writes nothing itself: a mail block that cannot be used leaves mail off and the site
 * running, and `problem` is then the one fixed line for the entry to write. It names the
 * first setting that is missing or not usable and never holds a value, so no address,
 * host name or password can reach a log through it.
 *
 * The settings are read and checked as on the Worker (smtpSettingsFrom, src/mail-settings.ts).
 * MAIL_MODE is `off` (also when unset or empty; nothing else is then read and nothing is
 * said) or `smtp`. For `smtp` every one of these must be usable, or mail stays off:
 * MAIL_FROM, one plain address; SMTP_HOST, a host name or IPv4 address without a port;
 * SMTP_PORT, 1 to 65535, 465 when unset or empty (the connection is TLS from the first
 * byte on whatever port is given; there is no STARTTLS); SMTP_USER and SMTP_PASSWORD,
 * the mailbox's sign-in; and an address for sign-in links from `config` (the app address,
 * else SITE_HOST), without which a mail would have no link to carry.
 *
 * The password is read here and handed to the SMTP client only. It is taken exactly as
 * written; the other values are trimmed. The mailer is the SMTP client in a worker thread
 * (workerMailer), so that no part of a send runs on the thread that answers requests.
 * Making it contacts nothing and starts no thread: the first send makes the worker, and
 * the worker makes the first connection. `make` replaces how the mailer is made (tests,
 * and the admin command, which uses the client directly in its own short-lived process).
 *
 * `setting` is the name of the setting that line names (such as SMTP_PORT), for a caller
 * that says it in words of its own; it is null when mail is on, is off by choice, or is
 * off because no address for links is set at all.
 */
export function mailFromEnv(
  env: NodeJS.ProcessEnv,
  config: Config,
  make: (settings: SmtpSettings) => Mailer = (settings) => workerMailer(settings),
): { mailer: Mailer; mode: "off" | "smtp"; problem: string | null; setting: string | null } {
  // Read by name: env.MAIL_MODE, env.MAIL_FROM, env.SMTP_HOST, env.SMTP_PORT, env.SMTP_USER,
  // env.SMTP_PASSWORD, and env.SITE_HOST for the line about an address for links.
  const read = smtpSettingsFrom(
    { MAIL_MODE: env.MAIL_MODE, MAIL_FROM: env.MAIL_FROM, SMTP_HOST: env.SMTP_HOST, SMTP_PORT: env.SMTP_PORT, SMTP_USER: env.SMTP_USER, SMTP_PASSWORD: env.SMTP_PASSWORD, SITE_HOST: env.SITE_HOST },
    config,
  );
  if (!read.ok) return { mailer: NO_MAIL, mode: "off", problem: read.problem, setting: read.setting };
  return { mailer: make(read.settings), mode: "smtp", problem: null, setting: null };
}

/** The line for a CLIENT_ADDRESS_HEADER that cannot be used. It never repeats the value. */
const BAD_CLIENT_HEADER = "client address: unknown, because CLIENT_ADDRESS_HEADER is not a usable header name. The site runs; no request is counted by its network address.";

const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Header names that cannot carry the client address, because of how Node hands them over.
 * For the first group Node keeps only the first occurrence and drops the rest, so the
 * "last value" would be the first one: the one a visitor sends, not the one the proxy
 * added. (The list is Node's own, from the documentation of `message.headers`.) Cookie
 * values are joined with `; `, and Set-Cookie is always a list.
 */
const UNUSABLE_HEADERS = new Set([
  "age", "authorization", "content-length", "content-type", "etag", "expires", "from", "host", "if-modified-since",
  "if-unmodified-since", "last-modified", "location", "max-forwards", "proxy-authorization", "referer", "retry-after",
  "server", "user-agent",
  "cookie", "set-cookie",
]);

/** What clientAddressFrom reads of an incoming request: its headers as Node gives them, and its socket. */
export type Incoming = { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } };

/**
 * The client address of one incoming request, for rate limits only, or null when it is
 * not known. Without `headerName` it is the address of the socket, which is right when
 * clients connect to the app directly. Behind a proxy the socket's address is the
 * proxy's, so the install names the header its proxy writes: the address is then the
 * last value of that header (a proxy appends to what the client sent, so the last value
 * is the one the nearest proxy wrote, and anything before it is the client's own claim),
 * and never the socket's. With two proxies in a chain that both append, the last value is
 * the one the proxy next to the app wrote, which is the address of the outer proxy. A
 * header that is missing, or whose last value is not one bare IP address (no port, no
 * brackets, no `for=`), gives null: unknown, not a guess.
 *
 * The address comes back in the one form canonicalAddress gives: lower case, no zone, an
 * IPv4 address written as IPv6 as the IPv4 address.
 */
export function clientAddressFrom(headerName: string | undefined, incoming: Incoming): string | null {
  if (headerName === undefined) return canonicalAddress(incoming.socket.remoteAddress);
  const value = incoming.headers[headerName.toLowerCase()];
  const last = Array.isArray(value) ? value[value.length - 1] : value;
  if (typeof last !== "string") return null;
  return canonicalAddress(last.slice(last.lastIndexOf(",") + 1));
}

/**
 * How the Node entry reads the client address, from the CLIENT_ADDRESS_HEADER setting.
 * Unset or empty: the socket's address. A header name: that header's last value. Anything
 * else (not a header name, or one of UNUSABLE_HEADERS, of which Node does not hand over
 * the last value) never stops the start: every address is then unknown (reading the
 * socket instead could give every visitor the proxy's address, and so one shared limit),
 * and `problem` is the one fixed line for the entry to write.
 */
export function clientAddressReader(raw: string | undefined): { read: (incoming: Incoming) => string | null; problem: string | null } {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (name === "") return { read: (incoming) => clientAddressFrom(undefined, incoming), problem: null };
  if (!HEADER_NAME.test(name) || UNUSABLE_HEADERS.has(name.toLowerCase())) return { read: () => null, problem: BAD_CLIENT_HEADER };
  return { read: (incoming) => clientAddressFrom(name, incoming), problem: null };
}

/**
 * The one line the Node entry writes when CLIENT_ADDRESS_HEADER is not set and a request
 * comes from a private, local or missing socket address: the sign of a proxy in front of the
 * app, which makes every visitor look like one. Fixed text: it never holds an address.
 */
export const PROXY_HINT =
  "client address: requests come from a private or local address, which is how a proxy in front of the app looks; set CLIENT_ADDRESS_HEADER to the header your proxy writes the visitor's address in, or the limits per network (signing in, connecting the app) cannot tell visitors apart";

/**
 * A check for the Node entry to run on every request. With CLIENT_ADDRESS_HEADER unset or
 * empty, the first request whose socket address is not a public one (loopback, private,
 * link-local, or none at all, as over a local socket) makes it write PROXY_HINT through
 * `log`, once for the life of the process; with the setting given, it never writes. It
 * changes nothing else: the address the reader gives is the same with it as without it.
 */
export function proxyHint(raw: string | undefined, log: (line: string) => void): (incoming: Incoming) => void {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (name !== "") return () => {};
  let said = false;
  return (incoming) => {
    if (said || hasNetwork(canonicalAddress(incoming.socket.remoteAddress))) return;
    said = true;
    log(PROXY_HINT);
  };
}

/**
 * Whether a request target (the text after the method on the request line) is a path.
 * HTTP also allows a full address there, and the server library then takes the request's
 * host from it instead of from the Host header. In two-address mode the Node target
 * answers only path targets, so the Host header is the one place a host is read from.
 */
export function isPathTarget(target: string | undefined): boolean {
  return typeof target === "string" && target.startsWith("/");
}

/**
 * The guard the Node target puts in front of the app. With two addresses, a request whose
 * request line is not a path is answered as a host this install does not serve (an empty
 * 421) and never reaches `serveOne`. With one address (`hosts` null or absent) every
 * request is served, as before. `env` is what the server library hands over with each
 * request; only the request line of the incoming message is read from it.
 */
export function guardTarget(
  hosts: Hosts | null | undefined,
  serveOne: (req: Request) => Response | Promise<Response>,
): (req: Request, env: { incoming: { url?: string } }) => Response | Promise<Response> {
  if ((hosts ?? null) === null) return (req) => serveOne(req);
  return (req, env) => (isPathTarget(env.incoming.url) ? serveOne(req) : misdirected());
}
