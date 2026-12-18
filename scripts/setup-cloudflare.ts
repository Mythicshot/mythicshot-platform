// Guided setup of the platform on Cloudflare, run from a checkout of this repository.
//
//   npm run setup:cloudflare -- [setup|status|update] [--dry-run] [--yes]
//                               [--name <name>] [--domain <host> | --no-domain]
//                               [--replace-existing-domain] [--adopt-existing]
//                               [--new-setup-code] [--help]
//
// setup (the default) checks Node and Wrangler, checks Wrangler is signed in to exactly
// one account, asks for a name and an address, then creates the D1 database and the two
// R2 buckets if they do not exist, writes wrangler.deploy.jsonc (this install's Wrangler
// configuration, built from wrangler.jsonc and ignored by Git), applies the migrations
// to the remote database, deploys, stores a generated setup code as the SETUP_CODE
// secret and prints the setup wizard's address and the code once. status only reads.
// update applies new migrations, then deploys.
//
// Every run that writes wrangler.deploy.jsonc merges it from wrangler.jsonc and the install's
// own file (deployConfig): every var whatever its name, the install's entries for DB, DRAFTS and
// PUB as they are, every binding it added (its own wins a name clash), a schedule under
// "triggers", workers_dev when set, and any setting the template does not have; the template's
// own static files setting (TEMPLATE_KEYS: assets) is always the template's. Comments in
// the file are not kept. A secret's name (SECRET_NAMES, any case, any vars block) is never written.
// A binding or list entry the template has and the install's file lacks stops the run (it is
// added by hand). The install's env blocks are kept as written, each its own scope. Migrations
// name the binding DB, never a database name. Of a deploy's standard output only the result
// lines are shown (DEPLOY_RESULT_LINES); its list of bindings prints every var's value.
//
// Safety rules this script keeps:
// - It never deletes a database, bucket, Worker or secret, and never recreates one that
//   exists: it looks first and reuses what it finds, saying so.
// - In a checkout that has not installed before, a database, bucket or Worker that
//   already has the chosen name is only taken over with --adopt-existing (or the name
//   typed at the prompt); --yes is not enough. Otherwise it stops before any change.
// - Attaching a new own address replaces whatever DNS record or Worker domain that
//   hostname has: Wrangler run without a terminal overrides both without asking. So a
//   new hostname is only attached with --replace-existing-domain (or the hostname typed
//   at the prompt); --yes is not enough. Otherwise it stops before any change.
// - The setup code is generated here from node:crypto, handed to Wrangler on standard
//   input (never as an argument, so it never shows in the process list), never written
//   to a file and printed once, at the end of the run that stored it. A code that is
//   already set is kept and never shown again; only --new-setup-code replaces it.
// - --dry-run makes only reading calls and prints every changing command instead.
// - Every step can be run again: a run that stopped half-way is completed by the next.
//
// Every Wrangler call goes through Io.wrangler, so the tests replace it with a stub.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** The modes this command has. test/docs.test.ts reads these lists from this file's text. */
export const COMMANDS = ["setup", "status", "update"];
/** The options this command takes. */
export const FLAGS = ["--dry-run", "--yes", "--name", "--domain", "--no-domain", "--replace-existing-domain", "--adopt-existing", "--new-setup-code", "--help"];
/** The options that take a value, as the next word. */
const VALUE_FLAGS = ["--name", "--domain"];
/** The options only setup takes. */
const SETUP_ONLY = ["--name", "--domain", "--no-domain", "--replace-existing-domain", "--adopt-existing", "--new-setup-code"];

/** This install's Wrangler configuration, written by this script and ignored by Git. */
export const DEPLOY_CONFIG = "wrangler.deploy.jsonc";
const BASE_CONFIG = "wrangler.jsonc";
const DEFAULT_NAME = "demo-platform";
const MIN_NODE = 24;

const DOCS = {
  runbook: "docs/runbook-cloudflare.md",
  addSite: "https://developers.cloudflare.com/fundamentals/manage-domains/add-site/",
  partial: "https://developers.cloudflare.com/dns/zone-setups/partial-setup/",
};

export type WranglerResult = { code: number; stdout: string; stderr: string };
/**
 * Runs Wrangler with these arguments. `input` goes to its standard input (the only way a
 * secret is ever handed over); `echo`, when given, gets its output as it comes, with the
 * stream it came on (liveEcho shows a deploy's result lines only).
 */
export type Wrangler = (args: string[], opts?: { input?: string; echo?: (chunk: string, stream: "stdout" | "stderr") => void }) => Promise<WranglerResult>;

export type Io = {
  /** The repository checkout: wrangler.jsonc is read and wrangler.deploy.jsonc written here. */
  root: string;
  wrangler: Wrangler;
  /** True when Wrangler is installed in the checkout (npm ci has run). */
  hasWrangler: () => boolean;
  nodeVersion: string;
  /** The environment; only CLOUDFLARE_ACCOUNT_ID is read, which Wrangler also reads. */
  env: Record<string, string | undefined>;
  /** Asks one question and returns the answer; null when nobody can answer (no terminal). */
  ask: ((question: string) => Promise<string>) | null;
  out: (line: string) => void;
  err: (line: string) => void;
  /** 16 random bytes for the setup code. */
  random: () => Uint8Array;
};

export type Options = {
  command: string;
  dryRun: boolean;
  yes: boolean;
  newSetupCode: boolean;
  replaceExistingDomain: boolean;
  adoptExisting: boolean;
  help: boolean;
  name?: string;
  domain?: string;
  noDomain: boolean;
};

class Stop extends Error {}

export function parseArgs(argv: string[]): Options | { error: string } {
  const o: Options = { command: "setup", dryRun: false, yes: false, newSetupCode: false, replaceExistingDomain: false, adoptExisting: false, help: false, noDomain: false };
  const seen: string[] = [];
  let commandSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("-")) {
      const [flag, inline] = a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
      if (!FLAGS.includes(flag)) return { error: `Unknown option ${flag}. Run with --help to see the options.` };
      seen.push(flag);
      if (VALUE_FLAGS.includes(flag)) {
        const v = inline ?? argv[++i];
        if (v === undefined || v === "") return { error: `${flag} needs a value, such as ${flag === "--name" ? "--name demo-platform" : "--domain tours.example.com"}.` };
        if (flag === "--name") o.name = v;
        else o.domain = v;
      } else if (inline !== undefined) {
        return { error: `${flag} takes no value.` };
      } else if (flag === "--dry-run") o.dryRun = true;
      else if (flag === "--yes") o.yes = true;
      else if (flag === "--no-domain") o.noDomain = true;
      else if (flag === "--replace-existing-domain") o.replaceExistingDomain = true;
      else if (flag === "--adopt-existing") o.adoptExisting = true;
      else if (flag === "--new-setup-code") o.newSetupCode = true;
      else if (flag === "--help") o.help = true;
    } else {
      if (commandSeen) return { error: `Only one mode can be given; got ${o.command} and ${a}.` };
      if (!COMMANDS.includes(a)) return { error: `Unknown mode ${a}. The modes are ${COMMANDS.join(", ")}.` };
      o.command = a;
      commandSeen = true;
    }
  }
  if (o.domain !== undefined && o.noDomain) return { error: "--domain and --no-domain cannot be used together." };
  const misplaced = seen.filter((f) => SETUP_ONLY.includes(f));
  if (o.command !== "setup" && misplaced.length > 0) return { error: `${misplaced.join(", ")} belong${misplaced.length === 1 ? "s" : ""} to setup, not ${o.command}.` };
  return o;
}

/** Null when the name is usable for the Worker, the database and both buckets, else why not. */
export function checkName(name: string): string | null {
  if (!/^[a-z0-9-]+$/.test(name)) return "Use only lowercase letters, digits and hyphens, such as demo-platform.";
  if (name.length < 3 || name.length > 56) return "Use 3 to 56 characters, so the bucket names stay within R2's 63.";
  if (!/^[a-z]/.test(name) || name.endsWith("-")) return "Start with a letter and do not end with a hyphen.";
  return null;
}

/**
 * The host name in a usable form (lowercase, no trailing dot), or an error saying what is
 * wrong. Only a plain host name is accepted: no scheme, path, port, wildcard or address.
 */
export function checkDomain(input: string): { host: string } | { error: string } {
  const plain = "Enter only the host name, such as tours.example.com";
  const s = input.trim().toLowerCase().replace(/\.$/, "");
  if (s === "") return { error: `${plain}.` };
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) return { error: `${plain}, without https:// in front.` };
  if (/[/?#]/.test(s)) return { error: `${plain}, without a path after it.` };
  if (s.includes(":")) return { error: `${plain}, without a port.` };
  if (s.includes("*")) return { error: `${plain}; a wildcard cannot be the platform's address.` };
  if (/^[0-9.]+$/.test(s)) return { error: `${plain}; an IP address cannot be attached as a custom domain.` };
  const labels = s.split(".");
  if (labels.length < 2 || s.length > 253) return { error: `${plain}: a name with at least one dot.` };
  for (const l of labels) {
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) return { error: `"${input.trim()}" is not a valid host name. ${plain}.` };
  }
  if (!/^[a-z]{2,63}$/.test(labels[labels.length - 1])) return { error: `"${input.trim()}" does not end in a top-level domain. ${plain}.` };
  if (s === "workers.dev" || s.endsWith(".workers.dev")) return { error: "A workers.dev address is Cloudflare's own; choose the free address option instead of entering it." };
  return { host: s };
}

/** Removes // and /* *\/ comments outside strings, so a .jsonc file parses as JSON. */
export function stripJsonComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return out;
}

/** Removes commas that stand right before a closing } or ], outside strings: Wrangler accepts them. */
function stripTrailingCommas(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] !== "}" && text[j] !== "]") out += c;
    } else out += c;
  }
  return out;
}

type Json = Record<string, any>;

/**
 * What this script records about an install: everything is in wrangler.deploy.jsonc.
 * `pending` is there while `domain` is confirmed but not yet attached by a deploy that
 * succeeded; `previous` is the address attached before it (null: none).
 */
export type Install = {
  name: string;
  domain: string | null;
  databaseId: string | null;
  publicImageBase: string;
  pending?: { previous: string | null };
  /**
   * TOURS_HOST and APP_HOST as the install's file holds them, when either is anything but
   * empty: set by hand, since this command sets up one address. Kept exactly as found and
   * never checked or shown here; the Worker itself reports a pair it cannot use.
   */
  hostVars?: Record<string, unknown>;
  /**
   * Every other top-level var the install's file holds, whatever its name, except a secret's
   * name (SECRET_NAMES, in any case): kept exactly as found, never checked or shown here.
   * Informational: the file written is merged from the install's file itself (deployConfig).
   */
  keptVars?: Record<string, unknown>;
  /** The database_name of the entry bound as DB, when it is not the install's name. */
  databaseName?: string;
  /** The buckets DRAFTS and PUB are bound to, when either is not the default name or has a jurisdiction. */
  buckets?: { drafts?: Bucket; pub?: Bucket };
};

/** An R2 bucket by name, and its jurisdiction when it has one. */
export type Bucket = { name: string; jurisdiction?: string };

/** The two address vars this command keeps but never sets. */
const HOST_VARS = ["TOURS_HOST", "APP_HOST"] as const;

/**
 * The top-level settings of wrangler.deploy.jsonc this command sets itself: the name and the
 * address (routes). workers_dev and the vars are merged on their own (deployConfig). Every
 * other setting is merged from wrangler.jsonc and the install's file (mergeValue).
 */
const OWNED_KEYS = ["name", "routes", "workers_dev", "vars"];

/**
 * Top-level settings of wrangler.jsonc that are the app's own and name no resource of an install:
 * taken from the template as they are on every run. An install's file with a different one stops the
 * run (a person settles it), and so does a binding of the same name in one of its env blocks. `assets` (card W4a): the static files the Worker serves through its ASSETS
 * binding (the clip editor's worker, static/dash/clip-worker.<hash>.js), which Wrangler uploads
 * from the checkout's static/ folder with each deploy, so there is nothing for this command to
 * create; run_worker_first keeps every request going through the Worker, which adds its headers.
 */
export const TEMPLATE_KEYS = ["assets"];

/**
 * The names of every Worker secret the app reads. A secret is set on the Worker with
 * `wrangler secret put`. One written as a var, in any case, in any vars block of either
 * file (top-level or under env.<name>), is warned about by name and place, never by value,
 * and left out of the file this command writes. This command never puts a secret except
 * SETUP_CODE in setup, and never deletes or reads one. That a deploy keeps the Worker's
 * secrets is read from the installed Wrangler, not tried against an account.
 */
export const SECRET_NAMES = ["SETUP_CODE", "SMTP_PASSWORD", "SMTP2_PASSWORD", "STRIPE_API_KEY", "STRIPE_WEBHOOK_SECRET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;

/** The secret a var name stands for, compared without regard to case, or null. */
function secretOf(name: string): string | null {
  return SECRET_NAMES.find((s) => s === name.toUpperCase()) ?? null;
}

/** A var name that looks like a secret's: kept, but warned about (looksSecretLine). */
const LOOKS_SECRET = /SECRET|PASSWORD|TOKEN|PRIVATE_KEY|API_KEY|ACCESS_KEY/i;
/** Vars the app reads whose names match LOOKS_SECRET's words but which are not secrets. */
const NOT_SECRET = ["STRIPE_PUBLISHABLE_KEY", "R2_ACCOUNT_ID", "R2_PRIVATE_BUCKET"];

/**
 * A documented list, which controls nothing: `update` keeps every var the install's file
 * holds, these and any other. It names the vars wrangler.jsonc does not carry which the app
 * is known to read, and the pinned test in test/node-setup-cloudflare.test.ts checks every
 * setting the app reads against it and SECRET_NAMES, so a new setting has to be listed in
 * one of the two. IMG_HOST, the optional third address, is one of them: an install sets it
 * by hand beside TOURS_HOST and APP_HOST.
 */
export const KEPT_VARS = [
  "STORAGE_ALLOWANCE_BYTES", "SITE_HOST", "INVITE_CONTACT", "SUPPORT_CONTACT", "IMG_HOST", "DOWNLOAD_URL", "HELP_URL", "SESSION_MAX_DAYS", "CONNECTION_IDLE_DAYS", "CONNECTION_MAX_DAYS", "HOME_URL", "SOURCE_URL",
  // The credit line (src/credit.ts): CREDIT_LINE=off shows no "Made with Mythicshot" line.
  "CREDIT_LINE",
  // Uploads straight to storage (src/direct.ts): DIRECT_UPLOADS=on switches them on; off by default.
  "DIRECT_UPLOADS",
  // Embedding (src/embed.ts): EMBEDDING=on lets a public tour be shown inside another website; off by default.
  "EMBEDDING",
  // Open sign-up (src/signup.ts): SIGNUP=open lets anyone make an account, at most SIGNUP_DAILY_LIMIT a day; invite-only by default.
  "SIGNUP",
  "SIGNUP_DAILY_LIMIT",
  // Where a new account made by sign-up lands once, an https address (src/signup.ts); unset, the dashboard as before.
  "SIGNUP_NEXT_URL",
  // The ideas board (src/ideas.ts): IDEAS_BOARD=on runs it on this install; IDEAS_URL is where the dashboard's link to a board leads.
  "IDEAS_BOARD",
  "IDEAS_URL",
  // The mail settings (src/cloudflare/mail.ts), without the two passwords: those are secrets, never vars.
  "MAIL_MODE", "MAIL_FROM", "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP2_HOST", "SMTP2_PORT", "SMTP2_USER",
  // The operator's address for the monitor's mails (src/monitor.ts).
  "OPERATOR_MAIL_TO",
  // The account and the private bucket of uploads straight to storage (src/direct.ts), beside
  // the key pair, which is two secrets, never vars.
  "R2_ACCOUNT_ID", "R2_PRIVATE_BUCKET",
  // The billing vars (src/billing-rules.ts), beside the two Stripe keys, which are secrets.
  "STRIPE_PRICE_ID", "STRIPE_PUBLISHABLE_KEY", "STRIPE_PRICE_ID_YEARLY", "STRIPE_PRICE_ID_PERSONAL", "STRIPE_PLANS",
  // The removal switch of the billing sweep (src/removal-rules.ts).
  "BILLING_REMOVAL",
  // The audit trim (src/audit-trim.ts).
  "AUDIT_KEEP_DAYS", "AUDIT_ADMIN_KEEP_DAYS", "AUDIT_TRIM", "AUDIT_TRIM_ALLOW_DUE",
] as const;

/** The bindings wrangler.jsonc carries that this command names: their names come from the install. */
const OWN_BINDINGS: Record<string, string[]> = { d1_databases: ["DB"], r2_buckets: ["DRAFTS", "PUB"] };
/** The fields of those bindings that hold the install's own names and id: never a difference worth a line. */
const OWN_FIELDS = ["database_name", "database_id", "bucket_name"];

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** What names an entry of a list: its binding, name, tag or queue, in that order; null for none. */
function identity(x: unknown): string | null {
  if (!isObject(x)) return null;
  for (const k of ["binding", "name", "tag", "queue"]) if (typeof x[k] === "string") return `${k}:${x[k]}`;
  return null;
}

/** The binding name an entry at `path` gives the Worker: its "binding", or "name" in durable_objects.bindings. */
function bindingName(x: unknown, path: string[]): string | null {
  if (!isObject(x)) return null;
  if (typeof x.binding === "string") return x.binding;
  if (path.join(".") === "durable_objects.bindings" && typeof x.name === "string") return x.name;
  return null;
}

/**
 * The scopes of a configuration: the top level, and each env.<name>, which Wrangler treats as a
 * Worker configuration of its own. A binding name is counted once per scope.
 */
function scopes(c: Json): { prefix: string; c: Json }[] {
  const out = [{ prefix: "", c }];
  if (isObject(c.env)) for (const [name, e] of Object.entries(c.env)) if (isObject(e)) out.push({ prefix: `env.${name}.`, c: e });
  return out;
}

/** Every binding name in one scope, with each place it is (outside the vars and env blocks). */
function bindingPlaces(c: Json, prefix = ""): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (v: unknown, path: string[]) => {
    if (Array.isArray(v)) {
      for (const x of v) walk(x, path);
      return;
    }
    if (!isObject(v)) return;
    const n = bindingName(v, path);
    if (n !== null) out.set(n, [...(out.get(n) ?? []), prefix + path.join(".")]);
    for (const [k, x] of Object.entries(v)) if (k !== "vars") walk(x, [...path, k]);
  };
  for (const [k, v] of Object.entries(c)) if (k !== "vars" && k !== "env") walk(v, [k]);
  return out;
}

type MergeCtx = { notes: string[] };

/** The kind of a value, for telling a changed setting from a setting of another shape. */
const shape = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v === "object" ? "object" : "plain");

/**
 * The stop for a binding or list entry the template has and the install's file lacks. This
 * command does not create resources for one, or give it the install's names: the card that adds
 * such an entry to wrangler.jsonc also teaches the command to do that.
 */
function missingEntry(path: string[], x: unknown): InstallConfigError {
  const n = bindingName(x, path);
  const id = identity(x);
  const label = n !== null ? `the binding ${n}` : id !== null ? `the ${id.slice(0, id.indexOf(":"))} ${id.slice(id.indexOf(":") + 1)}` : "an entry";
  return new InstallConfigError(`${BASE_CONFIG} has ${label} in ${path.join(".")}, which ${DEPLOY_CONFIG} does not have. This command does not create it: add it to ${DEPLOY_CONFIG} by hand, with this install's own resource, then run the same command again.`);
}

/**
 * One setting merged from the template (t) and the install's file (f). A setting only the
 * install has is taken as it is, each list entry once. A setting only the template has is taken
 * when it holds no binding and no list entry (mergeList stops on one). Two objects are merged
 * key by key, two lists entry by entry. Two plain values: the install's inside a vars block, else
 * the template's, since a setting the template has is the template's. Two values of different
 * kinds, or a template null: the install's, with a line naming the setting.
 */
function mergeValue(path: string[], t: unknown, f: unknown, ctx: MergeCtx): unknown {
  if (t === undefined) {
    if (Array.isArray(f)) return mergeList(path, [], f, ctx);
    if (isObject(f)) return Object.fromEntries(Object.entries(f).map(([k, v]) => [k, mergeValue([...path, k], undefined, v, ctx)]));
    return f;
  }
  if (f === undefined) {
    if (Array.isArray(t)) return mergeList(path, t, [], ctx);
    if (isObject(t)) {
      // An object-shaped binding (such as "ai") the install lacks: the same stop as a list entry.
      if (bindingName(t, path) !== null) throw missingEntry(path, t);
      return Object.fromEntries(Object.entries(t).map(([k, v]) => [k, mergeValue([...path, k], v, undefined, ctx)]));
    }
    return t;
  }
  if (t === null || shape(t) !== shape(f)) {
    ctx.notes.push(`Kept your ${path.join(".")} as it is: ${BASE_CONFIG} has a different kind of value there.`);
    return f;
  }
  if (Array.isArray(t) && Array.isArray(f)) return mergeList(path, t, f, ctx);
  if (isObject(t) && isObject(f)) {
    const out: Json = {};
    for (const k of new Set([...Object.keys(t), ...Object.keys(f)])) out[k] = mergeValue([...path, k], t[k], f[k], ctx);
    return out;
  }
  return path.includes("vars") ? f : t;
}

/**
 * Two lists merged: the template's entries in its order, then the install's other entries in
 * theirs, each listed once. An entry named by binding, name, tag or queue that both have is the
 * install's: for a binding this command names (DB, DRAFTS, PUB) the template only fills fields
 * the install's entry lacks; a line names every field where the two differ. Any other entry
 * (an object) the template has and the install lacks stops the run (missingEntry); a plain
 * value, such as a cron or a compatibility flag, is added.
 */
function mergeList(path: string[], t: unknown[], f: unknown[], ctx: MergeCtx): unknown[] {
  const top = path.length === 1 ? path[0] : null;
  const where = path.join(".");
  const fById = new Map<string, unknown>();
  for (const x of f) {
    const id = identity(x);
    if (id !== null && !fById.has(id)) fById.set(id, x);
  }
  const out: unknown[] = [];
  const push = (x: unknown) => {
    if (!out.some((y) => same(x, y))) out.push(x);
  };
  const taken = new Set<string>();
  for (const x of t) {
    const own = top !== null && isObject(x) && (OWN_BINDINGS[top] ?? []).includes(String(x.binding));
    const id = identity(x);
    if (id !== null && fById.has(id)) {
      const mine = fById.get(id) as Json;
      const tpl = x as Json;
      push(own ? { ...tpl, ...mine } : mine);
      const differs = Object.keys(tpl).filter((k) => (Object.hasOwn(mine, k) || !own) && !(own && OWN_FIELDS.includes(k)) && !same(tpl[k], mine[k]));
      if (differs.length > 0) ctx.notes.push(`Your ${id.slice(id.indexOf(":") + 1)} in ${where} differs from the entry in ${BASE_CONFIG} in: ${differs.join(", ")}. Yours is kept; change it by hand to take the template's.`);
      taken.add(id);
      continue;
    }
    if (own) {
      push(x); // first setup: deployConfig gives it the install's names
      continue;
    }
    if (typeof x === "object" && x !== null) {
      if (f.some((y) => same(x, y))) continue; // the install has this very entry
      throw missingEntry(path, x);
    }
    push(x);
  }
  for (const x of f) {
    const id = identity(x);
    if (id !== null && taken.has(id)) continue;
    push(x);
  }
  return out;
}

/** Every vars block of a Wrangler configuration: the top-level one and each env.<name>.vars, with where it is. */
function varsBlocks(c: Json): { where: string; vars: Json }[] {
  const out: { where: string; vars: Json }[] = [];
  if (isObject(c.vars)) out.push({ where: "", vars: c.vars });
  if (isObject(c.env)) for (const [name, e] of Object.entries(c.env)) if (isObject(e) && isObject(e.vars)) out.push({ where: `env.${name}.vars`, vars: e.vars });
  return out;
}

/** The comment line in wrangler.deploy.jsonc that records a confirmed address not attached yet. */
const PENDING_LINE = /^\/\/ setup:cloudflare: address (\S+) confirmed, not attached yet; attached before: (\S+)$/m;

/** A wrangler.deploy.jsonc or wrangler.jsonc this script cannot use as it stands. */
export class InstallConfigError extends Error {}

/** A Wrangler configuration file as JSON: comments, trailing commas and a byte-order mark are allowed, as Wrangler allows them. */
function readJsonc(path: string): Json {
  return JSON.parse(stripTrailingCommas(stripJsonComments(readFileSync(path, "utf8").replace(/^﻿/, "")))) as Json;
}

/**
 * wrangler.jsonc, or InstallConfigError with a fixed line. The parser's own message is never
 * shown: it can quote the file, and a value written there by mistake may be a secret.
 */
function readTemplate(root: string): Json {
  let c: unknown;
  try {
    c = readJsonc(join(root, BASE_CONFIG));
  } catch {
    c = null;
  }
  if (!isObject(c)) throw new InstallConfigError(`${BASE_CONFIG} is not valid JSON with comments. Fix it by hand, or put back the repository's copy with \`git checkout -- ${BASE_CONFIG}\`.`);
  return c;
}

/** wrangler.deploy.jsonc, or null when there is none; a file that cannot be read throws InstallConfigError with a fixed line. */
function readInstallFile(root: string): Json | null {
  const path = join(root, DEPLOY_CONFIG);
  if (!existsSync(path)) return null;
  let c: unknown;
  try {
    c = readJsonc(path);
  } catch {
    c = null;
  }
  if (!isObject(c)) throw new InstallConfigError(`${DEPLOY_CONFIG} is not valid JSON with comments. Fix it by hand, or move it aside and run setup again.`);
  return c;
}

/**
 * The install recorded in wrangler.deploy.jsonc, or null when there is none. The name and
 * address are checked with the same rules as the options, since the file can be edited
 * by hand; a bad value throws InstallConfigError.
 */
export function readInstall(root: string): Install | null {
  const c = readInstallFile(root);
  if (c === null) return null;
  const name = typeof c.name === "string" ? c.name : "";
  const nameError = checkName(name);
  if (nameError !== null) throw new InstallConfigError(`${DEPLOY_CONFIG} names the install "${name}": ${nameError}`);
  const routes: Json[] = Array.isArray(c.routes) ? c.routes : [];
  const domains = routes.filter((r) => r && r.custom_domain === true);
  if (routes.length !== domains.length || domains.length > 1) {
    throw new InstallConfigError(`${DEPLOY_CONFIG} has routes this command did not write; it handles one custom domain only. Fix "routes" by hand.`);
  }
  let domain: string | null = null;
  if (domains.length === 1) {
    const checked = checkDomain(String(domains[0].pattern ?? ""));
    if ("error" in checked) throw new InstallConfigError(`${DEPLOY_CONFIG} has the address "${String(domains[0].pattern)}": ${checked.error}`);
    if (checked.host !== domains[0].pattern) throw new InstallConfigError(`${DEPLOY_CONFIG} has the address "${String(domains[0].pattern)}": write it as ${checked.host}.`);
    domain = checked.host;
  }
  // The id is the one of the entry bound as DB, wherever it stands in the list.
  const d1: unknown[] = Array.isArray(c.d1_databases) ? c.d1_databases : [];
  const db = d1.find((d) => isObject(d) && d.binding === "DB") as Json | undefined;
  if (d1.length > 0 && !db) throw new InstallConfigError(`${DEPLOY_CONFIG} has no D1 database bound as DB in "d1_databases". Put that entry back by hand, or move the file aside and run setup again.`);
  // DB, DRAFTS and PUB are the platform's own: the same name for another kind of binding cannot
  // work. Each scope (the top level, each env.<name>) is checked on its own.
  for (const scope of scopes(c)) for (const [n, places] of bindingPlaces(scope.c, scope.prefix)) {
    const list = Object.keys(OWN_BINDINGS).find((k) => OWN_BINDINGS[k].includes(n));
    const elsewhere = places.filter((pl) => pl !== scope.prefix + list);
    if (list !== undefined && elsewhere.length > 0) {
      throw new InstallConfigError(`${DEPLOY_CONFIG} uses the name ${n} for a binding in ${elsewhere.join(", ")}; the platform needs ${n} for its ${list === "d1_databases" ? "D1 database" : "R2 bucket"}. Rename that binding by hand.`);
    }
  }
  if (Object.hasOwn(c, "workers_dev") && typeof c.workers_dev !== "boolean") {
    throw new InstallConfigError(`${DEPLOY_CONFIG} sets "workers_dev" to something other than true or false. Set it to true or false by hand.`);
  }
  const id = db?.database_id;
  const install: Install = {
    name,
    domain,
    databaseId: typeof id === "string" && !/^0{8}-/.test(id) ? id : null,
    publicImageBase: typeof c.vars?.PUBLIC_IMAGE_BASE === "string" ? c.vars.PUBLIC_IMAGE_BASE : "",
  };
  // The database and buckets the file is bound to, when they are not the default names.
  if (typeof db?.database_name === "string" && db.database_name !== name) install.databaseName = db.database_name;
  const defaults = bucketNames(name);
  const buckets: Install["buckets"] = {};
  for (const [binding, key] of [["DRAFTS", "drafts"], ["PUB", "pub"]] as const) {
    const r = (Array.isArray(c.r2_buckets) ? c.r2_buckets : []).find((x: unknown) => isObject(x) && x.binding === binding) as Json | undefined;
    if (!r || typeof r.bucket_name !== "string") continue;
    const jurisdiction = typeof r.jurisdiction === "string" ? r.jurisdiction : undefined;
    if (r.bucket_name !== defaults[key] || jurisdiction) buckets[key] = { name: r.bucket_name, ...(jurisdiction ? { jurisdiction } : {}) };
  }
  if (Object.keys(buckets).length > 0) install.buckets = buckets;
  const hostVars: Record<string, unknown> = {};
  for (const key of HOST_VARS) if (c.vars && Object.hasOwn(c.vars, key)) hostVars[key] = c.vars[key];
  if (Object.values(hostVars).some((v) => v !== "")) install.hostVars = hostVars;
  const keptVars: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(isObject(c.vars) ? c.vars : {})) {
    if (key === "PUBLIC_IMAGE_BASE" || (HOST_VARS as readonly string[]).includes(key) || secretOf(key) !== null) continue;
    keptVars[key] = value;
  }
  if (Object.keys(keptVars).length > 0) install.keptVars = keptVars;
  const pending = readFileSync(join(root, DEPLOY_CONFIG), "utf8").match(PENDING_LINE);
  if (pending) {
    const previous = pending[2] === "none" ? null : pending[2];
    if (pending[1] !== domain || (previous !== null && "error" in checkDomain(previous))) {
      throw new InstallConfigError(`${DEPLOY_CONFIG} has a "not attached yet" line that does not match its address. Delete that line, or fix "routes".`);
    }
    install.pending = { previous };
  }
  return install;
}

export function bucketNames(name: string): { drafts: string; pub: string } {
  return { drafts: `${name}-drafts`, pub: `${name}-public` };
}

/**
 * This install's Wrangler configuration, merged from wrangler.jsonc and the install's own
 * file (when there is one), with the install's name, database id and address; and the lines
 * to show about it: the settings kept from the install's file that the template lacks, a
 * binding of the template left out for one of the install's, and a build command kept.
 */
export function deployConfig(root: string, install: Install & { databaseId: string }): { text: string; notes: string[]; warnings: string[] } {
  const t = readTemplate(root);
  const f = readInstallFile(root) ?? {};
  const ctx: MergeCtx = { notes: [] };
  const c: Json = {};
  for (const k of new Set([...Object.keys(t), ...Object.keys(f)])) {
    if (OWNED_KEYS.includes(k)) c[k] = t[k] ?? f[k];
    else if (TEMPLATE_KEYS.includes(k) && t[k] !== undefined) {
      // An install's own, different setting is settled by a person, never overwritten quietly.
      if (f[k] !== undefined && !same(t[k], f[k])) {
        throw new InstallConfigError(`${DEPLOY_CONFIG} has an "${k}" setting that differs from the one in ${BASE_CONFIG}, which the app serves its own files through. Make yours the same as the template's by hand (or remove it), then run the same command again.`);
      }
      c[k] = t[k];
    }
    else if (k === "env") c.env = f.env; // the install's env blocks, exactly as written (see below)
    else c[k] = mergeValue([k], t[k], f[k], ctx);
  }
  // An environment the template has and the install's file lacks: the same stop as a binding.
  if (isObject(t.env)) {
    for (const [name, e] of Object.entries(t.env)) {
      if (!isObject(f.env) || !Object.hasOwn(f.env, name)) {
        throw new InstallConfigError(`${BASE_CONFIG} has the environment env.${name}, which ${DEPLOY_CONFIG} does not have. This command does not create it: add it to ${DEPLOY_CONFIG} by hand, with this install's own resources, then run the same command again.`);
      }
      if (!same(e, f.env[name])) ctx.notes.push(`Your env.${name} differs from the one in ${BASE_CONFIG}. Yours is kept as written; change it by hand to take the template's.`);
    }
  }
  if (c.env === undefined) delete c.env;
  // The template's own bindings (TEMPLATE_KEYS: assets' ASSETS) are its names in every scope: one of the install's env blocks using such a name stops the run.
  for (const k of TEMPLATE_KEYS) {
    const name = bindingName(t[k], [k]);
    if (name === null) continue;
    for (const scope of scopes(c).filter((s) => s.prefix !== "")) {
      const places = bindingPlaces(scope.c, scope.prefix).get(name);
      if (places !== undefined) throw new InstallConfigError(`${DEPLOY_CONFIG} uses the name ${name} for a binding in ${places.join(", ")}; the platform needs ${name} for its static files ("${k}" in ${BASE_CONFIG}). Rename that binding by hand.`);
    }
  }
  c.name = install.name;
  // The bindings this command names: the install's entry as it is; names only for a new one.
  const b = bucketNames(install.name);
  const fHas = (list: string, binding: string) => Array.isArray(f[list]) && f[list].some((x: unknown) => isObject(x) && x.binding === binding);
  c.d1_databases = (Array.isArray(c.d1_databases) ? c.d1_databases : []).map((d: unknown) =>
    isObject(d) && d.binding === "DB" ? { ...d, ...(fHas("d1_databases", "DB") ? {} : { database_name: install.name }), database_id: install.databaseId } : d,
  );
  c.r2_buckets = (Array.isArray(c.r2_buckets) ? c.r2_buckets : []).map((r: unknown) =>
    isObject(r) && (r.binding === "DRAFTS" || r.binding === "PUB") && !fHas("r2_buckets", r.binding) ? { ...r, bucket_name: r.binding === "DRAFTS" ? b.drafts : b.pub } : r,
  );
  // The install's own choice, when its file has one; else set explicitly: with routes present
  // and workers_dev unset, Wrangler turns workers.dev off.
  c.workers_dev = typeof f.workers_dev === "boolean" ? f.workers_dev : true;
  if (install.domain) c.routes = [{ pattern: install.domain, custom_domain: true }];
  else delete c.routes;
  // Every var of the install's file, whatever its name, over the template's; the two address
  // vars stay empty, as in wrangler.jsonc, unless the install's own file had them set.
  c.vars = { ...(isObject(t.vars) ? t.vars : {}), ...(isObject(f.vars) ? f.vars : {}), PUBLIC_IMAGE_BASE: install.publicImageBase };
  // A secret written as a var, in any case and any vars block, is never written (main warns of it).
  for (const block of varsBlocks(c)) for (const name of Object.keys(block.vars)) if (secretOf(name) !== null) delete block.vars[name];
  // No binding name twice in one scope (the top level, each env.<name>): a name left twice is in
  // the install's own file, for a person to settle.
  for (const scope of scopes(c)) for (const [n, places] of bindingPlaces(scope.c, scope.prefix)) {
    if (places.length > 1) throw new InstallConfigError(`The binding ${n} would be in ${DEPLOY_CONFIG} more than once (in ${places.join(", ")}). Keep one by hand, then run the same command again.`);
  }
  const keptKeys = Object.keys(f).filter((k) => !OWNED_KEYS.includes(k) && !TEMPLATE_KEYS.includes(k) && !Object.hasOwn(t, k));
  const notes = [...(keptKeys.length > 0 ? [`Kept from your ${DEPLOY_CONFIG}, not in ${BASE_CONFIG}: ${keptKeys.join(", ")}.`] : []), ...ctx.notes];
  const warnings = Object.hasOwn(f, "build") ? [buildLine()] : [];
  const pending =
    install.domain && install.pending
      ? `// setup:cloudflare: address ${install.domain} confirmed, not attached yet; attached before: ${install.pending.previous ?? "none"}\n`
      : "";
  const text =
    "// This install's Wrangler configuration, written by `npm run setup:cloudflare` from\n" +
    "// wrangler.jsonc and the settings this file had before. Ignored by Git. Every run that\n" +
    "// writes it keeps the vars, bindings, schedule (triggers) and other settings in this file\n" +
    "// that the command does not set itself; comments in this file are not kept. The secrets\n" +
    "// the command knows (the setup code, the mail passwords, the Stripe keys, the R2 key pair)\n" +
    "// are never written here; another var whose name looks like a secret is kept and warned of.\n" +
    pending +
    JSON.stringify(c, null, 2) +
    "\n";
  return { text, notes, warnings };
}

/** The text of this install's Wrangler configuration (deployConfig without its lines). */
export function deployConfigText(root: string, install: Install & { databaseId: string }): string {
  return deployConfig(root, install).text;
}

/** The warning for a build command kept in the install's file. */
export function buildLine(): string {
  return `WARNING: ${DEPLOY_CONFIG} has a "build" setting, kept as it is: Wrangler runs its command on this computer before every deploy. Remove it if you did not put it there.`;
}

const say = (io: Io, s: string) => io.out(`\n==> ${s}`);
const info = (io: Io, s: string) => io.out(`    ${s}`);

/** The command a person would type for these Wrangler arguments. */
export function shown(args: string[]): string {
  return "npx wrangler " + args.join(" ");
}

/** The line shown once in place of everything a deploy prints that is not a result line. */
export const DEPLOY_REST_HIDDEN = "(The rest of Wrangler's output is not shown here: it lists the value of every var.)";

const ANSI = new RegExp(String.fromCharCode(27) + "\\[[0-9;]*m", "g");

/**
 * The only lines of a deploy's standard output that are shown, each matched whole. Taken from the
 * installed Wrangler's source (wrangler-dist/cli.js): printBundleSize ("Total Upload: <n> KiB /
 * gzip: <n> KiB"), the upload line (`logger.log("Uploaded", workerName, formatTime(ms))`, formatTime
 * giving "(<n>.<nn> sec)"), the triggers line (`Deployed ${workerName} triggers` with formatTime),
 * each target (`logger.log(" ", target)`: a workers.dev address with https://, a custom domain with
 * " (custom domain)", or "schedule: <cron>"), and "Current Version ID: <uuid>". Everything else,
 * the list of bindings with the vars' values included, is left out.
 */
const DEPLOY_RESULT_LINES = [
  /^Total Upload: \d+\.\d{2} KiB \/ gzip: \d+\.\d{2} KiB$/,
  /^Uploaded [a-z0-9-]+ \(\d+\.\d{2} sec\)$/,
  /^Deployed [a-z0-9-]+ triggers \(\d+\.\d{2} sec\)$/,
  /^\s*https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/,
  /^\s+[a-z0-9-]+(?:\.[a-z0-9-]+)+ \(custom domain\)$/,
  /^\s+schedule: [0-9A-Za-z*/,?#\- ]+$/,
  /^Current Version ID: [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
];

/** The lines of a deploy's standard output that may be shown (DEPLOY_RESULT_LINES), without colour codes. */
export function deployStdoutShown(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.replace(ANSI, "").replace(/\r$/, "").replace(/\s+$/, ""))
    .filter((l) => DEPLOY_RESULT_LINES.some((re) => re.test(l)));
}

/**
 * Shows Wrangler's output to the person as it comes, a line at a time, each with "    | " in
 * front. For a deploy, standard output is shown only where a line is a result line, with
 * DEPLOY_REST_HIDDEN once for the rest; standard error, which carries Wrangler's errors and
 * warnings, is shown in full. Returns the function to hand Wrangler, and one to call at the end.
 */
function liveEcho(io: Io, deploy: boolean): { echo: (chunk: string, stream: "stdout" | "stderr") => void; end: () => void } {
  const rest = { stdout: "", stderr: "" };
  let saidHidden = false;
  const show = (line: string, stream: "stdout" | "stderr") => {
    const l = line.replace(/\r$/, "");
    if (deploy && stream === "stdout") {
      const shownLines = deployStdoutShown(l);
      if (shownLines.length > 0) for (const s of shownLines) io.out(`    | ${s}`);
      else if (l.trim() !== "" && !saidHidden) {
        saidHidden = true;
        io.out(`    | ${DEPLOY_REST_HIDDEN}`);
      }
      return;
    }
    io.out(l === "" ? "" : `    | ${l}`);
  };
  return {
    echo: (chunk, stream) => {
      const lines = (rest[stream] + chunk).split("\n");
      rest[stream] = lines.pop() ?? "";
      for (const l of lines) show(l, stream);
    },
    end: () => {
      for (const stream of ["stdout", "stderr"] as const) if (rest[stream] !== "") show(rest[stream], stream);
      rest.stdout = rest.stderr = "";
    },
  };
}

/**
 * What to show of a failed Wrangler call: its own message without colour codes or the
 * generic lines about logs and bug reports, and a plain next step for the failures a
 * new account meets.
 */
export function wranglerError(r: WranglerResult, deploy = false): string[] {
  const clean = (text: string) =>
    text
      .replace(ANSI, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l !== "" && !/If you think this is a bug|Logs were written to|^-+$/.test(l));
  // Standard error first and in full: it carries the error, with or without an [ERROR] marker.
  // Of standard output, a deploy's result lines only (its list of bindings holds the vars'
  // values); another command's last lines.
  const err = clean(r.stderr);
  const out = deploy ? deployStdoutShown(r.stdout) : clean(r.stdout).slice(-Math.max(0, 6 - err.length));
  const lines = [...err, ...out];
  if (/\[code: 10042\]/.test(r.stderr + r.stdout)) {
    lines.push("R2 is not enabled on this account yet. In the Cloudflare dashboard, open R2 object storage and enable it, then run the same command again.");
  }
  return lines;
}

/** A reading call: always run, also in a dry run. Throws Stop when it fails. */
async function read(io: Io, args: string[], what: string): Promise<string> {
  const r = await io.wrangler(args);
  if (r.code !== 0) {
    io.err(`ERROR: could not ${what} (${shown(args)} failed).`);
    for (const l of wranglerError(r)) io.err(`    ${l}`);
    io.err("    Nothing was changed by this step. Fix the cause and run the same command again.");
    throw new Stop();
  }
  return r.stdout;
}

/**
 * True when a failed deploy failed on attaching its custom domain, recognised by the two
 * errors Wrangler's deploy gives for that: the API call to the Worker's domains endpoint
 * failing ("A request to the Cloudflare API (/accounts/…/workers/scripts/<name>/domains/records)
 * failed."), or "Publishing to Custom Domain … was skipped". Anything else is not.
 */
export function isCustomDomainFailure(r: WranglerResult): boolean {
  const text = r.stderr + "\n" + r.stdout;
  return /Cloudflare API \([^)\n]*\/workers\/scripts\/[^)\n]*\/domains\/(?:records|changeset)[^)\n]*\) failed/.test(text) || /Publishing to (?:\d+ )?Custom Domains? .*was skipped/.test(text);
}

/** A changing call: printed instead in a dry run. Returns its output, or throws Stop when it fails. */
async function change(io: Io, o: Options, args: string[], what: string, input?: string, onFail?: (r: WranglerResult) => boolean): Promise<string> {
  if (o.dryRun) {
    info(io, `would run: ${shown(args)}${input === undefined ? "" : "   (the value goes on standard input and is not shown)"}`);
    return "";
  }
  info(io, `running: ${shown(args)}`);
  const deploy = args[0] === "deploy";
  const live = liveEcho(io, deploy);
  const r = await io.wrangler(args, input === undefined ? { echo: live.echo } : { input, echo: live.echo });
  live.end();
  if (r.code !== 0) {
    io.err(`ERROR: could not ${what}.`);
    for (const l of wranglerError(r, deploy)) io.err(`    ${l}`);
    if (!onFail || !onFail(r)) io.err("    Everything done before this step is kept. Fix the cause and run the same command again: it picks up where it stopped.");
    throw new Stop();
  }
  return r.stdout;
}

function checkPrerequisites(io: Io): void {
  say(io, "Checking this computer");
  const major = Number(io.nodeVersion.replace(/^v/, "").split(".")[0]);
  if (!(major >= MIN_NODE)) {
    io.err(`ERROR: this needs Node ${MIN_NODE} or later; this computer has ${io.nodeVersion}. Install a current Node and run this again.`);
    throw new Stop();
  }
  info(io, `Node ${io.nodeVersion}: fine`);
  if (!io.hasWrangler()) {
    io.err("ERROR: Wrangler is not installed in this folder. Run `npm ci` here first, then run this again.");
    throw new Stop();
  }
  info(io, "Wrangler: installed");
}

/**
 * The account_id set in the Wrangler configuration this command uses: wrangler.jsonc
 * (reading calls) and wrangler.deploy.jsonc (changing calls). When the two disagree
 * (including one setting it and the other not), the calls could reach two accounts, so
 * it stops.
 */
function configAccountId(root: string): { id: string; file: string } | null {
  const ids: { file: string; id: string | null }[] = [];
  for (const file of [BASE_CONFIG, DEPLOY_CONFIG]) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    let c: Json;
    try {
      c = readJsonc(path);
    } catch {
      continue; // reported where the file is read for its settings
    }
    ids.push({ file, id: typeof c.account_id === "string" && c.account_id !== "" ? c.account_id : null });
  }
  if (ids.length === 2 && ids[0].id !== ids[1].id) {
    throw new InstallConfigError(`account_id differs between ${BASE_CONFIG} and ${DEPLOY_CONFIG}, so Wrangler's calls could reach two accounts. Set the same account_id in both, or remove it from both.`);
  }
  const set = ids.find((x) => x.id !== null);
  return set ? { id: set.id!, file: set.file } : null;
}

/** An account name with any email address in it hidden: the default name is "<email>'s Account". */
export function accountLabel(name: string): string {
  return name.replace(/[^\s@'"]+@[^\s@'"]+/g, "(email hidden)");
}

/**
 * The name of the one account the run acts on, or null in a dry run that is not signed
 * in. A real run that is not signed in, or that sees several accounts without
 * CLOUDFLARE_ACCOUNT_ID naming one of them, stops with what to do.
 */
async function checkSignedIn(io: Io, o: Options): Promise<string | null> {
  say(io, "Checking that Wrangler is signed in to Cloudflare");
  const r = await io.wrangler(["whoami", "--json"]);
  let who: Json | null = null;
  try {
    const start = r.stdout.indexOf("{");
    who = start >= 0 ? (JSON.parse(r.stdout.slice(start)) as Json) : null;
  } catch {
    who = null;
  }
  if (r.code !== 0 || !who || who.loggedIn === false) {
    if (o.dryRun) {
      info(io, "Not signed in. A real run would stop here; this dry run goes on as if the account were empty.");
      return null;
    }
    io.err("ERROR: Wrangler is not signed in to Cloudflare, so nothing was done.");
    io.err("    Run this, sign in in the browser window it opens, then run this command again:");
    io.err("");
    io.err("        npx wrangler login");
    io.err("");
    io.err("    On a computer without a browser, use `npx wrangler login --device` and open the address it prints on another device.");
    io.err("    No Cloudflare account yet? Create one first; the Free plan is enough to start.");
    throw new Stop();
  }
  const accounts: Json[] = Array.isArray(who.accounts) ? who.accounts : [];
  const chosen = io.env.CLOUDFLARE_ACCOUNT_ID;
  // Wrangler prefers an account_id in its configuration over CLOUDFLARE_ACCOUNT_ID, so
  // the account this run acts on is that one when it is set.
  const fromConfig = configAccountId(io.root);
  let account: Json | undefined;
  if (fromConfig) {
    account = accounts.find((a) => a && a.id === fromConfig.id);
    if (!account) {
      io.err(`ERROR: ${fromConfig.file} sets account_id to an account this login cannot use, so nothing was done. Fix or remove account_id there.`);
      throw new Stop();
    }
    if (chosen && chosen !== fromConfig.id) {
      io.err(`ERROR: account_id in ${fromConfig.file} and CLOUDFLARE_ACCOUNT_ID name different accounts, and Wrangler would use the one in the file. Nothing was done. Remove one of them.`);
      throw new Stop();
    }
    info(io, `The account is the one account_id in ${fromConfig.file} names.`);
  } else if (chosen) {
    account = accounts.find((a) => a && a.id === chosen);
    if (!account) {
      io.err("ERROR: CLOUDFLARE_ACCOUNT_ID names an account this login cannot use, so nothing was done. Check the id in the dashboard, or unset it.");
      throw new Stop();
    }
  } else if (accounts.length === 1) {
    account = accounts[0];
  } else {
    io.err(`ERROR: this login can use ${accounts.length === 0 ? "no account" : `${accounts.length} accounts`}, so nothing was done.`);
    if (accounts.length > 1) {
      io.err("    Choose one by setting CLOUDFLARE_ACCOUNT_ID to its id (shown on the account's overview page in the dashboard) for this command, then run it again. These are the accounts:");
      for (const a of accounts) io.err(`      - ${accountLabel(String(a?.name ?? "(no name)"))}`);
    }
    throw new Stop();
  }
  const label = accountLabel(String(account?.name ?? "(no name)"));
  info(io, `Signed in. Account: ${label}`);
  return label;
}

async function askLine(io: Io, o: Options, question: string, fallback: string): Promise<string> {
  if (o.yes || io.ask === null) return fallback;
  const a = (await io.ask(question)).trim();
  return a === "" ? fallback : a;
}

async function askYesNo(io: Io, o: Options, question: string, fallback: boolean): Promise<boolean> {
  if (o.yes || io.ask === null) return fallback;
  for (;;) {
    const a = (await io.ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
    if (a === "") return fallback;
    if (a === "y" || a === "yes") return true;
    if (a === "n" || a === "no") return false;
  }
}

/**
 * A confirmation that --yes does not give: the flag, or the exact word typed at the
 * prompt. Without either it stops; nothing has been changed when it is called.
 */
async function confirmStrongly(io: Io, o: Options, flagGiven: boolean, flag: string, word: string): Promise<void> {
  if (o.dryRun) {
    info(io, `A real run would need ${flag}, or ${word} typed at the prompt, to go on.`);
    return;
  }
  if (flagGiven) {
    info(io, `${flag} given: going on.`);
    return;
  }
  if (o.yes || io.ask === null) {
    io.err(`ERROR: this needs ${flag}; --yes is not enough. Nothing was changed.`);
    throw new Stop();
  }
  const typed = (await io.ask(`    Type ${word} to go on, or press Enter to stop: `)).trim().toLowerCase();
  if (typed !== word) {
    io.err("Stopped. Nothing was changed.");
    throw new Stop();
  }
}

type Checked = { ok: string } | { error: string };

async function askValid(io: Io, o: Options, question: string, fallback: string, check: (s: string) => Checked): Promise<string> {
  for (;;) {
    const r = check(await askLine(io, o, question, fallback));
    if ("ok" in r) return r.ok;
    io.err(`    ${r.error}`);
    if (o.yes || io.ask === null) throw new Stop();
  }
}

function explainDomainElsewhere(io: Io, host: string): void {
  say(io, `${host} is not on this Cloudflare account yet, so this run uses the free workers.dev address`);
  info(io, "Cloudflare can only attach an address whose domain is an active zone on your account. Two ways to get there:");
  info(io, `1. Move the domain's DNS to Cloudflare (the Free plan is enough): add the domain, then change its nameservers at your registrar. ${DOCS.addSite}`);
  info(io, `2. Keep your DNS where it is with a partial (CNAME) setup. Cloudflare offers this only on its Business and Enterprise plans. ${DOCS.partial}`);
  info(io, `Once the domain shows as active, run: npm run setup:cloudflare -- --domain ${host}`);
  info(io, `Nothing else changes when you do: the data stays, and only the address you give the recorder changes. See ${DOCS.runbook}.`);
}

/** The install's name and address, from flags, the existing install, or questions. */
async function decide(io: Io, o: Options, existing: Install | null): Promise<{ name: string; domain: string | null }> {
  say(io, "A few questions (press Enter to take the answer in brackets)");
  const nameCheck = (s: string): Checked => {
    const e = checkName(s);
    return e === null ? { ok: s } : { error: e };
  };
  let name: string;
  if (o.name !== undefined) {
    const e = checkName(o.name);
    if (e !== null) {
      io.err(`ERROR: --name ${o.name}: ${e}`);
      throw new Stop();
    }
    name = o.name;
  } else if (existing) {
    name = existing.name;
    info(io, `Name: ${name} (this checkout is already set up under that name)`);
  } else {
    name = await askValid(io, o, `    Name for this install, used for the Worker, the database and the buckets [${DEFAULT_NAME}]: `, DEFAULT_NAME, nameCheck);
  }
  if (existing && name !== existing.name) {
    io.err(`ERROR: this checkout is already set up as ${existing.name}. To set up a second install, use a separate checkout of the repository with a different --name.`);
    throw new Stop();
  }

  const domainCheck = (s: string): Checked => {
    const r = checkDomain(s);
    return "host" in r ? { ok: r.host } : { error: r.error };
  };
  if (o.noDomain) return { name, domain: null };
  if (o.domain !== undefined) {
    const r = checkDomain(o.domain);
    if ("error" in r) {
      io.err(`ERROR: --domain ${o.domain}: ${r.error}`);
      throw new Stop();
    }
    return { name, domain: r.host };
  }
  if (existing?.domain) {
    info(io, `Address: ${existing.domain} (kept; use --no-domain or --domain to change it)`);
    return { name, domain: existing.domain };
  }
  if (o.yes || io.ask === null) {
    info(io, "Address: Cloudflare's free workers.dev address (use --domain to give your own)");
    return { name, domain: null };
  }
  io.out("    Where should the platform answer?");
  io.out("      1. I don't have a domain yet: use Cloudflare's free workers.dev address (you can add a domain later)");
  io.out("      2. My own address, such as tours.example.com");
  let choice = "";
  while (choice !== "1" && choice !== "2") choice = await askLine(io, o, "    Choose 1 or 2 [1]: ", "1");
  if (choice === "1") return { name, domain: null };
  const host = await askValid(io, o, "    The address, as a host name such as tours.example.com: ", "", domainCheck);
  const onCloudflare = await askYesNo(io, o, `    Is the domain of ${host} already active on this Cloudflare account?`, false);
  if (!onCloudflare) {
    explainDomainElsewhere(io, host);
    return { name, domain: null };
  }
  return { name, domain: host };
}

/** What a Worker of this name has on the account: null when there is no such Worker. */
type WorkerFound = { setupCode: boolean } | null;
type Found = { databaseId: string | null; drafts: boolean; pub: boolean; worker: WorkerFound };

/** Whether a Worker of this name exists and has SETUP_CODE, from `secret list --name`. Stops when that cannot be told. */
async function findWorker(io: Io, name: string): Promise<WorkerFound> {
  const args = ["secret", "list", "--name", name];
  const r = await io.wrangler(args);
  if (r.code !== 0) {
    if (/Worker "[^"]*"(?: \(env: [^)]*\))? not found\./.test(r.stderr + r.stdout)) return null;
    io.err(`ERROR: could not tell whether a Worker named ${name} exists (${shown(args)} failed).`);
    for (const l of wranglerError(r)) io.err(`    ${l}`);
    io.err("    Nothing was changed by this step. Fix the cause and run the same command again.");
    throw new Stop();
  }
  const start = r.stdout.indexOf("[");
  try {
    const list = start < 0 ? [] : (JSON.parse(r.stdout.slice(start)) as Json[]);
    return { setupCode: list.some((s) => s && s.name === "SETUP_CODE") };
  } catch {
    io.err(`ERROR: could not read the secrets list of the Worker ${name}. Nothing was changed. Run the same command again.`);
    throw new Stop();
  }
}

/**
 * The database and the two buckets this install is bound to: the names in its file when it has
 * them (a database or bucket of its own, a bucket in a jurisdiction), else the default names.
 */
export function boundNames(name: string, existing: Install | null): { db: string; drafts: Bucket; pub: Bucket } {
  const b = bucketNames(name);
  return { db: existing?.databaseName ?? name, drafts: existing?.buckets?.drafts ?? { name: b.drafts }, pub: existing?.buckets?.pub ?? { name: b.pub } };
}

/** The Wrangler arguments that name a bucket's jurisdiction, when it has one. */
const inJurisdiction = (b: Bucket) => (b.jurisdiction ? ["--jurisdiction", b.jurisdiction] : []);

async function lookUp(io: Io, name: string, signedIn: boolean, bound = boundNames(name, null)): Promise<Found> {
  say(io, "Looking for what already exists on the account");
  if (!signedIn) {
    info(io, "Skipped: not signed in.");
    return { databaseId: null, drafts: false, pub: false, worker: null };
  }
  const databaseId = findDatabase(await read(io, ["d1", "list", "--json"], "list the D1 databases"), bound.db);
  // Each jurisdiction lists its own buckets: one list for every jurisdiction the two buckets are in.
  const lists = new Map<string, Set<string>>();
  for (const b of [bound.drafts, bound.pub]) {
    const key = b.jurisdiction ?? "";
    if (!lists.has(key)) lists.set(key, listBuckets(await read(io, ["r2", "bucket", "list", ...inJurisdiction(b)], "list the R2 buckets")));
  }
  const has = (b: Bucket) => lists.get(b.jurisdiction ?? "")!.has(b.name);
  const worker = await findWorker(io, name);
  const found = { databaseId, drafts: has(bound.drafts), pub: has(bound.pub), worker };
  info(io, `Database ${bound.db}: ${found.databaseId ? "exists" : "not there yet"}`);
  info(io, `Bucket ${bound.drafts.name}: ${found.drafts ? "exists" : "not there yet"}`);
  info(io, `Bucket ${bound.pub.name}: ${found.pub ? "exists" : "not there yet"}`);
  info(io, `Worker ${name}: ${found.worker ? "exists" : "not there yet"}`);
  return found;
}

export function findDatabase(listJson: string, name: string): string | null {
  const start = listJson.indexOf("[");
  if (start < 0) return null;
  const list = JSON.parse(listJson.slice(start)) as Json[];
  const db = list.find((d) => d && d.name === name);
  const id = db?.uuid ?? db?.database_id;
  return typeof id === "string" ? id : null;
}

export function listBuckets(listText: string): Set<string> {
  return new Set([...listText.matchAll(/^name:\s+(\S+)\s*$/gm)].map((m) => m[1]));
}

/** Shows deployConfig's lines (its warnings as errors) and returns its text. */
function showLines(io: Io, built: { text: string; notes: string[]; warnings: string[] }): string {
  for (const l of built.notes) info(io, l);
  for (const l of built.warnings) io.err(l);
  return built.text;
}

/** Writes the deploy config if its text changed; true when it changed (or would, in a dry run). */
function writeConfig(io: Io, o: Options, text: string, quiet = false): boolean {
  const path = join(io.root, DEPLOY_CONFIG);
  const before = existsSync(path) ? readFileSync(path, "utf8") : null;
  if (before === text) {
    if (!quiet) info(io, `${DEPLOY_CONFIG} is already up to date: skipped`);
    return false;
  }
  if (o.dryRun) {
    info(io, `would write ${DEPLOY_CONFIG}`);
    return true;
  }
  writeFileSync(path + ".tmp", text);
  renameSync(path + ".tmp", path);
  info(io, `wrote ${DEPLOY_CONFIG}`);
  return true;
}

/** True when migrations were applied (or would be, in a dry run). */
/**
 * Applies the migrations to the database bound as DB. Wrangler finds a database by its name or
 * its binding, the first match in the list, so the binding is named: a database_name of the
 * install's own, or another entry carrying the install's name, never sends them elsewhere.
 */
async function migrate(io: Io, o: Options, canRead: boolean): Promise<boolean> {
  say(io, "Applying the database migrations to the remote database");
  if (canRead) {
    const pending = await read(io, ["d1", "migrations", "list", "DB", "--remote", "--config", DEPLOY_CONFIG], "list the migrations still to apply");
    if (/No migrations to apply/i.test(pending)) {
      info(io, "Every migration is already applied: skipped");
      return false;
    }
  }
  await change(io, o, ["d1", "migrations", "apply", "DB", "--remote", "--config", DEPLOY_CONFIG], "apply the migrations");
  return true;
}

function workersDevAddress(deployOutput: string): string | null {
  // Read from the result lines only: a var's value could hold such an address.
  return deployStdoutShown(deployOutput).join("\n").match(/https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.workers\.dev\b/)?.[0] ?? null;
}

async function setup(io: Io, o: Options): Promise<void> {
  checkPrerequisites(io);
  const account = await checkSignedIn(io, o);
  const signedIn = account !== null;
  const existing = readInstall(io.root);
  const { name, domain } = await decide(io, o, existing);
  // A merge that cannot be done (a binding or list entry the template has and the file lacks,
  // a binding name twice) stops here, before anything is looked up or changed.
  deployConfig(io.root, { name, domain, databaseId: existing?.databaseId ?? "00000000-0000-0000-0000-000000000000", publicImageBase: existing?.publicImageBase ?? "" });
  const bound = boundNames(name, existing);
  const found = await lookUp(io, name, signedIn, bound);

  // Gate 1: same-named resources in a checkout that has not installed before.
  if (!existing) {
    const there = [
      found.databaseId ? `the database ${bound.db}` : null,
      found.drafts ? `the bucket ${bound.drafts.name}` : null,
      found.pub ? `the bucket ${bound.pub.name}` : null,
      found.worker ? `the Worker ${name}` : null,
    ].filter((s): s is string => s !== null);
    if (there.length > 0) {
      say(io, `Things named ${name} already exist on this account, but this checkout has not set them up`);
      info(io, `Found: ${there.join(", ")}.`);
      info(io, "Going on takes them over: this install would use that database and those buckets, and the deploy would replace that Worker's code.");
      info(io, "If they belong to another install, stop and choose another name with --name. If they are this install's (set up from another copy of the repository, or by a run here that stopped before saving its settings), go on.");
      await confirmStrongly(io, o, o.adoptExisting, "--adopt-existing", name);
    }
  }

  // Gate 2: a new own address replaces what that hostname has today. "New" means not in
  // wrangler.deploy.jsonc yet; an address recorded there as confirmed but not attached
  // (an earlier run stopped before its deploy succeeded) is not asked for again.
  const newDomain = domain !== null && domain !== (existing?.domain ?? null);
  const pendingBefore = existing?.pending && existing.domain === domain ? existing.pending : null;
  /** The address attached by the last deploy that succeeded, as far as this checkout knows. */
  const attachedBefore = existing ? (existing.pending ? existing.pending.previous : existing.domain) : null;
  if (newDomain) {
    say(io, `Attaching ${domain} replaces what that address has today`);
    info(io, `If ${domain} already has a DNS record (a website, mail service or anything else) or is the custom domain of another Worker, it WILL be pointed at this platform instead, without a further question: Wrangler does that when it runs without a terminal.`);
    info(io, "This command cannot look the hostname up beforehand. Check the domain's DNS records in the Cloudflare dashboard first.");
    await confirmStrongly(io, o, o.replaceExistingDomain, "--replace-existing-domain", domain);
  }

  say(io, o.dryRun ? "Dry run: nothing below is changed, every changing command is printed instead" : "Here is what happens next");
  info(io, `Account: ${account ?? "(not signed in)"}`);
  info(io, `Database ${bound.db}: ${existing?.databaseId ? `keep the one ${DEPLOY_CONFIG} is bound to` : found.databaseId ? "reuse the one that exists" : "create"}`);
  info(io, `Buckets ${bound.drafts.name} and ${bound.pub.name}: ${found.drafts && found.pub ? "reuse the ones that exist" : "create what is missing"} (neither gets public access)`);
  info(io, `Address: ${domain ? `https://${domain} (attached as a custom domain), plus the free workers.dev address` : "the free workers.dev address"}`);
  info(io, "Then: write the settings, apply the migrations, deploy, and set the setup code if it is not set yet.");
  if (!o.dryRun && !o.yes && io.ask === null) {
    io.err("ERROR: there is no terminal to ask in. Run it again with --yes (and --name or --domain if the defaults do not suit). Nothing was changed.");
    throw new Stop();
  }
  if (!o.dryRun && !(await askYesNo(io, o, "    Go ahead?", true))) {
    info(io, "Stopped. Nothing was changed.");
    return;
  }

  say(io, `Database ${bound.db}`);
  // The database the install's file is bound to stays its database: a database of the same
  // name on the account, or none, never repoints the DB binding.
  let databaseId = existing?.databaseId ?? found.databaseId;
  if (existing?.databaseId) info(io, `Kept the database ${DEPLOY_CONFIG} is bound to (id ${existing.databaseId})`);
  else if (databaseId) info(io, `Already exists: reused, not recreated (id ${databaseId})`);
  else {
    await change(io, o, ["d1", "create", bound.db], `create the database ${bound.db}`);
    if (!o.dryRun) {
      databaseId = findDatabase(await read(io, ["d1", "list", "--json"], "list the D1 databases"), bound.db);
      if (!databaseId) {
        io.err(`ERROR: the database ${bound.db} was created but does not show in the list yet. Run the same command again in a minute.`);
        throw new Stop();
      }
      info(io, `Created (id ${databaseId})`);
    }
  }

  // Written as soon as the database id is known, so a run that stops later is this
  // checkout's install on the next run, not something to adopt.
  say(io, `Writing this install's settings to ${DEPLOY_CONFIG}`);
  // A new address is recorded as confirmed but not attached until a deploy succeeds, so a
  // run that stops at any later step keeps the right to take it back out again.
  const install: Install & { databaseId: string } = {
    name,
    domain,
    databaseId: databaseId ?? "00000000-0000-0000-0000-000000000000",
    publicImageBase: existing?.publicImageBase ?? "",
    ...(existing?.hostVars ? { hostVars: existing.hostVars } : {}),
    ...(existing?.keptVars ? { keptVars: existing.keptVars } : {}),
    ...(domain !== null && (newDomain || pendingBefore) ? { pending: { previous: newDomain ? attachedBefore : pendingBefore!.previous } } : {}),
  };
  const configChanged = writeConfig(io, o, showLines(io, deployConfig(io.root, install)));
  for (const [bucket, exists] of [[bound.drafts, found.drafts], [bound.pub, found.pub]] as const) {
    say(io, `Bucket ${bucket.name}`);
    if (exists) info(io, "Already exists: reused, not recreated");
    else await change(io, o, ["r2", "bucket", "create", bucket.name, ...inJurisdiction(bucket)], `create the bucket ${bucket.name}`);
  }

  const canRead = signedIn && !o.dryRun ? true : signedIn && existsSync(join(io.root, DEPLOY_CONFIG)) && found.databaseId !== null;

  const migrated = await migrate(io, o, canRead);

  const codeBefore = found.worker?.setupCode ?? false;
  say(io, "Deploying the Worker");
  let deployOutput = "";
  if (configChanged || migrated || !found.worker || !codeBefore || install.pending) {
    // An address that Cloudflare refuses to attach (most often: its domain is not an active
    // zone on this account) must not stay in the settings, or every later run would stop
    // here again before the setup code: put the previous address back. Any other failure
    // keeps the address as confirmed but not attached, for the next run to try again.
    const pending = install.pending;
    const onFail = pending
      ? (r: WranglerResult): boolean => {
          if (!isCustomDomainFailure(r)) {
            io.err(`    ${domain} stays in ${DEPLOY_CONFIG}, confirmed but not attached yet. Fix the cause above and run the same command again;`);
            io.err(`    if it then fails on the address itself, the command takes the address out again. To give up on it now, run with --no-domain.`);
            return true;
          }
          writeConfig(io, { ...o, dryRun: false }, deployConfigText(io.root, { ...install, domain: pending.previous, pending: undefined }), true);
          io.err(`    Cloudflare would not attach ${domain}, so it was taken out of ${DEPLOY_CONFIG} again${pending.previous ? ` (back to ${pending.previous})` : ""}; running again does not repeat this failure.`);
          io.err("    The most common cause is a domain that is not an active zone on this Cloudflare account. Then either:");
          io.err(`      - set up without it now: npm run setup:cloudflare${pending.previous ? "" : " -- --no-domain"}`);
          io.err(`      - or, once the domain is active on this account: npm run setup:cloudflare -- --domain ${domain} --replace-existing-domain`);
          return true;
        }
      : undefined;
    deployOutput = await change(io, o, ["deploy", "--config", DEPLOY_CONFIG], "deploy the Worker", undefined, onFail);
    if (pending && !o.dryRun) {
      writeConfig(io, o, deployConfigText(io.root, { ...install, pending: undefined }), true);
      info(io, `Attached ${domain}. The certificate for a new custom domain can take a few minutes after the first deploy.`);
    }
  } else {
    info(io, "Already deployed and nothing changed: skipped (use `npm run setup:cloudflare -- update` to deploy a new version)");
  }

  say(io, "The setup code");
  let code: string | null = null;
  if (codeBefore && !o.newSetupCode) {
    info(io, "Already set: kept, and not shown again. If it was lost before setup was finished, run this again with --new-setup-code.");
  } else {
    if (codeBefore) info(io, "--new-setup-code: replacing the code that is set; the old one stops working.");
    const generated = Buffer.from(io.random()).toString("hex");
    if (!/^[0-9a-f]{32,}$/.test(generated)) throw new Error("the random source gave too few bytes");
    await change(io, o, ["secret", "put", "SETUP_CODE", "--config", DEPLOY_CONFIG], "store the setup code", generated);
    if (!o.dryRun) code = generated;
  }

  const address = domain ? `https://${domain}` : workersDevAddress(deployOutput);
  say(io, o.dryRun ? "Dry run finished: nothing was changed" : "Done");
  if (o.dryRun) return;
  if (address) info(io, `Address: ${address}`);
  else info(io, "Address: the workers.dev address Wrangler printed when it deployed, https://<name>.<your-account-subdomain>.workers.dev");
  info(io, `Setup wizard: ${address ?? "that address"}/setup`);
  // With no SETUP_CODE before this run, setup cannot have been finished on this Worker.
  if (code !== null && !codeBefore) {
    io.out("");
    io.out("Open the setup wizard and enter this setup code. It is shown only this once and not saved");
    io.out("anywhere on this computer; keep it until you have finished the wizard:");
    io.out("");
    io.out(`  Setup code:  ${code}`);
    io.out("");
  } else if (code !== null) {
    // A code was set before, so setup may already have been finished, and this command
    // cannot tell: the wizard closes for good once it is.
    io.out("");
    io.out("New setup code. It is shown only this once and not saved anywhere on this computer:");
    io.out("");
    io.out(`  Setup code:  ${code}`);
    io.out("");
    io.out("If setup has not been finished yet, open the setup wizard and enter it there; the old code no longer works.");
    io.out("If setup was already finished, the wizard stays closed and this code opens nothing. It does not reset the");
    io.out(`workspace or the API token. To start setup over after a lost token, see "The token was lost" in ${DOCS.runbook}.`);
  } else if (domain && existing && attachedBefore !== domain) {
    info(io, `If setup was already finished, change the server address in Mythicshot to ${address}. Nothing else changes.`);
  }
}

async function status(io: Io, o: Options): Promise<void> {
  checkPrerequisites(io);
  const existing = readInstall(io.root);
  if (!existing) {
    info(io, `This checkout is not set up yet (no ${DEPLOY_CONFIG}). Run: npm run setup:cloudflare`);
    return;
  }
  const account = await checkSignedIn(io, { ...o, dryRun: false });
  const found = await lookUp(io, existing.name, true, boundNames(existing.name, existing));
  say(io, "This install");
  info(io, `Account: ${account}`);
  info(io, `Name: ${existing.name}`);
  info(io, `Address: ${existing.domain ? `https://${existing.domain} (custom domain), and the workers.dev address` : "the workers.dev address only, https://" + existing.name + ".<your-account-subdomain>.workers.dev"}`);
  info(io, `Database id in ${DEPLOY_CONFIG}: ${existing.databaseId ?? "none"}${found.databaseId && found.databaseId !== existing.databaseId ? ` (the database named ${boundNames(existing.name, existing).db} on the account has id ${found.databaseId}; the id in the file is the one used)` : ""}`);
  if (existing.databaseId || found.databaseId) {
    const pending = await read(io, ["d1", "migrations", "list", "DB", "--remote", "--config", DEPLOY_CONFIG], "list the migrations still to apply");
    info(io, `Migrations: ${/No migrations to apply/i.test(pending) ? "all applied" : "some still to apply (run update)"}`);
  }
  info(io, `Setup code: ${!found.worker ? "unknown: the Worker is not deployed yet (run setup again)" : found.worker.setupCode ? "set" : "not set (run setup again)"}`);
  info(io, `Published images: ${existing.publicImageBase ? existing.publicImageBase : "served by the app itself on /p/<name>"}`);
}

async function update(io: Io, o: Options): Promise<void> {
  checkPrerequisites(io);
  const existing = readInstall(io.root);
  if (!existing || !existing.databaseId) {
    io.err(`ERROR: this checkout is not set up yet (no ${DEPLOY_CONFIG} with a database id). Run \`npm run setup:cloudflare\` first.`);
    throw new Stop();
  }
  const account = await checkSignedIn(io, { ...o, dryRun: false });
  info(io, `Updating ${existing.name} on the account ${account}`);
  say(io, `Refreshing ${DEPLOY_CONFIG} from wrangler.jsonc, keeping this install's names, id and address`);
  writeConfig(io, o, showLines(io, deployConfig(io.root, { ...existing, databaseId: existing.databaseId })));
  await migrate(io, o, true);
  say(io, "Deploying the new version");
  await change(io, o, ["deploy", "--config", DEPLOY_CONFIG], "deploy the Worker");
  if (existing.pending && !o.dryRun) {
    writeConfig(io, o, deployConfigText(io.root, { ...existing, databaseId: existing.databaseId, pending: undefined }), true);
    info(io, `Attached ${existing.domain}.`);
  }
  say(io, o.dryRun ? "Dry run finished: nothing was changed" : "Done. The setup code and the data were not touched.");
}

export const HELP = `Guided setup of the demo platform on Cloudflare.

  npm run setup:cloudflare -- [setup|status|update] [options]

Modes:
  setup     (default) create what is missing, deploy, and print the setup wizard's address and code
  status    show what exists; changes nothing
  update    apply new migrations, then deploy the new version

Options:
  --dry-run                  make only reading calls; print every changing command instead
  --yes                      take the defaults instead of asking
  --name <name>              the install's name (default ${DEFAULT_NAME})
  --domain <host>            your own address, such as tours.example.com, on a domain active on this account
  --no-domain                use only the free workers.dev address
  --replace-existing-domain  confirm that a new --domain may replace the DNS record or Worker domain it has today
  --adopt-existing           confirm taking over a database, bucket or Worker that already has the name
  --new-setup-code           replace the setup code (when it was lost before setup was finished)
  --help                     show this

With several Cloudflare accounts, set CLOUDFLARE_ACCOUNT_ID to choose one.
It never deletes a database, bucket, Worker or secret. See ${DOCS.runbook}.`;

/** The mail passwords, which are Worker secrets (src/cloudflare/mail.ts) and never vars. */
const PASSWORD_VARS = ["SMTP_PASSWORD", "SMTP2_PASSWORD"] as const;

/**
 * The warning for a mail password found written as a var in `file` (the install's file, or the
 * checked-in template). It names the setting and the file, never the value, and promises only
 * what every run that writes the install's file does: a status or a dry run writes nothing.
 */
export function passwordVarLine(name: string, file: string): string {
  return `WARNING: ${name} is written as a var in ${file}, where anyone who sees the file or the dashboard can read it. Change the mailbox password at your mail provider, set the new one with \`npx wrangler secret put ${name} --config ${DEPLOY_CONFIG}\`, and delete the line. A run that writes the file (setup or update, without --dry-run) leaves it out of it.`;
}

/** The signing key pair of uploads straight to storage (src/direct.ts), which is Worker secrets and never vars. */
const KEY_SECRET_VARS = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"] as const;

/** The warning for a half of the signing key pair written as a var in `file`, by name only, as passwordVarLine words it for a password. */
export function keyVarLine(name: string, file: string): string {
  return `WARNING: ${name} is written as a var in ${file}, where anyone who sees the file or the dashboard can read it. Make a new key in the Cloudflare dashboard and delete this one, set the new one with \`npx wrangler secret put ${name} --config ${DEPLOY_CONFIG}\`, and delete the line. A run that writes the file (setup or update, without --dry-run) leaves it out of it.`;
}

/**
 * The warning for any other secret (SECRET_NAMES: the Stripe keys, the setup code) written as a
 * var in `file`, by name only, as passwordVarLine words it for a password.
 */
export function secretVarLine(name: string, file: string): string {
  const renew = name === "SETUP_CODE" ? "If setup is not finished yet, make a new code with `npm run setup:cloudflare -- --new-setup-code`" : "Roll it in the Stripe dashboard, set the new one";
  const how = name === "SETUP_CODE" ? "" : ` with \`npx wrangler secret put ${name} --config ${DEPLOY_CONFIG}\``;
  return `WARNING: ${name} is written as a var in ${file}, where anyone who sees the file or the dashboard can read it. ${renew}${how}, and delete the line. A run that writes the file (setup or update, without --dry-run) leaves it out of it.`;
}

/** The secrets that are neither a mail password nor half of the signing key pair. */
const OTHER_SECRET_VARS = SECRET_NAMES.filter((n) => !(PASSWORD_VARS as readonly string[]).includes(n) && !(KEY_SECRET_VARS as readonly string[]).includes(n));

/** The secrets (mail passwords, the signing key pair, the others) each of the two files holds as vars, as warnings; none for a file that holds none or cannot be read. */
function passwordVarLines(root: string): string[] {
  const lines: string[] = [];
  for (const file of [BASE_CONFIG, DEPLOY_CONFIG]) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    let c: unknown;
    try {
      c = readJsonc(path);
    } catch {
      continue; // reported, with a fixed line, where the file is read for its settings
    }
    if (!isObject(c)) continue;
    for (const block of varsBlocks(c)) {
      const place = [file, ...(block.where ? [`under ${block.where}`] : [])];
      for (const written of Object.keys(block.vars)) {
        const secret = secretOf(written);
        if (secret === null) {
          if (LOOKS_SECRET.test(written) && !NOT_SECRET.includes(written)) lines.push(looksSecretLine(written, place.join(", ")));
          continue;
        }
        // Where it is: the file, the env block when it is not the top-level one, and the name as written when its case differs.
        const where = [...place, ...(secret !== written ? [`as ${written}`] : [])].join(", ");
        if ((PASSWORD_VARS as readonly string[]).includes(secret)) lines.push(passwordVarLine(secret, where));
        else if ((KEY_SECRET_VARS as readonly string[]).includes(secret)) lines.push(keyVarLine(secret, where));
        else lines.push(secretVarLine(secret, where));
      }
    }
  }
  return lines;
}

/**
 * The warning for a var whose name looks like a secret's but is not one this command knows
 * (LOOKS_SECRET). The var is kept, since dropping a setting could break the install; it is named,
 * with where it is, never with its value.
 */
export function looksSecretLine(name: string, where: string): string {
  return `WARNING: ${name} in ${where} is a var whose name looks like a secret's, and anyone who sees the file or the dashboard can read a var. If it is a secret, set it with \`npx wrangler secret put ${name} --config ${DEPLOY_CONFIG}\` and delete the line. This command keeps it as it is.`;
}

/** Runs the command; returns the exit code. */
export async function main(argv: string[], io: Io): Promise<number> {
  const o = parseArgs(argv);
  if ("error" in o) {
    io.err(`ERROR: ${o.error}`);
    return 2;
  }
  if (o.help) {
    io.out(HELP);
    return 0;
  }
  // A secret written as a var is readable by anyone who sees the file or the dashboard.
  for (const line of passwordVarLines(io.root)) io.err(line);
  try {
    // A wrangler.jsonc that cannot be read stops setup and update before any change.
    if (o.command !== "status") readTemplate(io.root);
    if (o.command === "status") await status(io, o);
    else if (o.command === "update") await update(io, o);
    else await setup(io, o);
    return 0;
  } catch (e) {
    if (e instanceof Stop) return 1;
    if (e instanceof InstallConfigError) {
      io.err(`ERROR: ${e.message} Nothing was changed.`);
      return 1;
    }
    throw e;
  }
}

/** The real Wrangler: the copy installed in the checkout, run with this Node and no shell. */
export function realWrangler(root: string): Wrangler {
  const bin = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  return (args, opts = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bin, ...args], {
        cwd: root,
        stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (d: Buffer) => {
        stdout += d.toString();
        opts.echo?.(d.toString(), "stdout");
      });
      child.stderr!.on("data", (d: Buffer) => {
        stderr += d.toString();
        opts.echo?.(d.toString(), "stderr");
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      if (opts.input !== undefined) child.stdin!.end(opts.input + "\n");
    });
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const tty = Boolean(process.stdin.isTTY);
  const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  const io: Io = {
    root,
    wrangler: realWrangler(root),
    hasWrangler: () => existsSync(join(root, "node_modules", "wrangler", "bin", "wrangler.js")),
    nodeVersion: process.version,
    env: process.env,
    ask: rl ? (q) => new Promise((res) => rl.question(q, res)) : null,
    out: (l) => process.stdout.write(l + "\n"),
    err: (l) => process.stderr.write(l + "\n"),
    random: () => randomBytes(16),
  };
  main(process.argv.slice(2), io).then(
    (code) => {
      rl?.close();
      process.exitCode = code;
    },
    (e: unknown) => {
      rl?.close();
      process.stderr.write(`ERROR: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = 1;
    },
  );
}
