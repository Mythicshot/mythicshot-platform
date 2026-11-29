// Clears an unconfirmed mail claim on a Cloudflare install, as the Node admin command does with
// `billing-sweep --clear-claim <workspace id>` and `storage-sweep --clear-claim <workspace id>`:
//
//   node scripts/claims-cloudflare.ts billing <workspace id>
//   node scripts/claims-cloudflare.ts storage <workspace id>
//
// A claim is left unconfirmed when a mail was handed to the mail server and the send then failed
// or was cut off: the mail may have arrived, so the sweep never sends it again by itself, and the
// operator decides. On Node that is the admin command; a Worker has no command line and no route
// for it may exist, so this runs on the operator's computer, in the checkout the install was set
// up from, and reaches the install's database the way the runbook's other database steps do:
// `wrangler d1 execute <name> --remote --config wrangler.deploy.jsonc`, signed in as the operator.
// The clearing itself is the app's own (clearClaim, clearStorageClaim), run over a Db that hands
// each statement to Wrangler with its values written in as SQL literals.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clearClaim, clearClaimLine } from "../src/billing-sweep.ts";
import type { Db, Deps, FileStore, Stmt, Value } from "../src/ports.ts";
import { clearStorageClaim, clearStorageClaimLine } from "../src/storage-alert.ts";
import { DEPLOY_CONFIG, readInstall, realWrangler, type Wrangler } from "./setup-cloudflare.ts";

const WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;

/** The one refusal for a value this file will not write into SQL. Fixed text. */
function cannotWrite(): never {
  throw new Error("claims: a value that cannot be written as SQL");
}

/**
 * One value as an SQLite literal: NULL, a whole number, or text in single quotes with each
 * quote doubled. Text with a control character, a float, a number too large to be exact, and
 * anything else are refused: nothing these statements carry is any of those.
 */
export function sqlLiteral(value: Value | undefined): string {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) cannotWrite();
    return String(value);
  }
  if (typeof value === "string") {
    if (/[\u0000-\u001f\u007f]/.test(value)) cannotWrite();
    return `'${value.replaceAll("'", "''")}'`;
  }
  return cannotWrite();
}

/** A statement with its `?` replaced by its values, in order. The statements here hold no `?` of their own. */
export function inline(sql: string, params: Value[] = []): string {
  const parts = sql.split("?");
  if (parts.length !== params.length + 1) throw new Error("claims: the statement and its values do not match");
  return parts.reduce((text, part, i) => text + sqlLiteral(params[i - 1]) + part);
}

/** Wrangler could not run the query. Fixed text: what it said is not repeated. */
export class QueryFailed extends Error {}

/** The install's database over Wrangler: every call is one `d1 execute --remote --json --command`. */
function d1OverWrangler(wrangler: Wrangler, name: string): Db {
  const execute = async (stmts: Stmt[]): Promise<unknown[][]> => {
    const command = stmts.map((s) => inline(s.sql, s.params)).join(";\n");
    const r = await wrangler(["d1", "execute", name, "--remote", "--json", "--config", DEPLOY_CONFIG, "--command", command]);
    if (r.code !== 0) throw new QueryFailed();
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      throw new QueryFailed();
    }
    if (!Array.isArray(parsed) || parsed.some((x) => x === null || typeof x !== "object" || (x as { success?: unknown }).success === false)) throw new QueryFailed();
    return parsed.map((x) => (Array.isArray((x as { results?: unknown }).results) ? ((x as { results: unknown[] }).results) : []));
  };
  return {
    all: async <T>(sql: string, params?: Value[]) => ((await execute([{ sql, params }]))[0] ?? []) as T[],
    first: async <T>(sql: string, params?: Value[]) => (((await execute([{ sql, params }]))[0] ?? [])[0] ?? null) as T | null,
    run: async (sql: string, params?: Value[]) => {
      await execute([{ sql, params }]);
      return { changes: 0 };
    },
    batch: async (stmts: Stmt[]) => {
      if (stmts.length > 0) await execute(stmts);
    },
  };
}

/** Nothing this command does touches a file. */
const NO_FILES: FileStore = {
  put: () => Promise.reject(new Error("this command stores no file")),
  get: () => Promise.reject(new Error("this command reads no file")),
  delete: () => Promise.reject(new Error("this command deletes no file")),
};

export type ClaimsIo = { root: string; wrangler: Wrangler; out: (line: string) => void; err: (line: string) => void };

const USAGE = ["Usage:", "  node scripts/claims-cloudflare.ts billing <workspace id>", "  node scripts/claims-cloudflare.ts storage <workspace id>"];

/** Runs the command: 0 when it did what was asked, 1 when it refused or could not, 2 for arguments it does not take. */
export async function claimsMain(argv: string[], io: ClaimsIo): Promise<number> {
  const [kind, workspaceId, ...rest] = argv;
  if ((kind !== "billing" && kind !== "storage") || workspaceId === undefined || rest.length > 0) {
    for (const line of USAGE) io.err(line);
    return 2;
  }
  if (!WORKSPACE_ID.test(workspaceId)) {
    io.err("That is not a workspace id.");
    return 1;
  }
  let name: string;
  try {
    const install = existsSync(join(io.root, DEPLOY_CONFIG)) ? readInstall(io.root) : null;
    if (install === null) {
      io.err(`There is no ${DEPLOY_CONFIG} here: run this in the checkout the install was set up from.`);
      return 1;
    }
    name = install.name;
  } catch (e) {
    io.err(e instanceof Error ? e.message : `${DEPLOY_CONFIG} cannot be read.`);
    return 1;
  }
  const deps: Deps = { db: d1OverWrangler(io.wrangler, name), drafts: NO_FILES, pub: NO_FILES, config: { publicImageBase: "", setupCode: null, hosts: null }, now: () => Date.now() };
  try {
    io.out(kind === "billing" ? clearClaimLine(await clearClaim(deps, workspaceId)) : clearStorageClaimLine(await clearStorageClaim(deps, workspaceId)));
    return 0;
  } catch (e) {
    io.err(e instanceof QueryFailed ? "Wrangler could not run the query on the install's database. Nothing more was done." : "The command stopped on an unexpected error.");
    return 1;
  }
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  claimsMain(process.argv.slice(2), { root, wrangler: realWrangler(root), out: (l) => process.stdout.write(l + "\n"), err: (l) => process.stderr.write(l + "\n") }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write("The command stopped on an unexpected error.\n");
      process.exitCode = 1;
    },
  );
}
