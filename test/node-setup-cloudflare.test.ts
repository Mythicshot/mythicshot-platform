// The guided Cloudflare setup command, with Wrangler replaced by a stub that keeps a
// pretend account in memory and records every call.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkDomain, checkName, DEPLOY_CONFIG, isCustomDomainFailure, KEPT_VARS, keyVarLine, main, parseArgs, passwordVarLine, looksSecretLine, readInstall, DEPLOY_REST_HIDDEN, deployStdoutShown, SECRET_NAMES, secretVarLine, stripJsonComments, wranglerError, type Io, type WranglerResult } from "../scripts/setup-cloudflare.ts";
import { HOST_ROLES } from "../src/hosts.ts";
import { LIFETIME_SETTINGS } from "../src/lifetimes.ts";
import { ADMIN_SETTINGS } from "../src/node/admin.ts";
import { NODE_SETTINGS } from "../src/node/config.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
/** The template's own schedule: every merged file has these crons first, then the install's others. */
const TEMPLATE_CRONS: string[] = JSON.parse(stripJsonComments(readFileSync(join(REPO, "wrangler.jsonc"), "utf8"))).triggers?.crons ?? [];
/** What the first lines of wrangler.deploy.jsonc say `update` keeps. */
const KEPT_HEADER = "keeps the vars, bindings, schedule (triggers) and other settings in this file";
const DB_ID = "11111111-2222-3333-4444-555555555555";

type Call = { args: string[]; input?: string };

/** The pretend Cloudflare account. */
type Account = {
  signedIn: boolean;
  accounts: { id: string; name: string }[];
  databases: { name: string; uuid: string }[];
  /** Bucket names; one in a jurisdiction is written "<jurisdiction>/<name>". */
  buckets: string[];
  /** Worker names. */
  workers: Set<string>;
  /** SETUP_CODE and other secrets (of any Worker; tests use one at a time). */
  secrets: Map<string, string>;
  pendingMigrations: boolean;
  /** The database ids migrations were applied to, in order. */
  migrated: string[];
  /** Custom domains the deploy cannot attach (their domain is not on the account). */
  unattachable: Set<string>;
  /** Fail the first call whose shown command contains this text. */
  failOnce?: string;
  /** Fail every deploy with this on standard error, after printing its bindings on standard output. */
  deployFailure?: string;
};

const CHANGING = /^(d1 create|d1 migrations apply|r2 bucket create|deploy|secret put|secret delete|d1 delete|r2 bucket delete|delete)/;

function fakeAccount(over: Partial<Account> = {}): Account {
  return {
    signedIn: true,
    accounts: [{ id: "0123456789abcdef0123456789abcdef", name: "owner@example.com's Account" }],
    databases: [],
    buckets: [],
    workers: new Set(),
    secrets: new Map(),
    pendingMigrations: true,
    migrated: [],
    unattachable: new Set(),
    ...over,
  };
}

/**
 * What Wrangler's deploy prints for a configuration, in the format of the installed Wrangler's
 * printBindings: the bundle size, the bindings list with every plain var's value in quotes and
 * every JSON var as JSON, a blank line, then the upload and deploy lines.
 */
function deployOutput(c: any, tail: string): string {
  const rows: string[] = [];
  for (const d of c.d1_databases ?? []) rows.push(`env.${d.binding} (${d.database_name})      D1 Database      `);
  for (const r of c.r2_buckets ?? []) rows.push(`env.${r.binding} (${r.bucket_name})      R2 Bucket      `);
  for (const [k, v] of Object.entries(c.vars ?? {})) rows.push(`env.${k} (${typeof v === "string" ? `"${v}"` : JSON.stringify(v)})      ${typeof v === "string" ? "Environment Variable" : "JSON"}      `);
  return `Total Upload: 412.50 KiB / gzip: 98.20 KiB\nYour Worker has access to the following bindings:\nBinding      Resource      Mode\n${rows.join("\n")}\n\n${tail}`;
}

function stub(account: Account, calls: Call[], root: string) {
  return async (args: string[], opts: { input?: string; echo?: (chunk: string, stream: "stdout" | "stderr") => void } = {}): Promise<WranglerResult> => {
    calls.push(opts.input === undefined ? { args: [...args] } : { args: [...args], input: opts.input });
    const line = args.join(" ");
    const ok = (stdout = ""): WranglerResult => {
      opts.echo?.(stdout, "stdout");
      return { code: 0, stdout, stderr: "" };
    };
    const fail = (stderr: string, stdout = ""): WranglerResult => {
      opts.echo?.(stdout, "stdout");
      opts.echo?.(stderr, "stderr");
      return { code: 1, stdout, stderr };
    };
    if (account.failOnce && line.includes(account.failOnce)) {
      account.failOnce = undefined;
      return fail("A request to the Cloudflare API failed (simulated).");
    }
    if (line === "whoami --json") return account.signedIn ? ok(JSON.stringify({ loggedIn: true, email: "owner@example.com", accounts: account.accounts })) : fail('{"loggedIn":false}');
    if (!account.signedIn) return fail("You are not authenticated. Please run `wrangler login`.");
    /** The Worker a call is about: --name, or the name in the --config file. */
    const config = () => JSON.parse(stripJsonComments(readFileSync(join(root, args[args.indexOf("--config") + 1]), "utf8")));
    const worker = () => (args.includes("--name") ? args[args.indexOf("--name") + 1] : config().name);
    const jurisdiction = args.includes("--jurisdiction") ? args[args.indexOf("--jurisdiction") + 1] : null;
    if (line === "d1 list --json") return ok(JSON.stringify(account.databases.map((d) => ({ uuid: d.uuid, name: d.name }))));
    if (args[0] === "d1" && args[1] === "create") {
      account.databases.push({ name: args[2], uuid: DB_ID });
      return ok("Created");
    }
    if (args[0] === "r2" && args[1] === "bucket" && args[2] === "list") {
      const names = account.buckets.filter((b) => (jurisdiction === null ? !b.includes("/") : b.startsWith(`${jurisdiction}/`))).map((b) => b.replace(/^[^/]*\//, ""));
      return ok("Listing buckets...\n" + names.map((b) => `name:           ${b}\ncreation_date:  2026-11-17T00:00:00.000Z`).join("\n\n"));
    }
    if (args[0] === "r2" && args[2] === "create") {
      account.buckets.push(jurisdiction === null ? args[3] : `${jurisdiction}/${args[3]}`);
      return ok("Created bucket");
    }
    if (args[0] === "d1" && args[1] === "migrations") {
      // As Wrangler finds the database: the first entry whose database_name or binding is the argument.
      const db = (config().d1_databases ?? []).find((d: any) => d.database_name === args[3] || d.binding === args[3]);
      if (!db) return fail(`X [ERROR] Couldn't find a D1 DB with the name or binding '${args[3]}' in your wrangler.toml file.`);
      if (args[2] === "list") return ok(account.pendingMigrations ? "Migrations to be applied:\n0001_init.sql" : "✅ No migrations to apply!");
      if (args[2] === "apply") {
        account.pendingMigrations = false;
        account.migrated.push(db.database_id);
        return ok("applied");
      }
    }
    if (args[0] === "deploy") {
      const c = config();
      if (account.deployFailure !== undefined) return fail(account.deployFailure, deployOutput(c, ""));
      account.workers.add(c.name); // the script is uploaded before its domains are attached
      // Wrangler's own wording for a failed call to the Worker's domains endpoint; the API's
      // message on the second line is made up for the stub.
      for (const r of c.routes ?? []) {
        if (account.unattachable.has(r.pattern)) {
          return fail(`X [ERROR] A request to the Cloudflare API (/accounts/0123/workers/scripts/${c.name}/domains/records) failed.\n\n  The zone for ${r.pattern} was not found on this account. [code: 100117]`, deployOutput(c, `Uploaded ${c.name} (1.20 sec)\n`));
        }
      }
      return ok(deployOutput(c, `Uploaded ${c.name} (1.20 sec)\nDeployed ${c.name} triggers (0.31 sec)\n  https://${c.name}.example-account.workers.dev\nCurrent Version ID: 0f0f0f0f-1111-2222-3333-444444444444\n`));
    }
    if (args[0] === "secret" && args[1] === "list") {
      const w = worker();
      if (!account.workers.has(w)) return fail(`X [ERROR] Worker "${w}" not found.\nIf this is a new Worker, run \`wrangler deploy\` first to create it.`);
      return ok(JSON.stringify([...account.secrets.keys()].map((name) => ({ name, type: "secret_text" }))));
    }
    if (args[0] === "secret" && args[1] === "put") {
      account.workers.add(worker());
      account.secrets.set(args[2], (opts.input ?? "").trim());
      return ok("Success! Uploaded secret SETUP_CODE");
    }
    return fail(`stub: unexpected call ${line}`);
  };
}

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A fresh copy of the parts of the repository the command reads. */
function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "dp-setup-"));
  roots.push(root);
  cpSync(join(REPO, "wrangler.jsonc"), join(root, "wrangler.jsonc"));
  cpSync(join(REPO, "migrations"), join(root, "migrations"), { recursive: true });
  return root;
}

function harness(account: Account, opts: { root?: string; answers?: string[]; tty?: boolean; env?: Record<string, string> } = {}) {
  const root = opts.root ?? checkout();
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const answers = [...(opts.answers ?? [])];
  const asked: string[] = [];
  const io: Io = {
    root,
    wrangler: stub(account, calls, root),
    env: opts.env ?? {},
    hasWrangler: () => true,
    nodeVersion: "v24.19.0",
    ask:
      opts.tty === false
        ? null
        : async (q) => {
            asked.push(q);
            return answers.shift() ?? "";
          },
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    random: () => Uint8Array.from({ length: 16 }, (_, i) => (i * 37 + 11) & 0xff),
  };
  const run = (...argv: string[]) => main(argv, io);
  return { root, calls, out, err, asked, io, run };
}

const shown = (calls: Call[]) => calls.map((c) => c.args.join(" "));
const changing = (calls: Call[]) => shown(calls).filter((l) => CHANGING.test(l));
const text = (lines: string[]) => lines.join("\n");
const codeIn = (out: string[]) => text(out).match(/Setup code: +([0-9a-f]+)/)?.[1] ?? null;

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

describe("setup:cloudflare from nothing", () => {
  it("creates the database and both buckets, writes the settings, migrates, deploys and sets the code, in that order", async () => {
    const account = fakeAccount();
    const h = harness(account);
    expect(await h.run("--yes")).toBe(0);
    expect(changing(h.calls)).toEqual([
      "d1 create demo-platform",
      "r2 bucket create demo-platform-drafts",
      "r2 bucket create demo-platform-public",
      `d1 migrations apply DB --remote --config ${DEPLOY_CONFIG}`,
      `deploy --config ${DEPLOY_CONFIG}`,
      `secret put SETUP_CODE --config ${DEPLOY_CONFIG}`,
    ]);
    expect(shown(h.calls)[0]).toBe("whoami --json");
    const install = readInstall(h.root)!;
    expect(install).toEqual({ name: "demo-platform", domain: null, databaseId: DB_ID, publicImageBase: "" });
    const config = JSON.parse(stripJsonComments(readFileSync(join(h.root, DEPLOY_CONFIG), "utf8")));
    expect(config.workers_dev).toBe(true);
    expect(config.routes).toBeUndefined();
    expect(config.r2_buckets.map((b: { bucket_name: string }) => b.bucket_name)).toEqual(["demo-platform-drafts", "demo-platform-public"]);
    expect(config.d1_databases[0]).toMatchObject({ binding: "DB", database_name: "demo-platform", database_id: DB_ID, migrations_dir: "migrations" });
    const code = codeIn(h.out);
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    expect(account.secrets.get("SETUP_CODE")).toBe(code);
    expect(text(h.out)).toContain("https://demo-platform.example-account.workers.dev/setup");
    expect(h.err).toEqual([]);
  });

  it("asks for a name and an address, and attaches an own domain that is on Cloudflare", async () => {
    const account = fakeAccount();
    const h = harness(account, { answers: ["tours", "2", "tours.example.com", "y", "tours.example.com", ""] });
    expect(await h.run()).toBe(0);
    expect(h.asked).toHaveLength(6);
    expect(h.asked[4]).toContain("Type tours.example.com");
    expect(changing(h.calls).slice(0, 3)).toEqual(["d1 create tours", "r2 bucket create tours-drafts", "r2 bucket create tours-public"]);
    const config = JSON.parse(stripJsonComments(readFileSync(join(h.root, DEPLOY_CONFIG), "utf8")));
    expect(config.name).toBe("tours");
    expect(config.routes).toEqual([{ pattern: "tours.example.com", custom_domain: true }]);
    expect(config.workers_dev).toBe(true);
    expect(text(h.out)).toContain("Setup wizard: https://tours.example.com/setup");
  });

  it("explains both options and uses workers.dev for a domain that is not on Cloudflare yet", async () => {
    const h = harness(fakeAccount(), { answers: ["", "2", "tours.example.com", "n", ""] });
    expect(await h.run()).toBe(0);
    const out = text(h.out);
    expect(out).toContain("https://developers.cloudflare.com/fundamentals/manage-domains/add-site/");
    expect(out).toContain("https://developers.cloudflare.com/dns/zone-setups/partial-setup/");
    expect(out).toMatch(/Business and Enterprise/);
    expect(out).toContain("npm run setup:cloudflare -- --domain tours.example.com");
    expect(readInstall(h.root)!.domain).toBeNull();
  });
});

describe("setup:cloudflare again", () => {
  it("changes nothing on a second run and says what it skipped", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const config = readFileSync(join(first.root, DEPLOY_CONFIG), "utf8");
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes")).toBe(0);
    expect(changing(second.calls)).toEqual([]);
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).toBe(config);
    const out = text(second.out);
    for (const s of ["Already exists: reused, not recreated", "already up to date: skipped", "already applied: skipped", "nothing changed: skipped", "Already set: kept, and not shown again"]) expect(out).toContain(s);
    expect(codeIn(second.out)).toBeNull();
  });

  it("reuses a database and buckets that already exist", async () => {
    const account = fakeAccount({ databases: [{ name: "demo-platform", uuid: DB_ID }], buckets: ["demo-platform-drafts"] });
    const h = harness(account);
    expect(await h.run("--yes", "--adopt-existing")).toBe(0);
    const c = changing(h.calls);
    expect(c).not.toContain("d1 create demo-platform");
    expect(c).not.toContain("r2 bucket create demo-platform-drafts");
    expect(c).toContain("r2 bucket create demo-platform-public");
    expect(readInstall(h.root)!.databaseId).toBe(DB_ID);
  });

  it("adds a domain later by changing only the address", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(0);
    expect(changing(second.calls)).toEqual([`deploy --config ${DEPLOY_CONFIG}`]);
    expect(readInstall(first.root)).toEqual({ name: "demo-platform", domain: "tours.example.com", databaseId: DB_ID, publicImageBase: "" });
    expect(text(second.out)).toContain("change the server address in Mythicshot to https://tours.example.com");
  });

  it("keeps PUBLIC_IMAGE_BASE set by hand in the install's settings", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    writeFileSync(path, readFileSync(path, "utf8").replace('"PUBLIC_IMAGE_BASE": ""', '"PUBLIC_IMAGE_BASE": "https://images.example.com"'));
    const up = harness(account, { root: first.root });
    expect(await up.run("update", "--yes")).toBe(0);
    expect(readInstall(first.root)!.publicImageBase).toBe("https://images.example.com");
  });

  it("refuses a different name in a checkout that is already set up", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes", "--name", "other")).toBe(1);
    expect(text(second.err)).toContain("already set up as demo-platform");
    expect(changing(second.calls)).toEqual([]);
  });

  it("replaces the setup code only with --new-setup-code, and prints the new one once", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    account.secrets.set("SETUP_CODE", "old");
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes", "--new-setup-code")).toBe(0);
    expect(changing(second.calls)).toEqual([`secret put SETUP_CODE --config ${DEPLOY_CONFIG}`]);
    expect(account.secrets.get("SETUP_CODE")).toBe(codeIn(second.out));
  });
});

describe("setup:cloudflare --dry-run", () => {
  it("issues no changing call and prints every command it would run", async () => {
    const account = fakeAccount();
    const h = harness(account);
    expect(await h.run("--dry-run", "--yes")).toBe(0);
    expect(changing(h.calls)).toEqual([]);
    const out = text(h.out);
    for (const c of [
      "would run: npx wrangler d1 create demo-platform",
      "would run: npx wrangler r2 bucket create demo-platform-drafts",
      "would run: npx wrangler r2 bucket create demo-platform-public",
      `would write ${DEPLOY_CONFIG}`,
      `would run: npx wrangler d1 migrations apply DB --remote --config ${DEPLOY_CONFIG}`,
      `would run: npx wrangler deploy --config ${DEPLOY_CONFIG}`,
      `would run: npx wrangler secret put SETUP_CODE --config ${DEPLOY_CONFIG}`,
    ])
      expect(out).toContain(c);
    expect(readdirSync(h.root)).not.toContain(DEPLOY_CONFIG);
    expect(codeIn(h.out)).toBeNull();
    expect(account.databases).toEqual([]);
  });

  it("goes on with the plan when not signed in, making no call but whoami", async () => {
    const h = harness(fakeAccount({ signedIn: false }));
    expect(await h.run("--dry-run")).toBe(0);
    expect(shown(h.calls)).toEqual(["whoami --json"]);
    expect(text(h.out)).toContain("A real run would stop here");
    expect(text(h.out)).toContain("would run: npx wrangler deploy");
  });

  it("works for update too", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    account.pendingMigrations = true;
    const h = harness(account, { root: first.root });
    expect(await h.run("update", "--dry-run")).toBe(0);
    expect(changing(h.calls)).toEqual([]);
    expect(text(h.out)).toContain(`would run: npx wrangler d1 migrations apply DB --remote --config ${DEPLOY_CONFIG}`);
  });
});

describe("the setup code", () => {
  it("never appears in an argument, in the output except the one final print, or in a file", async () => {
    const account = fakeAccount();
    const h = harness(account, { answers: ["", "1", ""] });
    expect(await h.run()).toBe(0);
    const code = codeIn(h.out)!;
    expect(code).toMatch(/^[0-9a-f]{32}$/);
    for (const c of h.calls) expect(c.args.join(" ")).not.toContain(code);
    expect(h.calls.filter((c) => c.input !== undefined)).toEqual([{ args: ["secret", "put", "SETUP_CODE", "--config", DEPLOY_CONFIG], input: code }]);
    expect(h.out.filter((l) => l.includes(code))).toEqual([`  Setup code:  ${code}`]);
    expect(text(h.err)).not.toContain(code);
    for (const f of filesUnder(h.root)) expect(readFileSync(f, "utf8"), f).not.toContain(code);
    // A later status, update and setup never show it.
    for (const argv of [["status"], ["update", "--yes"], ["--yes"]]) {
      const again = harness(account, { root: h.root });
      expect(await again.run(...argv)).toBe(0);
      expect(text(again.out) + text(again.err)).not.toContain(code);
    }
  });

  it("the real generator gives 32 hex characters from node:crypto", async () => {
    const src = readFileSync(join(REPO, "scripts/setup-cloudflare.ts"), "utf8");
    expect(src).toContain('import { randomBytes } from "node:crypto"');
    expect(src).toContain("random: () => randomBytes(16)");
  });
});

describe("a run that stops half-way", () => {
  for (const step of ["r2 bucket create demo-platform-public", "d1 migrations apply", "deploy --config", "secret put"]) {
    it(`completes on the next run after "${step}" failed`, async () => {
      const account = fakeAccount({ failOnce: step });
      const first = harness(account);
      expect(await first.run("--yes")).toBe(1);
      expect(text(first.err)).toContain("run the same command again");
      expect(codeIn(first.out)).toBeNull();
      const second = harness(account, { root: first.root });
      expect(await second.run("--yes")).toBe(0);
      expect(account.databases).toHaveLength(1);
      expect(account.buckets.sort()).toEqual(["demo-platform-drafts", "demo-platform-public"]);
      expect(account.pendingMigrations).toBe(false);
      expect(account.workers.has("demo-platform")).toBe(true);
      expect(account.secrets.get("SETUP_CODE")).toBe(codeIn(second.out));
      expect(shown(second.calls)).not.toContain("d1 create demo-platform");
    });
  }
});

describe("not signed in", () => {
  it("stops before anything else and says exactly what to run", async () => {
    const h = harness(fakeAccount({ signedIn: false }));
    expect(await h.run()).toBe(1);
    expect(shown(h.calls)).toEqual(["whoami --json"]);
    expect(h.asked).toEqual([]);
    expect(text(h.err)).toContain("npx wrangler login");
    expect(readdirSync(h.root)).not.toContain(DEPLOY_CONFIG);
  });

  it("status and update stop too", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    account.signedIn = false;
    for (const mode of ["status", "update"]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(mode)).toBe(1);
      expect(shown(h.calls)).toEqual(["whoami --json"]);
    }
  });
});

describe("prerequisites", () => {
  it("stops on an old Node or a missing Wrangler, before calling Wrangler", async () => {
    const old = harness(fakeAccount());
    old.io.nodeVersion = "v22.11.0";
    expect(await old.run()).toBe(1);
    expect(text(old.err)).toContain("Node 24 or later");
    const none = harness(fakeAccount());
    none.io.hasWrangler = () => false;
    expect(await none.run()).toBe(1);
    expect(text(none.err)).toContain("npm ci");
    expect(old.calls.length + none.calls.length).toBe(0);
  });

  it("without a terminal it asks for --yes instead of going ahead", async () => {
    const h = harness(fakeAccount(), { tty: false });
    expect(await h.run()).toBe(1);
    expect(text(h.err)).toContain("--yes");
    expect(changing(h.calls)).toEqual([]);
  });
});

describe("answers are checked", () => {
  it("refuses a domain that is not a plain host name, with a clear message", () => {
    for (const bad of ["https://tours.example.com", "tours.example.com/setup", "tours.example.com:8443", "*.example.com", "203.0.113.10", "localhost", "tours_example.com", "-tours.example.com", "demo.example-account.workers.dev"]) {
      const r = checkDomain(bad);
      expect("error" in r, bad).toBe(true);
      if ("error" in r) expect(r.error, bad).toMatch(/tours\.example\.com|workers\.dev/);
    }
    expect(checkDomain(" Tours.Example.com. ")).toEqual({ host: "tours.example.com" });
  });

  it("asks again after a bad domain, and stops with the message on a bad --domain", async () => {
    const asked = harness(fakeAccount(), { answers: ["", "2", "https://tours.example.com/", "tours.example.com", "y", "tours.example.com", ""] });
    expect(await asked.run()).toBe(0);
    expect(text(asked.err)).toContain("without https:// in front");
    expect(readInstall(asked.root)!.domain).toBe("tours.example.com");
    const flag = harness(fakeAccount());
    expect(await flag.run("--yes", "--domain", "https://tours.example.com")).toBe(1);
    expect(text(flag.err)).toContain("without https:// in front");
    expect(changing(flag.calls)).toEqual([]);
  });

  it("refuses a name that cannot name the Worker, database and buckets", async () => {
    for (const bad of ["Demo", "de", "demo_platform", "-demo", "demo-", "a".repeat(57)]) expect(checkName(bad), bad).not.toBeNull();
    expect(checkName("demo-platform")).toBeNull();
    const h = harness(fakeAccount());
    expect(await h.run("--yes", "--name", "Demo Platform")).toBe(1);
    expect(changing(h.calls)).toEqual([]);
  });

  it("parses modes and options, and refuses unknown ones", () => {
    expect(parseArgs([])).toMatchObject({ command: "setup", dryRun: false });
    expect(parseArgs(["status"])).toMatchObject({ command: "status" });
    expect(parseArgs(["update", "--dry-run"])).toMatchObject({ command: "update", dryRun: true });
    expect(parseArgs(["--domain=tours.example.com"])).toMatchObject({ domain: "tours.example.com" });
    for (const bad of [["delete"], ["--force"], ["--domain"], ["--domain", "a", "--no-domain"], ["status", "update"], ["status", "--new-setup-code"]]) expect(parseArgs(bad), bad.join(" ")).toHaveProperty("error");
  });
});

describe("status", () => {
  it("only reads", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const h = harness(account, { root: first.root });
    expect(await h.run("status")).toBe(0);
    expect(changing(h.calls)).toEqual([]);
    const out = text(h.out);
    expect(out).toContain("Setup code: set");
    expect(out).toContain("Migrations: all applied");
  });
});

describe("update", () => {
  it("applies new migrations, then deploys, and never touches the setup code", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    account.pendingMigrations = true;
    const h = harness(account, { root: first.root });
    expect(await h.run("update")).toBe(0);
    expect(changing(h.calls)).toEqual([`d1 migrations apply DB --remote --config ${DEPLOY_CONFIG}`, `deploy --config ${DEPLOY_CONFIG}`]);
  });

  it("refuses to run in a checkout that is not set up", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("update")).toBe(1);
    expect(text(h.err)).toContain("npm run setup:cloudflare");
    expect(h.calls).toEqual([]);
  });
});

describe("Wrangler's errors", () => {
  it("are shown without colour codes or generic lines, with a next step when R2 is not enabled", async () => {
    const r = {
      code: 1,
      stdout: "",
      stderr:
        "\u001b[31mX [ERROR]\u001b[0m A request to the Cloudflare API (/accounts/<id>/r2/buckets) failed.\n\n  Please enable R2 through the Cloudflare Dashboard. [code: 10042]\n\n  If you think this is a bug, please open an issue.\n🪵  Logs were written to \"x.log\"\n",
    };
    const lines = wranglerError(r);
    expect(lines.join("\n")).not.toMatch(/\u001b|bug|Logs were written/);
    expect(lines).toContain("Please enable R2 through the Cloudflare Dashboard. [code: 10042]");
    expect(lines.at(-1)).toMatch(/R2 is not enabled on this account yet/);
    const h = harness(fakeAccount({ failOnce: "r2 bucket list" }));
    expect(await h.run("--yes")).toBe(1);
    expect(changing(h.calls)).toEqual([]);
  });
});

/** Calls that create, attach, deploy or store something: none may happen before a gate is passed. */
const noChange = (calls: Call[]) => expect(changing(calls)).toEqual([]);

describe("a new own address (it replaces what that hostname has)", () => {
  it("stops with --yes alone, before anything is created or deployed", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("--yes", "--domain", "www.example.com")).toBe(1);
    expect(text(h.out)).toMatch(/WILL be pointed at this platform/);
    expect(text(h.err)).toContain("--replace-existing-domain; --yes is not enough");
    noChange(h.calls);
    expect(readdirSync(h.root)).not.toContain(DEPLOY_CONFIG);
  });

  it("stops without a terminal, and when the hostname typed at the prompt does not match", async () => {
    const none = harness(fakeAccount(), { tty: false });
    expect(await none.run("--domain", "www.example.com")).toBe(1);
    noChange(none.calls);
    const typo = harness(fakeAccount(), { answers: ["", "www.exampel.com"] });
    expect(await typo.run("--domain", "www.example.com")).toBe(1);
    noChange(typo.calls);
  });

  it("goes on with --replace-existing-domain, or with the hostname typed", async () => {
    const flag = harness(fakeAccount());
    expect(await flag.run("--yes", "--domain", "www.example.com", "--replace-existing-domain")).toBe(0);
    expect(readInstall(flag.root)!.domain).toBe("www.example.com");
    const typed = harness(fakeAccount(), { answers: ["", "www.example.com", ""] });
    expect(await typed.run("--domain", "www.example.com")).toBe(0);
  });

  it("asks again when the address changes, but not on a re-run with the same address", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(0);
    const same = harness(account, { root: first.root });
    expect(await same.run("--yes")).toBe(0);
    const other = harness(account, { root: first.root });
    expect(await other.run("--yes", "--domain", "www.example.com")).toBe(1);
    noChange(other.calls);
    expect(readInstall(first.root)!.domain).toBe("tours.example.com");
  });

  it("a dry run says the flag would be needed and changes nothing", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("--dry-run", "--domain", "www.example.com")).toBe(0);
    expect(text(h.out)).toContain("A real run would need --replace-existing-domain");
    noChange(h.calls);
  });
});

describe("a domain that cannot be attached", () => {
  it("is taken out of the settings again, so the next run completes, and says what to do", async () => {
    const account = fakeAccount({ unattachable: new Set(["tours.example.com"]) });
    const first = harness(account);
    expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(1);
    const err = text(first.err);
    expect(err).toContain("npm run setup:cloudflare -- --no-domain");
    expect(err).toContain("taken out of wrangler.deploy.jsonc again");
    expect(readInstall(first.root)!.domain).toBeNull();
    expect(account.secrets.has("SETUP_CODE")).toBe(false);
    const again = harness(account, { root: first.root });
    expect(await again.run("--yes")).toBe(0);
    expect(account.secrets.get("SETUP_CODE")).toBe(codeIn(again.out));
  });
});

describe("same-named things in a checkout that has not installed before", () => {
  const cases: [string, Partial<Account>][] = [
    ["a database", { databases: [{ name: "demo-platform", uuid: DB_ID }] }],
    ["a bucket", { buckets: ["demo-platform-public"] }],
    ["a Worker", { workers: new Set(["demo-platform"]) }],
  ];
  for (const [what, over] of cases) {
    it(`${what}: lists it and stops with --yes alone, before any change`, async () => {
      const h = harness(fakeAccount(over));
      expect(await h.run("--yes")).toBe(1);
      expect(text(h.out)).toContain("already exist on this account, but this checkout has not set them up");
      expect(text(h.err)).toContain("--adopt-existing; --yes is not enough");
      noChange(h.calls);
      expect(readdirSync(h.root)).not.toContain(DEPLOY_CONFIG);
    });
  }

  it("a second checkout with the default name cannot take over the first install", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const second = harness(account); // a fresh checkout
    expect(await second.run("--yes")).toBe(1);
    noChange(second.calls);
    const named = harness(account);
    expect(await named.run("--yes", "--name", "tours-two")).toBe(0);
  });

  it("goes on with the name typed, and keeps the code the Worker has", async () => {
    const account = fakeAccount({ workers: new Set(["demo-platform"]), secrets: new Map([["SETUP_CODE", "old"]]) });
    const h = harness(account, { answers: ["", "", "demo-platform", ""] });
    expect(await h.run()).toBe(0);
    expect(account.secrets.get("SETUP_CODE")).toBe("old");
    expect(codeIn(h.out)).toBeNull();
  });
});

describe("the account", () => {
  it("is named in the plan, with no email address or account id", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("--yes")).toBe(0);
    const out = text(h.out);
    expect(out).toContain("Account: (email hidden)'s Account");
    expect(out).not.toContain("owner@example.com");
    expect(out).not.toContain("0123456789abcdef0123456789abcdef");
  });

  it("with several accounts, stops before anything else and explains CLOUDFLARE_ACCOUNT_ID", async () => {
    const accounts = [
      { id: "a".repeat(32), name: "Acme Tours" },
      { id: "b".repeat(32), name: "Side project" },
    ];
    const h = harness(fakeAccount({ accounts }));
    expect(await h.run("--yes")).toBe(1);
    expect(text(h.err)).toContain("CLOUDFLARE_ACCOUNT_ID");
    expect(text(h.err)).toContain("Side project");
    expect(shown(h.calls)).toEqual(["whoami --json"]);
    const chosen = harness(fakeAccount({ accounts }), { env: { CLOUDFLARE_ACCOUNT_ID: "b".repeat(32) } });
    expect(await chosen.run("--yes")).toBe(0);
    expect(text(chosen.out)).toContain("Account: Side project");
    const wrong = harness(fakeAccount({ accounts }), { env: { CLOUDFLARE_ACCOUNT_ID: "c".repeat(32) } });
    expect(await wrong.run("--yes")).toBe(1);
    expect(shown(wrong.calls)).toEqual(["whoami --json"]);
  });
});

describe("--new-setup-code on an install that had a code", () => {
  it("says the code does nothing if setup was already finished", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    expect(text(first.out)).toContain("Open the setup wizard and enter this setup code");
    const again = harness(account, { root: first.root });
    expect(await again.run("--yes", "--new-setup-code")).toBe(0);
    const out = text(again.out);
    expect(out).not.toContain("Open the setup wizard and enter this setup code");
    expect(out).toContain("If setup was already finished, the wizard stays closed and this code opens nothing");
    expect(out).toContain("The token was lost");
  });
});

describe("a hand-edited wrangler.deploy.jsonc", () => {
  const cases: [string, string, string][] = [
    ["a bad name", '"name": "demo-platform"', '"name": "Demo Platform"'],
    ["a domain that is not a plain host name", '"pattern": "tours.example.com"', '"pattern": "https://tours.example.com/"'],
    ["a domain in capitals", '"pattern": "tours.example.com"', '"pattern": "Tours.example.com"'],
  ];
  for (const [label, from, to] of cases) {
    it(`with ${label} stops every mode before any change`, async () => {
      const account = fakeAccount();
      const first = harness(account);
      expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(0);
      const path = join(first.root, DEPLOY_CONFIG);
      const before = readFileSync(path, "utf8");
      expect(before).toContain(from);
      writeFileSync(path, before.replace(from, to));
      for (const argv of [["--yes"], ["update", "--yes"], ["status"]]) {
        const h = harness(account, { root: first.root });
        expect(await h.run(...argv), argv.join(" ")).toBe(1);
        expect(text(h.err)).toContain(DEPLOY_CONFIG);
        noChange(h.calls);
      }
    });
  }
});

describe("an address confirmed in a run that stopped before its deploy", () => {
  it("is still taken back out when a later run's deploy fails on it, and the run after completes", async () => {
    // A new account with R2 off and a domain that is not active yet.
    const account = fakeAccount({ unattachable: new Set(["tours.example.com"]), failOnce: "r2 bucket create" });
    const first = harness(account);
    expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(1);
    expect(readInstall(first.root)).toMatchObject({ domain: "tours.example.com", pending: { previous: null } });
    expect(changing(first.calls)).not.toContain(`deploy --config ${DEPLOY_CONFIG}`);

    // R2 is on now; the domain still is not. No second confirmation is asked for.
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes")).toBe(1);
    expect(text(second.err)).not.toContain("--replace-existing-domain; --yes is not enough");
    expect(text(second.err)).toContain("Cloudflare would not attach tours.example.com");
    expect(readInstall(first.root)!.domain).toBeNull();
    expect(account.secrets.has("SETUP_CODE")).toBe(false);

    const third = harness(account, { root: first.root });
    expect(await third.run("--yes")).toBe(0);
    expect(account.secrets.get("SETUP_CODE")).toBe(codeIn(third.out));
  });

  it("goes back to the address attached before, not to none", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(0);
    account.unattachable.add("www.example.com");
    account.failOnce = "d1 migrations list"; // the run stops before its deploy
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes", "--domain", "www.example.com", "--replace-existing-domain")).toBe(1);
    expect(readInstall(first.root)).toMatchObject({ domain: "www.example.com", pending: { previous: "tours.example.com" } });
    const third = harness(account, { root: first.root });
    expect(await third.run("--yes")).toBe(1);
    expect(readInstall(first.root)).toEqual({ name: "demo-platform", domain: "tours.example.com", databaseId: DB_ID, publicImageBase: "" });
  });
});

describe("a deploy that fails for another reason", () => {
  it("keeps a new address confirmed but not attached, shows the real error, and the next run attaches it", async () => {
    const account = fakeAccount({ failOnce: "deploy --config" });
    const first = harness(account);
    expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(1);
    const err = text(first.err);
    expect(err).toContain("A request to the Cloudflare API failed (simulated).");
    expect(err).toContain("stays in wrangler.deploy.jsonc, confirmed but not attached yet");
    expect(err).not.toContain("Cloudflare would not attach");
    expect(readInstall(first.root)).toMatchObject({ domain: "tours.example.com", pending: { previous: null } });
    const second = harness(account, { root: first.root });
    expect(await second.run("--yes")).toBe(0);
    expect(readInstall(first.root)).toEqual({ name: "demo-platform", domain: "tours.example.com", databaseId: DB_ID, publicImageBase: "" });
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).not.toContain("not attached yet");
  });

  it("is told apart from a failure to attach the custom domain by Wrangler's own wording", () => {
    const r = (stderr: string) => ({ code: 1, stdout: "", stderr });
    expect(isCustomDomainFailure(r("X [ERROR] A request to the Cloudflare API (/accounts/abc/workers/scripts/demo-platform/domains/records) failed.\n  some API message [code: 100117]"))).toBe(true);
    expect(isCustomDomainFailure(r('X [ERROR] Publishing to Custom Domain "tours.example.com" was skipped, fix conflict and try again'))).toBe(true);
    expect(isCustomDomainFailure(r("X [ERROR] You can either deploy your worker to one or more routes by specifying them in your wrangler.deploy.jsonc file, or register a workers.dev subdomain here:"))).toBe(false);
    expect(isCustomDomainFailure(r("X [ERROR] A request to the Cloudflare API (/accounts/abc/workers/scripts/demo-platform) failed.\n  fetch failed"))).toBe(false);
    expect(isCustomDomainFailure(r("X [ERROR] Build failed with 1 error"))).toBe(false);
  });
});

describe("an account_id in the Wrangler configuration", () => {
  const accounts = [
    { id: "a".repeat(32), name: "Acme Tours" },
    { id: "b".repeat(32), name: "Side project" },
  ];
  function withAccountId(root: string, file: string, id: string) {
    const path = join(root, file);
    writeFileSync(path, readFileSync(path, "utf8").replace('"name": "demo-platform",', `"name": "demo-platform",\n  "account_id": "${id}",`));
  }

  it("is the account the plan names, since Wrangler prefers it", async () => {
    const root = checkout();
    withAccountId(root, "wrangler.jsonc", "b".repeat(32));
    const h = harness(fakeAccount({ accounts }), { root });
    expect(await h.run("--yes")).toBe(0);
    expect(text(h.out)).toContain("Account: Side project");
    expect(text(h.out)).toContain("account_id in wrangler.jsonc");
  });

  it("stops before anything else when it disagrees with CLOUDFLARE_ACCOUNT_ID, or names an account the login cannot use", async () => {
    const root = checkout();
    withAccountId(root, "wrangler.jsonc", "b".repeat(32));
    const clash = harness(fakeAccount({ accounts }), { root, env: { CLOUDFLARE_ACCOUNT_ID: "a".repeat(32) } });
    expect(await clash.run("--yes")).toBe(1);
    expect(text(clash.err)).toContain("Wrangler would use the one in the file");
    expect(shown(clash.calls)).toEqual(["whoami --json"]);
    const other = checkout();
    withAccountId(other, "wrangler.jsonc", "c".repeat(32));
    const unknown = harness(fakeAccount({ accounts }), { root: other });
    expect(await unknown.run("--yes")).toBe(1);
    expect(text(unknown.err)).toContain("account this login cannot use");
    expect(shown(unknown.calls)).toEqual(["whoami --json"]);
  });

  it("set by hand in wrangler.deploy.jsonc only, stops every mode before any change", async () => {
    const account = fakeAccount({ accounts: [accounts[0]] });
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    withAccountId(first.root, DEPLOY_CONFIG, "a".repeat(32));
    for (const argv of [["--yes"], ["update", "--yes"], ["status"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(1);
      expect(text(h.err)).toContain("account_id differs between wrangler.jsonc and wrangler.deploy.jsonc");
      noChange(h.calls);
    }
  });
});

describe("the two address settings (TOURS_HOST and APP_HOST)", () => {
  const VARS = { PUBLIC_IMAGE_BASE: "", TOURS_HOST: "", APP_HOST: "" };
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));

  it("wrangler.jsonc carries both empty, so a plain deploy serves one address", () => {
    const base = JSON.parse(stripJsonComments(readFileSync(join(REPO, "wrangler.jsonc"), "utf8")));
    expect(base.vars).toEqual(VARS);
  });

  it("the install's Wrangler file carries TOURS_HOST and APP_HOST empty", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("--yes")).toBe(0);
    expect(deployed(h.root).vars).toEqual(VARS);
    expect(readInstall(h.root)).toEqual({ name: "demo-platform", domain: null, databaseId: DB_ID, publicImageBase: "" });
  });

  it("still has at most one custom domain", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(0);
    const config = deployed(h.root);
    expect(config.routes).toEqual([{ pattern: "tours.example.com", custom_domain: true }]);
    expect(config.vars).toEqual(VARS);
    // A second address is not an option of the guided setup yet.
    expect(parseArgs(["--app-domain", "app.example.com"])).toHaveProperty("error");
    expect(parseArgs(["--app-domain=app.example.com"])).toHaveProperty("error");
  });

  /** An install with an own address whose file then gets these two values written in by hand, as JSON text. */
  async function installWith(tours: string, app: string) {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes", "--domain", "tours.example.com", "--replace-existing-domain")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    const before = readFileSync(path, "utf8");
    expect(before).toContain('"TOURS_HOST": ""');
    expect(before).toContain('"APP_HOST": ""');
    writeFileSync(path, before.replace('"PUBLIC_IMAGE_BASE": ""', '"PUBLIC_IMAGE_BASE": "https://images.example.com"').replace('"TOURS_HOST": ""', `"TOURS_HOST": ${tours}`).replace('"APP_HOST": ""', `"APP_HOST": ${app}`));
    return { account, root: first.root };
  }

  it("update keeps a hand-set pair, and so does running setup again", async () => {
    const { account, root } = await installWith('"tours.example.com"', '"app.example.com"');
    const kept = { PUBLIC_IMAGE_BASE: "https://images.example.com", TOURS_HOST: "tours.example.com", APP_HOST: "app.example.com" };
    for (const argv of [["update", "--yes"], ["--yes"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      expect(deployed(root).vars, argv.join(" ")).toEqual(kept);
      expect(deployed(root).routes).toEqual([{ pattern: "tours.example.com", custom_domain: true }]);
    }
    const status = harness(account, { root });
    expect(await status.run("status")).toBe(0);
    expect(deployed(root).vars).toEqual(kept);
  });

  it("update keeps a hand-set STORAGE_ALLOWANCE_BYTES, and so does running setup again", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    expect(readFileSync(path, "utf8")).not.toContain('"STORAGE_ALLOWANCE_BYTES":');
    // Written in by hand; a value this command never checks or prints.
    for (const [written, value] of [['"1073741824"', "1073741824"], ['"made-up-number"', "made-up-number"], ["0", 0]] as [string, unknown][]) {
      writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""(,\s*"STORAGE_ALLOWANCE_BYTES": [^\n,}]+)?/, `"APP_HOST": "", "STORAGE_ALLOWANCE_BYTES": ${written}`));
      const kept = { ...VARS, STORAGE_ALLOWANCE_BYTES: value };
      expect(deployed(first.root).vars).toEqual(kept);
      for (const argv of [["update", "--yes"], ["--yes"], ["status"], ["update", "--yes"]]) {
        const h = harness(account, { root: first.root });
        expect(await h.run(...argv), argv.join(" ")).toBe(0);
        expect(deployed(first.root).vars, argv.join(" ")).toEqual(kept);
        expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
      }
      expect(readInstall(first.root)).toEqual({ name: "demo-platform", domain: null, databaseId: DB_ID, publicImageBase: "", keptVars: { STORAGE_ALLOWANCE_BYTES: value } });
    }
    // The file's own first lines say it is kept.
    expect(readFileSync(path, "utf8").split("\n").slice(0, 4).join(" ")).toContain(KEPT_HEADER);
  });

  it("update keeps a hand-set SITE_HOST, alone and beside a storage allowance", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    // wrangler.jsonc does not carry the var, so a new install's file has none.
    expect(readFileSync(path, "utf8")).not.toContain('"SITE_HOST":');
    // Written in by hand; a value this command never checks or prints.
    const hand: [string, Record<string, unknown>][] = [
      ['"SITE_HOST": "tours.example.com"', { SITE_HOST: "tours.example.com" }],
      ['"SITE_HOST": "https://made-up.example.com/"', { SITE_HOST: "https://made-up.example.com/" }],
      ['"STORAGE_ALLOWANCE_BYTES": "1073741824", "SITE_HOST": "tours.example.com"', { STORAGE_ALLOWANCE_BYTES: "1073741824", SITE_HOST: "tours.example.com" }],
    ];
    for (const [written, values] of hand) {
      writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""(,\s*"(?:SITE_HOST|STORAGE_ALLOWANCE_BYTES)": [^\n,}]+)*/, `"APP_HOST": "", ${written}`));
      const kept = { ...VARS, ...values };
      expect(deployed(first.root).vars, written).toEqual(kept);
      for (const argv of [["update", "--yes"], ["--yes"], ["status"], ["update", "--yes"]]) {
        const h = harness(account, { root: first.root });
        expect(await h.run(...argv), argv.join(" ")).toBe(0);
        expect(deployed(first.root).vars, argv.join(" ")).toEqual(kept);
        expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
      }
      expect(readInstall(first.root)?.keptVars, written).toEqual(values);
    }
    // The file's own first lines say it is kept.
    expect(readFileSync(path, "utf8").split("\n").slice(0, 4).join(" ")).toContain(KEPT_HEADER);
  });

  it("update keeps a hand-set INVITE_CONTACT, DOWNLOAD_URL or HOME_URL, alone and beside the other kept vars", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    // wrangler.jsonc does not carry the var, so a new install's file has none.
    expect(readFileSync(path, "utf8")).not.toContain('"INVITE_CONTACT":');
    // Written in by hand; a value this command never checks or prints.
    const hand: [string, Record<string, unknown>][] = [
      ['"INVITE_CONTACT": "hello@example.com"', { INVITE_CONTACT: "hello@example.com" }],
      ['"INVITE_CONTACT": "https://made-up.example.com/invite"', { INVITE_CONTACT: "https://made-up.example.com/invite" }],
      [
        '"STORAGE_ALLOWANCE_BYTES": "1073741824", "SITE_HOST": "tours.example.com", "INVITE_CONTACT": "hello@example.com"',
        { STORAGE_ALLOWANCE_BYTES: "1073741824", SITE_HOST: "tours.example.com", INVITE_CONTACT: "hello@example.com" },
      ],
      ['"DOWNLOAD_URL": "https://made-up.example.com/download"', { DOWNLOAD_URL: "https://made-up.example.com/download" }],
      [
        '"INVITE_CONTACT": "hello@example.com", "DOWNLOAD_URL": "https://made-up.example.com/download"',
        { INVITE_CONTACT: "hello@example.com", DOWNLOAD_URL: "https://made-up.example.com/download" },
      ],
      [
        '"SESSION_MAX_DAYS": "30", "CONNECTION_IDLE_DAYS": "off", "CONNECTION_MAX_DAYS": "365"',
        { SESSION_MAX_DAYS: "30", CONNECTION_IDLE_DAYS: "off", CONNECTION_MAX_DAYS: "365" },
      ],
      ['"HOME_URL": "https://made-up.example.com/"', { HOME_URL: "https://made-up.example.com/" }],
      [
        '"DOWNLOAD_URL": "https://made-up.example.com/download", "HOME_URL": "https://made-up.example.com/"',
        { DOWNLOAD_URL: "https://made-up.example.com/download", HOME_URL: "https://made-up.example.com/" },
      ],
    ];
    for (const [written, values] of hand) {
      writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""(,\s*"(?:SITE_HOST|STORAGE_ALLOWANCE_BYTES|INVITE_CONTACT|DOWNLOAD_URL|SESSION_MAX_DAYS|CONNECTION_IDLE_DAYS|CONNECTION_MAX_DAYS|HOME_URL)": [^\n,}]+)*/, `"APP_HOST": "", ${written}`));
      const kept = { ...VARS, ...values };
      expect(deployed(first.root).vars, written).toEqual(kept);
      for (const argv of [["update", "--yes"], ["--yes"], ["status"], ["update", "--yes"]]) {
        const h = harness(account, { root: first.root });
        expect(await h.run(...argv), argv.join(" ")).toBe(0);
        expect(deployed(first.root).vars, argv.join(" ")).toEqual(kept);
        expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
      }
      expect(readInstall(first.root)?.keptVars, written).toEqual(values);
    }
    // The file's own first lines say it is kept.
    expect(readFileSync(path, "utf8").split("\n").slice(0, 4).join(" ")).toContain(KEPT_HEADER);
  });

  it("update keeps a hand-set IMG_HOST beside the two addresses", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    // wrangler.jsonc does not carry the var, so a new install's file has none.
    expect(readFileSync(path, "utf8")).not.toContain('"IMG_HOST":');
    const before = readFileSync(path, "utf8");
    writeFileSync(path, before.replace('"TOURS_HOST": ""', '"TOURS_HOST": "tours.example.com"').replace('"APP_HOST": ""', '"APP_HOST": "app.example.com", "IMG_HOST": "made-up-img.example.com"'));
    const kept = { ...VARS, TOURS_HOST: "tours.example.com", APP_HOST: "app.example.com", IMG_HOST: "made-up-img.example.com" };
    expect(deployed(first.root).vars).toEqual(kept);
    for (const argv of [["update", "--yes"], ["--yes"], ["status"], ["update", "--yes"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      expect(deployed(first.root).vars, argv.join(" ")).toEqual(kept);
      expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
    }
    expect(readInstall(first.root)?.keptVars).toEqual({ IMG_HOST: "made-up-img.example.com" });
    expect(readFileSync(path, "utf8").split("\n").slice(0, 4).join(" ")).toContain(KEPT_HEADER);
  });

  it("update keeps both empty when they were empty", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const before = readFileSync(join(first.root, DEPLOY_CONFIG), "utf8");
    const up = harness(account, { root: first.root });
    expect(await up.run("update", "--yes")).toBe(0);
    expect(deployed(first.root).vars).toEqual(VARS);
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).toBe(before);
  });

  const AS_IT_IS: [string, string, string, unknown, unknown][] = [
    ["a half-set pair", '"made-up-tours.example.com"', '""', "made-up-tours.example.com", ""],
    ["a value that is not a host name", '"https://made-up-tours.example.com/"', '"app.example.com"', "https://made-up-tours.example.com/", "app.example.com"],
    ["the same name twice", '"made-up.example.com"', '"Made-Up.example.com:8443"', "made-up.example.com", "Made-Up.example.com:8443"],
    ["a value that is not text", "42", '"app.example.com"', 42, "app.example.com"],
  ];
  for (const [label, tours, app, toursValue, appValue] of AS_IT_IS) {
    it(`update keeps ${label} as it is, for the Worker to report, and prints none of it`, async () => {
      const { account, root } = await installWith(tours, app);
      for (const argv of [["update", "--yes"], ["--yes"], ["status"]]) {
        const h = harness(account, { root });
        expect(await h.run(...argv), argv.join(" ")).toBe(0);
        expect(deployed(root).vars, argv.join(" ")).toEqual({ PUBLIC_IMAGE_BASE: "https://images.example.com", TOURS_HOST: toursValue, APP_HOST: appValue });
        const printed = (text(h.out) + text(h.err)).toLowerCase();
        expect(printed, argv.join(" ")).not.toContain("made-up");
        expect(codeIn(h.out), argv.join(" ")).toBeNull();
      }
    });
  }
});

describe("the mail vars of a Worker install", () => {
  it("update keeps the mail vars written by hand, and never a password written as a var", () => {
    const root = mkdtempSync(join(tmpdir(), "setup-mail-"));
    try {
      const mailVars = { MAIL_MODE: "smtp", MAIL_FROM: "no-reply@example.test", SMTP_HOST: "mail.example.test", SMTP_PORT: "587", SMTP_USER: "no-reply@example.test", SMTP2_HOST: "backup.example.test", SMTP2_PORT: "465", SMTP2_USER: "backup@example.test" };
      const vars = { PUBLIC_IMAGE_BASE: "", TOURS_HOST: "", APP_HOST: "", ...mailVars, SMTP_PASSWORD: "made-up-password", SMTP2_PASSWORD: "made-up-second" };
      writeFileSync(join(root, DEPLOY_CONFIG), JSON.stringify({ name: "demo-platform", vars }));
      const install = readInstall(root);
      expect(install?.keptVars).toEqual(mailVars);
      expect(JSON.stringify(install)).not.toContain("made-up");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a mail password written as a var", () => {
  it("is warned about, by name only, on every run, and is not written back", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "SMTP_PASSWORD": "made-up-password", "SMTP2_PASSWORD": "made-up-second"`));
    for (const argv of [["status"], ["update", "--yes"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      for (const name of ["SMTP_PASSWORD", "SMTP2_PASSWORD"]) expect(said, argv.join(" ")).toContain(passwordVarLine(name, DEPLOY_CONFIG));
      expect(said).not.toContain("made-up");
    }
    // `update` wrote the file without them.
    expect(readFileSync(path, "utf8")).not.toContain("PASSWORD");
    // The warning promises only what every run does: it does not say this run leaves it out.
    expect(passwordVarLine("SMTP_PASSWORD", DEPLOY_CONFIG)).toContain("A run that writes the file (setup or update, without --dry-run) leaves it out of it.");
  });

  it("a password var in the checked-in wrangler.jsonc is warned about and never copied into the install's file", async () => {
    const account = fakeAccount();
    const first = harness(account);
    const template = join(first.root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "SMTP_PASSWORD": "made-up-password"`));
    expect(await first.run("--yes")).toBe(0);
    const said = text(first.out) + text(first.err);
    expect(said).toContain(passwordVarLine("SMTP_PASSWORD", "wrangler.jsonc"));
    expect(said).not.toContain("made-up");
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).not.toContain("PASSWORD");
    expect(JSON.parse(stripJsonComments(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8"))).vars).not.toHaveProperty("SMTP_PASSWORD");
  });
});

describe("the signing settings of uploads straight to storage (Plan 7a)", () => {
  const VARS = { PUBLIC_IMAGE_BASE: "", TOURS_HOST: "", APP_HOST: "" };
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));

  it("update keeps R2_ACCOUNT_ID and R2_PRIVATE_BUCKET written by hand, and never touches a secret", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    // wrangler.jsonc carries neither, so a new install's file has none, and nothing works differently without them.
    expect(readFileSync(path, "utf8")).not.toContain('"R2_');
    const values = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_PRIVATE_BUCKET: "made-up-drafts" };
    writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "R2_ACCOUNT_ID": "${values.R2_ACCOUNT_ID}", "R2_PRIVATE_BUCKET": "${values.R2_PRIVATE_BUCKET}"`));
    for (const argv of [["update", "--yes"], ["--yes"], ["status"], ["update", "--yes"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      expect(deployed(first.root).vars, argv.join(" ")).toEqual({ ...VARS, ...values });
      expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
      // The key pair is two secrets, which no run of the command puts, deletes or lists by value.
      for (const c of h.calls) expect(c.args.join(" "), argv.join(" ")).not.toMatch(/secret (?:put|delete) R2_/);
    }
    expect(readInstall(first.root)?.keptVars).toEqual(values);
    // The file's own first lines say they are kept.
    expect(readFileSync(path, "utf8").split("\n").slice(0, 4).join(" ")).toContain(KEPT_HEADER);
  });

  it("either half of the key pair written as a var is warned about, by name only, and not written back", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "R2_ACCESS_KEY_ID": "madeupkeyid0123456789", "R2_SECRET_ACCESS_KEY": "made-up-secret"`));
    expect(readInstall(first.root)?.keptVars).toBe(undefined);
    for (const argv of [["status"], ["update", "--yes"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      for (const name of ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) expect(said, argv.join(" ")).toContain(keyVarLine(name, DEPLOY_CONFIG));
      expect(said.toLowerCase()).not.toContain("made");
    }
    expect(readFileSync(path, "utf8")).not.toMatch(/"R2_(?:ACCESS_KEY_ID|SECRET_ACCESS_KEY)"/);
    expect(keyVarLine("R2_SECRET_ACCESS_KEY", DEPLOY_CONFIG)).toContain("npx wrangler secret put R2_SECRET_ACCESS_KEY --config wrangler.deploy.jsonc");
  });

  it("a key pair var in the checked-in wrangler.jsonc is warned about and never copied into the install's file", async () => {
    const account = fakeAccount();
    const first = harness(account);
    const template = join(first.root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "R2_SECRET_ACCESS_KEY": "made-up-secret"`));
    expect(await first.run("--yes")).toBe(0);
    const said = text(first.out) + text(first.err);
    expect(said).toContain(keyVarLine("R2_SECRET_ACCESS_KEY", "wrangler.jsonc"));
    expect(said).not.toContain("made-up");
    expect(deployed(first.root).vars).not.toHaveProperty("R2_SECRET_ACCESS_KEY");
  });
});

// Card A1: an update keeps every setting, binding and trigger the install's file has and the
// command does not own itself, read from the file and merged, never from a list of names.
describe("update keeps every setting it does not own", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  const BASE_VARS = { PUBLIC_IMAGE_BASE: "", TOURS_HOST: "", APP_HOST: "" };

  /** An install whose file then gets `edit` applied to its parsed form, written back as plain JSON. */
  async function installThenEdit(edit: (c: Record<string, any>) => void, setupArgs: string[] = ["--yes"]) {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run(...setupArgs)).toBe(0);
    const c = deployed(first.root);
    edit(c);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }

  it("keeps the vars the old list of names left out: the removal switch, the audit settings, the Stripe vars, and a name it has never heard of", async () => {
    const hand = {
      BILLING_REMOVAL: "on",
      AUDIT_KEEP_DAYS: "400",
      AUDIT_TRIM: "on",
      AUDIT_TRIM_ALLOW_DUE: "5000",
      STRIPE_PRICE_ID: "price_made_up_monthly",
      STRIPE_PUBLISHABLE_KEY: "pk_test_made_up",
      STRIPE_PRICE_ID_YEARLY: "price_made_up_yearly",
      STRIPE_PRICE_ID_PERSONAL: "price_made_up_personal",
      R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
      R2_PRIVATE_BUCKET: "made-up-private",
      A_SETTING_ADDED_LATER: "made-up-later",
      A_JSON_SETTING: { made: "up", n: 3 },
    };
    const { account, root } = await installThenEdit((c) => Object.assign(c.vars, hand));
    for (const argv of [["update", "--yes"], ["--yes"], ["status"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      expect(deployed(root).vars, argv.join(" ")).toEqual({ ...BASE_VARS, ...hand });
      expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made");
    }
  });

  it("keeps the schedule, extra bindings and other Wrangler settings the template does not have", async () => {
    const extras = {
      triggers: { crons: ["*/15 * * * *", "17 3 * * *"] },
      keep_vars: true,
      limits: { cpu_ms: 50 },
      kv_namespaces: [{ binding: "MADE_UP_KV", id: "abcdef0123456789abcdef0123456789" }],
    };
    const extraBucket = { binding: "PRIVATE", bucket_name: "made-up-private" };
    const extraDb = { binding: "MADE_UP_DB", database_name: "made-up-db", database_id: "99999999-8888-7777-6666-555555555555" };
    const { account, root } = await installThenEdit(
      (c) => {
        Object.assign(c, extras);
        c.r2_buckets.push(extraBucket);
        c.d1_databases.push(extraDb);
      },
      ["--yes", "--domain", "tours.example.com", "--replace-existing-domain"],
    );
    for (const argv of [["update", "--yes"], ["--yes"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const c = deployed(root);
      for (const [k, v] of Object.entries(extras)) if (k !== "triggers") expect(c[k], `${argv.join(" ")}: ${k}`).toEqual(v);
      // The install's crons are kept after the template's own, each once.
      expect(c.triggers, argv.join(" ")).toEqual({ crons: [...TEMPLATE_CRONS, ...extras.triggers.crons] });
      expect(c.r2_buckets, argv.join(" ")).toEqual([
        { binding: "DRAFTS", bucket_name: "demo-platform-drafts" },
        { binding: "PUB", bucket_name: "demo-platform-public" },
        extraBucket,
      ]);
      expect(c.d1_databases.map((d: { binding: string }) => d.binding), argv.join(" ")).toEqual(["DB", "MADE_UP_DB"]);
      expect(c.d1_databases[0].database_id).toBe(DB_ID);
      expect(c.d1_databases[1]).toEqual(extraDb);
      // What the command owns is still its own: the name, the address and workers.dev.
      expect(c.name).toBe("demo-platform");
      expect(c.routes).toEqual([{ pattern: "tours.example.com", custom_domain: true }]);
      expect(c.workers_dev).toBe(true);
      expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
    }
  });

  it("takes what the template owns from the new template, and keeps the install's own schedule beside a schedule the template brings", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.triggers = { crons: ["17 3 * * *", "*/15 * * * *"] };
      c.compatibility_date = "2000-01-01";
      c.main = "made-up/entry.ts";
    });
    // A later version of the template brings more crons beside its own, one shared with the install's.
    const template = join(root, "wrangler.jsonc");
    const later = [...TEMPLATE_CRONS, "*/15 * * * *", "0 * * * *"];
    writeFileSync(template, readFileSync(template, "utf8").replace(/"triggers": \{[^}]*\}/, `"triggers": { "crons": ${JSON.stringify(later)} }`));
    const base = JSON.parse(stripJsonComments(readFileSync(template, "utf8")));
    expect(base.triggers.crons).toEqual(later);
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    const c = deployed(root);
    // The template's crons in its order, then the install's others, each once.
    expect(c.triggers).toEqual({ crons: [...later, "17 3 * * *"] });
    expect(c.main).toBe(base.main);
    expect(c.compatibility_date).toBe(base.compatibility_date);
  });

  it("writes the same file on a second update", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.triggers = { crons: ["*/15 * * * *"] };
      c.vars.BILLING_REMOVAL = "on";
    });
    const h1 = harness(account, { root });
    expect(await h1.run("update", "--yes")).toBe(0);
    const once = readFileSync(join(root, DEPLOY_CONFIG), "utf8");
    const h2 = harness(account, { root });
    expect(await h2.run("update", "--yes")).toBe(0);
    expect(readFileSync(join(root, DEPLOY_CONFIG), "utf8")).toBe(once);
    expect(text(h2.out)).toContain(`${DEPLOY_CONFIG} is already up to date: skipped`);
  });

  it("a dry run of update leaves the file as it was", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.triggers = { crons: ["*/15 * * * *"] };
    });
    const before = readFileSync(join(root, DEPLOY_CONFIG), "utf8");
    const h = harness(account, { root });
    expect(await h.run("update", "--dry-run")).toBe(0);
    expect(readFileSync(join(root, DEPLOY_CONFIG), "utf8")).toBe(before);
    expect(changing(h.calls)).toEqual([]);
  });
});

describe("secrets in an update", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));

  it("an update never puts, deletes or reads a secret's value, and the account's secrets are as they were", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    for (const name of ["STRIPE_API_KEY", "STRIPE_WEBHOOK_SECRET", "SMTP_PASSWORD", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]) account.secrets.set(name, `made-up-${name}`);
    const before = new Map(account.secrets);
    account.pendingMigrations = true;
    const h = harness(account, { root: first.root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(account.secrets).toEqual(before);
    for (const c of h.calls) {
      expect(c.args[0], c.args.join(" ")).not.toBe("secret");
      expect(c.input, c.args.join(" ")).toBeUndefined();
    }
    expect(text(h.out) + text(h.err)).not.toContain("made-up");
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).not.toContain("made-up");
  });

  it("every secret name is warned about, by name only, when written as a var, and never written back", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    const c = deployed(first.root);
    for (const name of SECRET_NAMES) c.vars[name] = `made-up-${name.toLowerCase()}`;
    writeFileSync(path, JSON.stringify(c, null, 2));
    for (const argv of [["status"], ["update", "--yes"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      for (const name of SECRET_NAMES) expect(said, `${argv.join(" ")}: ${name}`).toContain(`WARNING: ${name} is written as a var in ${DEPLOY_CONFIG}`);
      expect(said.toLowerCase()).not.toContain("made-up");
    }
    for (const name of SECRET_NAMES) expect(deployed(first.root).vars, name).not.toHaveProperty(name);
    expect(readFileSync(path, "utf8")).not.toContain("made-up");
    expect(secretVarLine("STRIPE_API_KEY", DEPLOY_CONFIG)).toContain("npx wrangler secret put STRIPE_API_KEY --config wrangler.deploy.jsonc");
  });

  it("a secret written as a var in the checked-in wrangler.jsonc is never copied into the install's file", async () => {
    const account = fakeAccount();
    const first = harness(account);
    const template = join(first.root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "STRIPE_API_KEY": "made-up-key", "SETUP_CODE": "made-up-code"`));
    expect(await first.run("--yes")).toBe(0);
    const said = text(first.out) + text(first.err);
    expect(said).toContain(secretVarLine("STRIPE_API_KEY", "wrangler.jsonc"));
    expect(said).toContain(secretVarLine("SETUP_CODE", "wrangler.jsonc"));
    expect(said).not.toContain("made-up");
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).not.toContain("made-up");
  });
});


// Card A1, second round: an update never points a binding at different data, never loses an
// install's setting, and never keeps a secret quietly.
describe("update keeps the install's bindings as they are", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  const OTHER_DB = { binding: "MADE_UP_DB", database_name: "made-up-db", database_id: "99999999-8888-7777-6666-555555555555" };

  async function installThenEdit(edit: (c: Record<string, any>) => void, setupArgs: string[] = ["--yes"]) {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run(...setupArgs)).toBe(0);
    const c = deployed(first.root);
    edit(c);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }
  /** Adds `json` (text) right after the template's compatibility_date line. */
  function templateGains(root: string, json: string) {
    const template = join(root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"compatibility_date": "[^"]+",/, `$&\n  ${json},`));
  }

  it("reads the database id from the entry bound as DB, also when another D1 binding is listed first", async () => {
    const { account, root } = await installThenEdit((c) => c.d1_databases.unshift(OTHER_DB));
    expect(readInstall(root)?.databaseId).toBe(DB_ID);
    for (const argv of [["update", "--yes"], ["--yes"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const c = deployed(root);
      expect(c.d1_databases.find((d: any) => d.binding === "DB").database_id, argv.join(" ")).toBe(DB_ID);
      expect(c.d1_databases.find((d: any) => d.binding === "MADE_UP_DB"), argv.join(" ")).toEqual(OTHER_DB);
    }
  });

  it("stops, changing nothing, when d1_databases has no entry bound as DB", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.d1_databases = [OTHER_DB];
    });
    const before = readFileSync(join(root, DEPLOY_CONFIG), "utf8");
    for (const argv of [["update", "--yes"], ["--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(1);
      expect(text(h.err)).toContain(`${DEPLOY_CONFIG} has no D1 database bound as DB`);
      expect(text(h.err)).toContain("Nothing was changed.");
      expect(changing(h.calls)).toEqual([]);
      expect(readFileSync(join(root, DEPLOY_CONFIG), "utf8")).toBe(before);
    }
  });

  it("running setup again keeps the database id the install's file has, and creates no database", async () => {
    const { account, root } = await installThenEdit((c) => {
      const db = c.d1_databases.find((d: any) => d.binding === "DB");
      db.database_name = "made-up-other";
      db.database_id = OTHER_DB.database_id;
    });
    const h = harness(account, { root });
    expect(await h.run("--yes")).toBe(0);
    expect(changing(h.calls).filter((l) => l.startsWith("d1 create"))).toEqual([]);
    expect(deployed(root).d1_databases.find((d: any) => d.binding === "DB")).toMatchObject({ database_name: "made-up-other", database_id: OTHER_DB.database_id });
  });

  it("keeps DB, DRAFTS and PUB as the install's file has them: own bucket names, jurisdiction, migrations_table, preview ids", async () => {
    const { account, root } = await installThenEdit((c) => {
      Object.assign(c.d1_databases.find((d: any) => d.binding === "DB"), { migrations_table: "own_migrations", preview_database_id: "made-up-preview" });
      Object.assign(c.r2_buckets.find((r: any) => r.binding === "DRAFTS"), { bucket_name: "own-drafts-eu", jurisdiction: "eu" });
      Object.assign(c.r2_buckets.find((r: any) => r.binding === "PUB"), { bucket_name: "own-public", preview_bucket_name: "made-up-preview-public" });
    });
    for (const argv of [["update", "--yes"], ["--yes"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const c = deployed(root);
      expect(c.d1_databases.find((d: any) => d.binding === "DB"), argv.join(" ")).toEqual({ binding: "DB", database_name: "demo-platform", database_id: DB_ID, migrations_dir: "migrations", migrations_table: "own_migrations", preview_database_id: "made-up-preview" });
      expect(c.r2_buckets.find((r: any) => r.binding === "DRAFTS"), argv.join(" ")).toEqual({ binding: "DRAFTS", bucket_name: "own-drafts-eu", jurisdiction: "eu" });
      expect(c.r2_buckets.find((r: any) => r.binding === "PUB"), argv.join(" ")).toEqual({ binding: "PUB", bucket_name: "own-public", preview_bucket_name: "made-up-preview-public" });
      expect((text(h.out) + text(h.err)).toLowerCase(), argv.join(" ")).not.toContain("made-up");
    }
  });

  it("takes a field the template gains for DB only when the install's entry lacks it", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.d1_databases.find((d: any) => d.binding === "DB").migrations_dir = "made-up-dir";
    });
    const template = join(root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(`"migrations_dir": "migrations"`, `"migrations_dir": "migrations", "migrations_table": "template_table"`));
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(deployed(root).d1_databases.find((d: any) => d.binding === "DB")).toMatchObject({ migrations_dir: "made-up-dir", migrations_table: "template_table" });
  });

  it("a binding the template has with the name of one the install has in the same list: the install's wins, and a line names it", async () => {
    const own = { binding: "PRIVATE", bucket_name: "made-up-private" };
    const { account, root } = await installThenEdit((c) => {
      c.r2_buckets.push(own);
    });
    const template = join(root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(`{ "binding": "PUB", "bucket_name": "demo-platform-public" }`, `{ "binding": "PUB", "bucket_name": "demo-platform-public" },\n    { "binding": "PRIVATE", "bucket_name": "template-private" }`));
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    const c = deployed(root);
    expect(c.r2_buckets.filter((r: any) => r.binding === "PRIVATE")).toEqual([own]);
    const said = text(h.out) + text(h.err);
    expect(said).toContain("PRIVATE");
    expect(said).not.toContain("made-up");
    expect(said).not.toContain("template-private");
  });

  it("merges durable_objects, queues and migrations by name, binding, queue and tag, keeping the install's entries", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.durable_objects = { bindings: [{ name: "ROOMS", class_name: "MadeUpRooms" }, { name: "OWN", class_name: "MadeUpOwn" }] };
      c.queues = { producers: [{ binding: "JOBS", queue: "made-up-jobs" }], consumers: [{ queue: "made-up-jobs", max_batch_size: 5 }] };
      c.migrations = [{ tag: "v1", new_classes: ["MadeUpRooms"] }, { tag: "own-v2", new_classes: ["MadeUpOwn"] }];
    });
    templateGains(root, `"durable_objects": { "bindings": [{ "name": "ROOMS", "class_name": "TemplateRooms" }] }`);
    templateGains(root, `"queues": { "producers": [{ "binding": "JOBS", "queue": "template-jobs" }], "consumers": [] }`);
    templateGains(root, `"migrations": [{ "tag": "v1", "new_classes": ["TemplateRooms"] }]`);
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    const c = deployed(root);
    expect(c.durable_objects.bindings).toEqual([{ name: "ROOMS", class_name: "MadeUpRooms" }, { name: "OWN", class_name: "MadeUpOwn" }]);
    expect(c.queues).toEqual({ producers: [{ binding: "JOBS", queue: "made-up-jobs" }], consumers: [{ queue: "made-up-jobs", max_batch_size: 5 }] });
    expect(c.migrations).toEqual([{ tag: "v1", new_classes: ["MadeUpRooms"] }, { tag: "own-v2", new_classes: ["MadeUpOwn"] }]);
  });

  it("an empty list in the template drops none of the install's entries; entries without a binding and array vars are kept", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.kv_namespaces = [{ binding: "MADE_UP_KV", id: "made-up-id" }];
      c.r2_buckets.push({ bucket_name: "made-up-no-binding" });
      c.vars.MADE_UP_LIST = ["a", "b"];
    });
    templateGains(root, `"kv_namespaces": []`);
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    const c = deployed(root);
    expect(c.kv_namespaces).toEqual([{ binding: "MADE_UP_KV", id: "made-up-id" }]);
    expect(c.r2_buckets).toContainEqual({ bucket_name: "made-up-no-binding" });
    expect(c.vars.MADE_UP_LIST).toEqual(["a", "b"]);
  });

  it("keeps workers_dev as the install's file sets it", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.workers_dev = false;
    }, ["--yes", "--domain", "tours.example.com", "--replace-existing-domain"]);
    for (const argv of [["update", "--yes"], ["--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      expect(deployed(root).workers_dev, argv.join(" ")).toBe(false);
    }
  });

  it("lists each cron once, also when the install's own file has one twice", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.triggers = { crons: ["*/15 * * * *", "*/15 * * * *", "17 3 * * *"] };
    });
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(deployed(root).triggers).toEqual({ crons: [...TEMPLATE_CRONS, "*/15 * * * *", "17 3 * * *"] });
  });

  it("a first setup writes the template's schedule, and an install whose file has none gains it on update", async () => {
    expect(TEMPLATE_CRONS.length).toBeGreaterThan(0);
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    expect(deployed(first.root).triggers).toEqual({ crons: TEMPLATE_CRONS });
    const c = deployed(first.root);
    delete c.triggers;
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    const h = harness(account, { root: first.root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(deployed(first.root).triggers).toEqual({ crons: TEMPLATE_CRONS });
  });

  it("names the kept settings the template lacks on every run that writes or dry-runs, and warns of a build command", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.triggers = { crons: ["*/15 * * * *"] };
      c.limits = { cpu_ms: 50 };
      c.build = { command: "made-up-command" };
    });
    for (const argv of [["update", "--dry-run"], ["update", "--yes"], ["--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      expect(said, argv.join(" ")).toContain(`Kept from your ${DEPLOY_CONFIG}, not in wrangler.jsonc: limits, build.`);
      expect(said, argv.join(" ")).toContain(`WARNING: ${DEPLOY_CONFIG} has a "build" setting, kept as it is`);
      expect(said, argv.join(" ")).not.toContain("made-up");
    }
    expect(deployed(root).build).toEqual({ command: "made-up-command" });
    // The template has a schedule of its own, so triggers is merged (the install's cron kept), not named as kept.
    expect(deployed(root).triggers).toEqual({ crons: [...TEMPLATE_CRONS, "*/15 * * * *"] });
    const status = harness(account, { root });
    expect(await status.run("status")).toBe(0);
    expect(text(status.out)).not.toContain("Kept from your");
  });
});

describe("secrets, by any case and in every vars block", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  async function installThenEdit(edit: (c: Record<string, any>) => void) {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const c = deployed(first.root);
    edit(c);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }

  it("a secret written in another case, or under env.<name>.vars, is warned about by name and place and left out", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.vars.smtp_password = "made-up-password";
      c.env = { production: { vars: { STRIPE_API_KEY: "made-up-key", KEEP_ME: "x" } } };
    });
    for (const argv of [["status"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      expect(said, argv.join(" ")).toContain(`WARNING: SMTP_PASSWORD is written as a var in ${DEPLOY_CONFIG}, as smtp_password,`);
      expect(said, argv.join(" ")).toContain(`WARNING: STRIPE_API_KEY is written as a var in ${DEPLOY_CONFIG}, under env.production.vars,`);
      expect(said).not.toContain("made-up");
    }
    const c = deployed(root);
    expect(c.vars).not.toHaveProperty("smtp_password");
    expect(c.env).toEqual({ production: { vars: { KEEP_ME: "x" } } });
    expect(readFileSync(join(root, DEPLOY_CONFIG), "utf8")).not.toContain("made-up");
  });

  it("the same in the checked-in wrangler.jsonc: warned about and never copied", async () => {
    const account = fakeAccount();
    const first = harness(account);
    const template = join(first.root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "Stripe_Webhook_Secret": "made-up-whsec"`));
    expect(await first.run("--yes")).toBe(0);
    // An env block in the template needs one of the same name in the install's file (else the run stops).
    const path = join(first.root, DEPLOY_CONFIG);
    const c = JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
    c.env = { staging: { vars: {} } };
    writeFileSync(path, JSON.stringify(c, null, 2) + "\n");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"compatibility_date": "[^"]+",/, `$&\n  "env": { "staging": { "vars": { "r2_secret_access_key": "made-up-r2" } } },`));
    const again = harness(account, { root: first.root });
    expect(await again.run("update", "--yes")).toBe(0);
    const said = text(first.out) + text(first.err) + text(again.out) + text(again.err);
    expect(said).toContain("WARNING: STRIPE_WEBHOOK_SECRET is written as a var in wrangler.jsonc, as Stripe_Webhook_Secret,");
    expect(said).toContain("WARNING: R2_SECRET_ACCESS_KEY is written as a var in wrangler.jsonc, under env.staging.vars, as r2_secret_access_key,");
    expect(said).not.toContain("made-up");
    expect(readFileSync(join(first.root, DEPLOY_CONFIG), "utf8")).not.toContain("made-up");
  });

  it("a var whose name looks like a secret is kept, and every run warns of it by name", async () => {
    const { account, root } = await installThenEdit((c) => {
      Object.assign(c.vars, { MADE_UP_API_TOKEN: "made-up-token", STRIPE_PUBLISHABLE_KEY: "pk_test_made_up", R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_PRIVATE_BUCKET: "made-up-bucket" });
      c.env = { production: { vars: { db_password: "made-up-pw" } } };
    });
    for (const argv of [["status"], ["update", "--yes"], ["update", "--dry-run"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      expect(said, argv.join(" ")).toContain(looksSecretLine("MADE_UP_API_TOKEN", DEPLOY_CONFIG));
      expect(said, argv.join(" ")).toContain(looksSecretLine("db_password", `${DEPLOY_CONFIG}, under env.production.vars`));
      for (const allowed of ["STRIPE_PUBLISHABLE_KEY", "R2_ACCOUNT_ID", "R2_PRIVATE_BUCKET"]) expect(said, allowed).not.toContain(`WARNING: ${allowed}`);
      expect(said).not.toContain("made-up");
    }
    const c = deployed(root);
    expect(c.vars.MADE_UP_API_TOKEN).toBe("made-up-token");
    expect(c.env.production.vars.db_password).toBe("made-up-pw");
  });
});

describe("a wrangler.jsonc or install file that cannot be read", () => {
  it("a template that is not valid JSON stops with a fixed line that quotes none of it, before any change", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const template = join(first.root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "MADE_UP_KEY": zqxjvsecretvalue`));
    for (const argv of [["update", "--yes"], ["--yes"], ["update", "--dry-run"]]) {
      const h = harness(account, { root: first.root });
      expect(await h.run(...argv), argv.join(" ")).toBe(1);
      const said = text(h.out) + text(h.err);
      expect(said).toContain("ERROR: wrangler.jsonc is not valid JSON with comments.");
      expect(said).toContain("Nothing was changed.");
      expect(said).not.toContain("zqxjv");
      expect(said).not.toContain("MADE_UP_KEY");
      expect(changing(h.calls)).toEqual([]);
    }
    // A fresh checkout fails the same way, before it creates anything.
    const fresh = harness(fakeAccount());
    const t2 = join(fresh.root, "wrangler.jsonc");
    writeFileSync(t2, readFileSync(t2, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "MADE_UP_KEY": zqxjvsecretvalue`));
    expect(await fresh.run("--yes")).toBe(1);
    expect(changing(fresh.calls)).toEqual([]);
    expect(text(fresh.out) + text(fresh.err)).not.toContain("zqxjv");
  });

  it("trailing commas are accepted in both files, as Wrangler accepts them", async () => {
    const account = fakeAccount();
    const first = harness(account);
    const template = join(first.root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "",`).replace(`"migrations_dir": "migrations"`, `"migrations_dir": "migrations",`));
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    writeFileSync(path, readFileSync(path, "utf8").replace(/"APP_HOST": ""/, `"APP_HOST": "", "AUDIT_TRIM": "on",`));
    const h = harness(account, { root: first.root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(JSON.parse(stripJsonComments(readFileSync(path, "utf8"))).vars.AUDIT_TRIM).toBe("on");
  });
});

// Pinned: every setting name the app reads, on the Worker and on Node, is one the setup command
// knows: a var of the template, a binding of the template, a documented optional var (KEPT_VARS),
// or a secret it never writes (SECRET_NAMES). A new setting fails here until it is classified.

/** Source files by path, read as text. */
type Sources = Record<string, string>;

/**
 * The text of a type or interface named `name` in `text`, without its comments: for a type, up
 * to the `;` that ends it; for an interface, its braces. Strings and comments are skipped while
 * counting brackets, so a comment or a `;` inside a member's comment does not end it.
 */
function typeBody(text: string, name: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(`\\b(type|interface)\\s+${name}\\b`, "g"))) {
    const isInterface = m[1] === "interface";
    let depth = 0;
    let body = "";
    let started = !isInterface;
    for (let i = m.index! + m[0].length; i < text.length; i++) {
      const c = text[i];
      if (c === "/" && text[i + 1] === "/") {
        while (i < text.length && text[i] !== "\n") i++;
        continue;
      }
      if (c === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? text.length : end + 1;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
        body += text.slice(i, j + 1);
        i = j;
        continue;
      }
      if ("{(<[".includes(c)) {
        depth++;
        started = true;
      } else if ("})>]".includes(c) && !(c === ">" && text[i - 1] === "=")) depth--;
      body += c;
      if (isInterface && started && depth === 0 && c === "}") break;
      if (!isInterface && depth === 0 && c === ";") break;
    }
    out.push(body);
  }
  return out;
}

/**
 * Every setting name the given sources read, in the forms this scan knows:
 * - `env.X`, `env?.X`, `vars.X` and `vars?.X` (src/mail-settings.ts reads its settings from a parameter named vars);
 * - `env["X"]`, `env['X']`, and `const { X } = env` (or `= something.env`);
 * - the members of a type or interface named WorkerEnv, over any number of lines and comments;
 * - every `const ... = ["X_Y", ...]` list of setting-shaped names (the lists read with `env[name]`,
 *   such as DIRECT_SETTING_NAMES, LIFETIME_SETTINGS and WORKER_MAIL_VARS) and every
 *   `const ..._SETTING = "X_Y"`;
 * - `<ROLE>_HOST` for each role of HOST_ROLES (src/hosts.ts builds those names with settingOf).
 * Forms it cannot see, plainly:
 * - a read through a parameter or variable of another name (`e.X`, `cfg.X`, `settings.X`), or an
 *   env copied to another variable or spread;
 * - parameter destructuring (`function f({ X }: Env)`), and destructuring with an object default
 *   (`const { X } = env ?? {}` or `const { X = "" } = ...` from anything but env);
 * - a key held in a constant (`const K = "X"; env[K]`) unless the constant is a `..._SETTING`;
 * - a one-word name (no underscore) in a list or a `..._SETTING` constant;
 * - a name built at run time: a template string other than the host roles, or concatenation;
 * - a computed key whose names come from anything but a recognised list;
 * - a name passed as a plain string to a helper (as serverFrom's `names`);
 * - a `Record<"X", ...>` or other mapped type, or any type other than one named WorkerEnv.
 */
function settingNamesRead(sources: Sources): Set<string> {
  const names = new Set<string>();
  const NAME = /^[A-Z][A-Z0-9_]*$/;
  for (const text of Object.values(sources)) {
    for (const m of text.matchAll(/\b(?:env|vars)\??\.([A-Z][A-Z0-9_]*)\b/g)) names.add(m[1]);
    for (const m of text.matchAll(/\benv\??\.?\[\s*["'`]([A-Z][A-Z0-9_]*)["'`]\s*\]/g)) names.add(m[1]);
    for (const m of text.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*(?::[^=]*)?=\s*[\w.?]*\benv\b/g)) {
      for (const part of m[1].split(",")) {
        const key = part.split(/[:=]/)[0].trim().replace(/^\.\.\./, "");
        if (NAME.test(key)) names.add(key);
      }
    }
    for (const body of typeBody(text, "WorkerEnv")) for (const n of body.matchAll(/\b([A-Z][A-Z0-9_]+)\??\s*:/g)) names.add(n[1]);
    for (const m of text.matchAll(/const\s+\w+\s*(?::[^=]*)?=\s*\[([^\]]*)\]/g)) {
      const items = [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
      const rest = m[1].replace(/"[^"]*"/g, "").replace(/\/\/[^\n]*/g, "").replace(/[\s,]/g, "");
      if (items.length > 0 && rest === "" && items.every((s) => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(s))) for (const s of items) names.add(s);
    }
    for (const m of text.matchAll(/const\s+\w*SETTING\w*\s*=\s*"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/g)) names.add(m[1]);
  }
  for (const r of HOST_ROLES) names.add(`${r.toUpperCase()}_HOST`);
  return names;
}

describe("every setting the app reads is known to setup:cloudflare", () => {
  const read = (p: string) => readFileSync(join(REPO, p), "utf8");
  const sourcesUnder = (dir: string, keep: (p: string) => boolean = () => true): Sources =>
    Object.fromEntries(filesUnder(join(REPO, dir)).filter((p) => p.endsWith(".ts") && keep(p)).map((p) => [p, readFileSync(p, "utf8")]));
  const workerSources = () => sourcesUnder("src", (p) => !/[\\/]src[\\/]node[\\/]/.test(p));
  const base = JSON.parse(stripJsonComments(read("wrangler.jsonc")));
  // The bindings of its lists, and an object-shaped one such as assets' ASSETS (card W4a).
  const bindings = Object.values(base).flatMap((v: any) => (Array.isArray(v) ? v.filter((x) => x && typeof x.binding === "string").map((x) => x.binding as string) : v && typeof v === "object" && typeof v.binding === "string" ? [v.binding as string] : []));
  const known = new Set<string>([...Object.keys(base.vars), ...bindings, ...KEPT_VARS, ...SECRET_NAMES]);
  /** Settings only the Node version reads: it has no Wrangler file, and the Worker never sees them. */
  const NODE_ONLY = [
    "CLIENT_ADDRESS_HEADER", // the Worker takes the connecting address Cloudflare gives
    "DATA_DIR", "PORT", "FILE_STORE", "R2_PUBLIC_BUCKET", // where Node keeps its data and how it listens
    "MAIL_FOOTER",
    "DEMO_PLATFORM_ADMIN_FROM", "DEMO_PLATFORM_ADMIN_NAME", // the admin command on the server
    "RECOVERY_LINKS", // the admin command's recovery links
  ];

  it("the scan sees a name read in each way (a test of the test)", () => {
    const fixture: Sources = {
      "a.ts": ["const x = env.NEW_DOT;", "const y = env[\"NEW_BRACKET\"];", "const { NEW_DESTRUCTURED, other: z } = env;", "const w = env?.NEW_OPTIONAL;"].join("\n"),
      "b.ts": ["export const NEW_LIST = [\"NEW_LISTED_A\", \"NEW_LISTED_B\"] as const;", "for (const n of NEW_LIST) read(env[n]);", "export const NEW_ONE_SETTING = \"NEW_SINGLE\";"].join("\n"),
      "c.ts": [
        "type WorkerEnv = Env & {",
        "  FIRST?: unknown; // a comment; with a semicolon",
        "  /** A doc comment; also with one. */",
        "  NEW_IN_TYPE?: unknown;",
        "  // a line comment between members, after a member's semicolon",
        "  CALLBACK?: () => void;",
        "  LAST?: string;",
        "} & Partial<Record<string, unknown>>;",
        "export function f() {}",
        "interface WorkerEnv {",
        "  // between members",
        "  NEW_IN_INTERFACE: string;",
        "}",
      ].join("\n"),
      "d.ts": "export function from(vars: MailVars) { return text(vars.NEW_FROM_PARAMETER) + text(vars?.NEW_OPTIONAL_PARAMETER); }\n",
    };
    const got = settingNamesRead(fixture);
    for (const n of ["NEW_DOT", "NEW_BRACKET", "NEW_DESTRUCTURED", "NEW_OPTIONAL", "NEW_LISTED_A", "NEW_LISTED_B", "NEW_SINGLE", "FIRST", "NEW_IN_TYPE", "CALLBACK", "LAST", "NEW_IN_INTERFACE", "NEW_FROM_PARAMETER", "NEW_OPTIONAL_PARAMETER", "IMG_HOST"]) expect(got, n).toContain(n);
    expect(got).not.toContain("other");
  });

  it("the Worker's settings", () => {
    const names = settingNamesRead(workerSources());
    // The whole WorkerEnv type is read, not only its first member.
    for (const n of ["R2_ACCOUNT_ID", "AUDIT_TRIM_ALLOW_DUE", "STRIPE_PRICE_ID_PERSONAL", "SESSION_MAX_DAYS", "SMTP2_PASSWORD"]) expect(names, n).toContain(n);
    expect(names.size).toBeGreaterThan(40);
    expect([...names].filter((n) => !known.has(n)).sort()).toEqual([]);
  });

  it("no setting kept for Node only is read by the Worker", () => {
    const names = settingNamesRead(workerSources());
    expect(NODE_ONLY.filter((n) => names.has(n))).toEqual([]);
  });

  it("the Node version's settings", () => {
    const names = new Set<string>([...NODE_SETTINGS, ...ADMIN_SETTINGS, ...settingNamesRead(sourcesUnder("src/node"))]);
    expect([...names].filter((n) => !known.has(n) && !NODE_ONLY.includes(n)).sort()).toEqual([]);
  });

  it("no name is both a secret and a kept var, and the template's vars hold no secret", () => {
    expect(KEPT_VARS.filter((n) => (SECRET_NAMES as readonly string[]).includes(n))).toEqual([]);
    expect(Object.keys(base.vars).filter((n) => (SECRET_NAMES as readonly string[]).includes(n.toUpperCase()))).toEqual([]);
  });

  it("every Worker setting its code documents as a secret is in SECRET_NAMES", () => {
    const documented = new Set<string>();
    for (const p of ["src/cloudflare/entry.ts", "src/cloudflare/mail.ts", "src/direct.ts", "src/billing-rules.ts"]) {
      const flat = read(p).replace(/\n\s*\*\s?/g, " ").replace(/\n\s*\/\/\s?/g, " ");
      for (const m of flat.matchAll(/((?:[A-Z][A-Z0-9_]+(?:,\s*|\s+and\s+))*[A-Z][A-Z0-9_]+)\s+(?:as\s+(?:a\s+)?(?:Worker\s+)?secrets?\b|is a Worker secret\b)/g)) {
        for (const n of m[1].matchAll(/[A-Z][A-Z0-9_]+/g)) if (n[0].includes("_")) documented.add(n[0]);
      }
    }
    for (const n of ["SETUP_CODE", "STRIPE_API_KEY", "SMTP_PASSWORD", "R2_SECRET_ACCESS_KEY"]) expect(documented, n).toContain(n);
    expect([...documented].filter((n) => !(SECRET_NAMES as readonly string[]).includes(n)).sort()).toEqual([]);
  });
});

// Card A1, third round.
describe("the database, the buckets and the template's new entries", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  const OLD_ID = "77777777-6666-5555-4444-333333333333";
  async function installThenEdit(edit: (c: Record<string, any>) => void, setupArgs: string[] = ["--yes"], account = fakeAccount()) {
    const first = harness(account);
    expect(await first.run(...setupArgs)).toBe(0);
    const c = deployed(first.root);
    edit(c);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }
  function templateGains(root: string, json: string) {
    const template = join(root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"compatibility_date": "[^"]+",/, `$&\n  ${json},`));
  }
  const dbOf = (c: any) => c.d1_databases.find((d: any) => d.binding === "DB");

  it("migrations go to the database bound as DB, also when another entry carries the install's name", async () => {
    const { account, root } = await installThenEdit((c) => {
      dbOf(c).database_name = "demo-platform-v2";
      c.d1_databases.unshift({ binding: "OLD", database_name: "demo-platform", database_id: OLD_ID });
    });
    account.pendingMigrations = true;
    account.migrated = [];
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(account.migrated).toEqual([DB_ID]);
    expect(changing(h.calls)).toContain(`d1 migrations apply DB --remote --config ${DEPLOY_CONFIG}`);
    const s = harness(account, { root });
    expect(await s.run("status")).toBe(0);
    expect(shown(s.calls)).toContain(`d1 migrations list DB --remote --config ${DEPLOY_CONFIG}`);
  });

  it("an update works when DB's database has a name of its own", async () => {
    const { account, root } = await installThenEdit((c) => {
      dbOf(c).database_name = "made-up-own-name";
    });
    account.pendingMigrations = true;
    account.migrated = [];
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(account.migrated).toEqual([DB_ID]);
  });

  it("a half-finished install (placeholder id, a database name of its own) creates and binds that database, not one of the install's name", async () => {
    const account = fakeAccount();
    const { root } = await installThenEdit((c) => {
      Object.assign(dbOf(c), { database_name: "own-db", database_id: "00000000-0000-0000-0000-000000000000" });
    }, ["--yes"], account);
    account.databases = [];
    const h = harness(account, { root });
    expect(await h.run("--yes")).toBe(0);
    const creates = changing(h.calls).filter((l) => l.startsWith("d1 create"));
    expect(creates).toEqual(["d1 create own-db"]);
    expect(dbOf(deployed(root))).toMatchObject({ database_name: "own-db", database_id: DB_ID });
  });

  it("setup again creates no unused bucket: it looks for the buckets the file is bound to, in their jurisdiction", async () => {
    const account = fakeAccount();
    const { root } = await installThenEdit((c) => {
      Object.assign(c.r2_buckets.find((r: any) => r.binding === "DRAFTS"), { bucket_name: "eu-drafts", jurisdiction: "eu" });
    }, ["--yes"], account);
    account.buckets = ["eu/eu-drafts", "demo-platform-public"];
    const h = harness(account, { root });
    expect(await h.run("--yes")).toBe(0);
    expect(changing(h.calls).filter((l) => l.startsWith("r2 bucket create"))).toEqual([]);
    expect(shown(h.calls)).toContain("r2 bucket list --jurisdiction eu");
    // A bound bucket that is missing is created where the file says.
    account.buckets = ["demo-platform-public"];
    const again = harness(account, { root });
    expect(await again.run("--yes")).toBe(0);
    expect(changing(again.calls).filter((l) => l.startsWith("r2 bucket create"))).toEqual(["r2 bucket create eu-drafts --jurisdiction eu"]);
  });

});

describe("no binding name twice", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  async function installThenEdit(edit: (c: Record<string, any>) => void) {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const c = deployed(first.root);
    edit(c);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }
  const names = (c: any): string[] => {
    const out: string[] = [];
    const walk = (v: any, path: string[]) => {
      if (Array.isArray(v)) v.forEach((x) => walk(x, path));
      else if (v && typeof v === "object") {
        if (typeof v.binding === "string") out.push(v.binding);
        if (path.join(".") === "durable_objects.bindings" && typeof v.name === "string") out.push(v.name);
        for (const [k, x] of Object.entries(v)) if (k !== "vars") walk(x, [...path, k]);
      }
    };
    walk(c, []);
    return out;
  };

  // Card W4a: the app's static files (the clip editor's worker) are the template's own setting, which
  // names no resource of an install, so the refresh takes it whole on every run.
  it("takes the template's static files setting (assets, bound as ASSETS) on every run; an install's own different one, or an ASSETS binding of its own anywhere, stops the run", async () => {
    const ASSETS = { directory: "./static", binding: "ASSETS", run_worker_first: true };
    expect(JSON.parse(stripJsonComments(readFileSync(join(REPO, "wrangler.jsonc"), "utf8"))).assets).toEqual(ASSETS);
    // A file written before the setting existed gains it.
    const before = await installThenEdit((c) => delete c.assets);
    const h = harness(before.account, { root: before.root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(deployed(before.root).assets).toEqual(ASSETS);
    expect(text(h.out) + text(h.err)).not.toContain("assets");
    // An install's own, different one stops the run for a person to settle, and the file is left as it was.
    const mine = await installThenEdit((c) => (c.assets = { directory: "./mine", binding: "ASSETS" }));
    const m = harness(mine.account, { root: mine.root });
    expect(await m.run("update", "--yes")).not.toBe(0);
    expect(text(m.out) + text(m.err)).toContain(`${DEPLOY_CONFIG} has an "assets" setting that differs from the one in wrangler.jsonc`);
    expect(deployed(mine.root).assets).toEqual({ directory: "./mine", binding: "ASSETS" });
    // The same as the template's: taken, no line.
    const same = await installThenEdit((c) => (c.assets = { ...ASSETS }));
    const sm = harness(same.account, { root: same.root });
    expect(await sm.run("update", "--yes")).toBe(0);
    expect(deployed(same.root).assets).toEqual(ASSETS);
    // A binding named ASSETS inside one of the install's env blocks stops the run too.
    const env = await installThenEdit((c) => (c.env = { staging: { kv_namespaces: [{ binding: "ASSETS", id: "abcdef0123456789abcdef0123456789" }] } }));
    const e = harness(env.account, { root: env.root });
    expect(await e.run("update", "--yes")).not.toBe(0);
    expect(text(e.out) + text(e.err)).toContain("uses the name ASSETS for a binding in env.staging.kv_namespaces");
    // A binding of the install's own named ASSETS: the name would be there twice.
    const clash = await installThenEdit((c) => (c.kv_namespaces = [{ binding: "ASSETS", id: "abcdef0123456789abcdef0123456789" }]));
    const k = harness(clash.account, { root: clash.root });
    expect(await k.run("update", "--yes")).not.toBe(0);
    expect(text(k.out) + text(k.err)).toContain("The binding ASSETS would be in");
  });

  it("an install that uses the name DB for another kind of binding stops, naming it", async () => {
    const { account, root } = await installThenEdit((c) => {
      delete c.d1_databases;
      c.kv_namespaces = [{ binding: "DB", id: "abcdef0123456789abcdef0123456789" }];
    });
    for (const argv of [["--yes"], ["update", "--yes"]]) {
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(1);
      expect(text(h.err), argv.join(" ")).toMatch(/kv_namespaces/);
      expect(text(h.err), argv.join(" ")).toContain("DB");
      expect(changing(h.calls)).toEqual([]);
    }
  });
});

// Card A1, fourth round: fewer rules, each failing closed.
describe("a binding or entry the template has and the install's file lacks stops the run", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  function templateGains(root: string, json: string) {
    const template = join(root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"compatibility_date": "[^"]+",/, `/*DEPLOY_OUTPUT_TESTS*/
\n  ${json},`));
  }
  const CASES: [string, (root: string) => void, string, string][] = [
    [
      "an r2 bucket",
      (root) => {
        const template = join(root, "wrangler.jsonc");
        writeFileSync(template, readFileSync(template, "utf8").replace(`{ "binding": "PUB", "bucket_name": "demo-platform-public" }`, `{ "binding": "PUB", "bucket_name": "demo-platform-public" },\n    { "binding": "EXPORTS", "bucket_name": "demo-platform-exports" }`));
      },
      "the binding EXPORTS",
      "r2_buckets",
    ],
    ["a kv namespace without an id", (root) => templateGains(root, `"kv_namespaces": [{ "binding": "CACHE" }]`), "the binding CACHE", "kv_namespaces"],
    ["a queue consumer with a dead letter queue", (root) => templateGains(root, `"queues": { "consumers": [{ "queue": "demo-platform-jobs", "dead_letter_queue": "demo-platform-dlq" }] }`), "the queue demo-platform-jobs", "queues.consumers"],
    ["a workflow", (root) => templateGains(root, `"workflows": [{ "binding": "FLOW", "name": "demo-platform-flow", "class_name": "Flow" }]`), "the binding FLOW", "workflows"],
    ["a dispatch namespace", (root) => templateGains(root, `"dispatch_namespaces": [{ "binding": "DISPATCH", "namespace": "demo-platform-ns" }]`), "the binding DISPATCH", "dispatch_namespaces"],
    ["an object-shaped binding", (root) => templateGains(root, `"ai": { "binding": "AI" }`), "the binding AI", "ai"],
    ["a binding whose name the install uses in another list", (root) => templateGains(root, `"kv_namespaces": [{ "binding": "MADE_UP_PRIVATE", "id": "abcdef0123456789abcdef0123456789" }]`), "the binding MADE_UP_PRIVATE", "kv_namespaces"],
  ];
  for (const [label, gain, what, where] of CASES) {
    it(`${label}: update, setup and a dry run stop before any change; status still works`, async () => {
      const account = fakeAccount();
      const first = harness(account);
      expect(await first.run("--yes")).toBe(0);
      const path = join(first.root, DEPLOY_CONFIG);
      const c = deployed(first.root);
      c.r2_buckets.push({ binding: "MADE_UP_PRIVATE", bucket_name: "own-private" });
      writeFileSync(path, JSON.stringify(c, null, 2) + "\n");
      gain(first.root);
      const before = readFileSync(path, "utf8");
      for (const argv of [["update", "--yes"], ["--yes"], ["update", "--dry-run"], ["--dry-run"]]) {
        const h = harness(account, { root: first.root });
        expect(await h.run(...argv), argv.join(" ")).toBe(1);
        expect(text(h.err), argv.join(" ")).toContain(`ERROR: wrangler.jsonc has ${what} in ${where}, which ${DEPLOY_CONFIG} does not have.`);
        expect(text(h.err), argv.join(" ")).toContain("Nothing was changed.");
        expect(changing(h.calls), argv.join(" ")).toEqual([]);
        expect(readFileSync(path, "utf8")).toBe(before);
      }
      const s = harness(account, { root: first.root });
      expect(await s.run("status")).toBe(0);
    });
  }

  it("on first setup the template's DB, DRAFTS and PUB get their default names, as before", async () => {
    const h = harness(fakeAccount());
    expect(await h.run("--yes", "--name", "tours")).toBe(0);
    const c = deployed(h.root);
    expect(c.d1_databases[0]).toMatchObject({ binding: "DB", database_name: "tours", database_id: DB_ID });
    expect(c.r2_buckets).toEqual([{ binding: "DRAFTS", bucket_name: "tours-drafts" }, { binding: "PUB", bucket_name: "tours-public" }]);
  });
});

describe("env blocks are kept as written, each its own scope", () => {
  it("DB and CACHE declared again under env.staging pass and survive two updates byte for byte", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    const c = JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
    c.kv_namespaces = [{ binding: "CACHE", id: "abcdef0123456789abcdef0123456789" }];
    c.env = {
      staging: {
        name: "demo-platform-staging",
        d1_databases: [{ binding: "DB", database_name: "staging-db", database_id: "22222222-3333-4444-5555-666666666666", migrations_dir: "migrations" }],
        kv_namespaces: [{ binding: "CACHE", id: "0123456789abcdef0123456789abcdef" }, { binding: "CACHE2", id: "fedcba9876543210fedcba9876543210" }],
        vars: { SITE_HOST: "staging.example.com" },
        triggers: { crons: ["*/5 * * * *", "*/5 * * * *"] },
      },
    };
    writeFileSync(path, JSON.stringify(c, null, 2) + "\n");
    const envText = JSON.stringify(c.env, null, 2);
    for (let i = 0; i < 2; i++) {
      const h = harness(account, { root: first.root });
      expect(await h.run("update", "--yes"), text(h.err)).toBe(0);
      const after = JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
      expect(JSON.stringify(after.env, null, 2)).toBe(envText);
      expect(after.kv_namespaces).toEqual(c.kv_namespaces);
    }
  });

  it("a name twice in one scope still stops, also inside an env block", async () => {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const path = join(first.root, DEPLOY_CONFIG);
    const c = JSON.parse(stripJsonComments(readFileSync(path, "utf8")));
    c.env = { staging: { kv_namespaces: [{ binding: "CACHE", id: "0123456789abcdef0123456789abcdef" }], r2_buckets: [{ binding: "CACHE", bucket_name: "own-cache" }] } };
    writeFileSync(path, JSON.stringify(c, null, 2) + "\n");
    const h = harness(account, { root: first.root });
    expect(await h.run("update", "--yes")).toBe(1);
    expect(text(h.err)).toContain("CACHE");
    expect(text(h.err)).toContain("env.staging");
    expect(changing(h.calls)).toEqual([]);
  });
});

describe("what a deploy shows", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  const LONG = "made-up-long-" + "x".repeat(487);
  const TRICKY = {
    PLAIN_ONE: "made-up-plain",
    WITH_ERROR: "made-up [ERROR] in a value",
    MULTI_UPLOADED: "made-up-first\nUploaded x",
    MULTI_DEPLOYED: "made-up-second\nDeployed x",
    MULTI_VERSION: "made-up-third\nCurrent Version ID: not-a-uuid made-up",
    LONG_ONE: LONG,
    MADE_UP_API_TOKEN: "made-up-token",
    A_URL: "https://made-up-evil.workers.dev",
  };
  async function installWithVars() {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const c = deployed(first.root);
    Object.assign(c.vars, TRICKY);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }

  it("on update and on setup only the result lines are shown, and no var's value", async () => {
    const { account, root } = await installWithVars();
    for (const argv of [["update", "--yes"], ["--yes"]]) {
      account.pendingMigrations = true; // so that setup deploys again
      const h = harness(account, { root });
      expect(await h.run(...argv), argv.join(" ")).toBe(0);
      const said = text(h.out) + text(h.err);
      expect(said, argv.join(" ")).not.toContain("made-up");
      expect(said, argv.join(" ")).not.toContain("xxxxxxxxxx");
      expect(said, argv.join(" ")).toContain("| Total Upload: 412.50 KiB / gzip: 98.20 KiB");
      expect(said, argv.join(" ")).toContain("| Uploaded demo-platform (1.20 sec)");
      expect(said, argv.join(" ")).toContain("| Deployed demo-platform triggers (0.31 sec)");
      expect(said, argv.join(" ")).toContain("|   https://demo-platform.example-account.workers.dev");
      expect(said, argv.join(" ")).toContain("| Current Version ID: 0f0f0f0f-1111-2222-3333-444444444444");
      expect(said, argv.join(" ")).toContain(DEPLOY_REST_HIDDEN);
    }
    // The workers.dev address setup prints is the deployed one, never one in a var.
    const again = harness(account, { root });
    account.pendingMigrations = true;
    expect(await again.run("--yes", "--new-setup-code")).toBe(0);
    expect(text(again.out)).toContain("Address: https://demo-platform.example-account.workers.dev");
  });

  it("a failed deploy shows Wrangler's error output in full, and none of the unlisted output", async () => {
    for (const stderr of ["✘ [ERROR] Bucket not found", "Error: boom\n    at upload (worker.js:1:1)\n    at deploy (worker.js:2:2)"]) {
      const { account, root } = await installWithVars();
      account.deployFailure = stderr;
      const h = harness(account, { root });
      expect(await h.run("update", "--yes")).toBe(1);
      const said = text(h.out) + text(h.err);
      for (const line of stderr.split("\n")) expect(said).toContain(line.trim());
      expect(said).not.toContain("made-up");
    }
  });

  it("the allowed lines are matched whole", () => {
    const shownOf = (s: string) => deployStdoutShown(s);
    expect(shownOf("Uploaded demo-platform (1.20 sec)")).toEqual(["Uploaded demo-platform (1.20 sec)"]);
    expect(shownOf("Uploaded x")).toEqual([]);
    expect(shownOf("Deployed x")).toEqual([]);
    expect(shownOf("Current Version ID: not-a-uuid")).toEqual([]);
    expect(shownOf("  https://demo-platform.example-account.workers.dev")).toEqual(["  https://demo-platform.example-account.workers.dev"]);
    expect(shownOf("  https://example.com/a secret")).toEqual([]);
    expect(shownOf("  schedule: */15 * * * *")).toEqual(["  schedule: */15 * * * *"]);
    expect(shownOf("  tours.example.com (custom domain)")).toEqual(["  tours.example.com (custom domain)"]);
    expect(shownOf("env.X (\"made-up\")")).toEqual([]);
    expect(shownOf("\u001b[32mTotal Upload: 1.00 KiB / gzip: 0.50 KiB\u001b[39m")).toEqual(["Total Upload: 1.00 KiB / gzip: 0.50 KiB"]);
  });
});

describe("shapes, env vars, workers_dev and a byte-order mark", () => {
  const deployed = (root: string) => JSON.parse(stripJsonComments(readFileSync(join(root, DEPLOY_CONFIG), "utf8")));
  async function installThenEdit(edit: (c: Record<string, any>) => void) {
    const account = fakeAccount();
    const first = harness(account);
    expect(await first.run("--yes")).toBe(0);
    const c = deployed(first.root);
    edit(c);
    writeFileSync(join(first.root, DEPLOY_CONFIG), JSON.stringify(c, null, 2) + "\n");
    return { account, root: first.root };
  }
  function templateGains(root: string, json: string) {
    const template = join(root, "wrangler.jsonc");
    writeFileSync(template, readFileSync(template, "utf8").replace(/"compatibility_date": "[^"]+",/, `$&\n  ${json},`));
  }

  it("the install's value wins in env.<name>.vars, as at the top level", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.env = { staging: { vars: { SITE_HOST: "mine.example.com" } } };
    });
    templateGains(root, `"env": { "staging": { "vars": { "SITE_HOST": "template.example.com", "OTHER": "t" } } }`);
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    // The install's env block is kept as written: the template's env does not add to it.
    expect(deployed(root).env).toEqual({ staging: { vars: { SITE_HOST: "mine.example.com" } } });
  });

  it("a shape mismatch or a template null never drops the install's value, and a line names it", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.made_up_setting = { a: 1 };
      c.tail_consumers = [{ service: "made-up-tail" }];
    });
    templateGains(root, `"made_up_setting": [1]`);
    templateGains(root, `"tail_consumers": null`);
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    const c = deployed(root);
    expect(c.made_up_setting).toEqual({ a: 1 });
    expect(c.tail_consumers).toEqual([{ service: "made-up-tail" }]);
    for (const n of ["made_up_setting", "tail_consumers"]) expect(text(h.out)).toContain(`Kept your ${n} as it is: wrangler.jsonc has a different kind of value there.`);
  });

  it("a workers_dev that is not true or false stops the run", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.workers_dev = "yes";
    });
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(1);
    expect(text(h.err)).toContain(`${DEPLOY_CONFIG} sets "workers_dev" to something other than true or false`);
    expect(changing(h.calls)).toEqual([]);
  });

  it("a byte-order mark at the start of either file is accepted", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.vars.AUDIT_TRIM = "on";
    });
    for (const f of [DEPLOY_CONFIG, "wrangler.jsonc"]) writeFileSync(join(root, f), "﻿" + readFileSync(join(root, f), "utf8"));
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(deployed(root).vars.AUDIT_TRIM).toBe("on");
  });

  it("names each field where the install's entry differs from the template's entry of the same name, never a value", async () => {
    const { account, root } = await installThenEdit((c) => {
      c.d1_databases.find((d: any) => d.binding === "DB").migrations_dir = "made-up-dir";
    });
    const h = harness(account, { root });
    expect(await h.run("update", "--yes")).toBe(0);
    expect(text(h.out)).toContain("Your DB in d1_databases differs from the entry in wrangler.jsonc in: migrations_dir. Yours is kept; change it by hand to take the template's.");
    expect(text(h.out)).not.toContain("made-up");
    // A run with nothing different says nothing.
    const fresh = harness(fakeAccount());
    expect(await fresh.run("--yes")).toBe(0);
    expect(text(fresh.out)).not.toContain("differs from the entry");
  });
});
