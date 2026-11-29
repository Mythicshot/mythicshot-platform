// The operator's clearing of an unconfirmed claim on a Cloudflare install
// (scripts/claims-cloudflare.ts): the Node admin command's `billing-sweep --clear-claim` and
// `storage-sweep --clear-claim`, run from the checkout against the install's database through
// `wrangler d1 execute --remote`. Here Wrangler is a fake that runs the SQL it is handed on a
// migrated SQLite database, as D1 would: nothing is contacted.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { claimsMain, d1OverWrangler, inline, sqlLiteral } from "../scripts/claims-cloudflare.ts";
import type { WranglerResult } from "../scripts/setup-cloudflare.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const SHA = "a".repeat(64);
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** An install's Wrangler configuration: the Worker's name, and its database under the binding DB with its own name. */
const DEPLOY = { name: "demo-platform", d1_databases: [{ binding: "DB", database_name: "tours-db", database_id: "11111111-2222-3333-4444-555555555555" }], vars: {} };

/**
 * A checkout with an install's Wrangler configuration, a database D1 stands in for, and a fake
 * Wrangler that runs SQL on it, statement by statement, answering as `d1 execute --json` does.
 * `failAt` makes the statement of that index in a command fail after the ones before it ran,
 * as a database that does not run them together would; `how` says whether Wrangler then exits
 * with an error or answers `success: false` for it.
 */
async function install(failing: { failAt?: number; how?: "exit" | "answer" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "claims-cf-"));
  writeFileSync(join(root, "wrangler.deploy.jsonc"), JSON.stringify(DEPLOY));
  const db = new NodeDb(join(root, "db.sqlite"));
  cleanups.push(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await migrate(db, MIGRATIONS_DIR);
  const deps = { db, config: { publicImageBase: "", setupCode: null, hosts: null }, now: () => Date.now() } as unknown as Deps;
  const made = await workspaceStatements(deps, "Account", "owner@example.test");
  await db.batch(made.stmts);
  const calls: string[][] = [];
  const fail = { ...failing };
  const wrangler = async (args: string[]): Promise<WranglerResult> => {
    calls.push(args);
    const command = args[args.indexOf("--command") + 1];
    const results = [];
    // The fake splits on the separator the script writes; D1 takes the same text.
    const statements = command.split(";\n");
    for (const [i, sql] of statements.entries()) {
      if (fail.failAt === i && statements.length > 1) {
        fail.failAt = undefined;
        if (fail.how === "answer") {
          results.push({ results: [], success: false, meta: {} });
          return { code: 0, stdout: JSON.stringify(results), stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "a statement failed" };
      }
      if (/^\s*SELECT/i.test(sql)) results.push({ results: await db.all(sql), success: true, meta: { changes: 0 } });
      else results.push({ results: [], success: true, meta: { changes: (await db.run(sql)).changes } });
    }
    return { code: 0, stdout: JSON.stringify(results), stderr: "" };
  };
  const out: string[] = [];
  const err: string[] = [];
  const run = (...argv: string[]) => claimsMain(argv, { root, wrangler, out: (l) => out.push(l), err: (l) => err.push(l) });
  return { root, db, workspaceId: made.workspaceId, calls, out, err, run };
}

describe("the SQL handed to Wrangler", () => {
  it("writes each value as a literal SQLite reads back exactly, and refuses anything else", () => {
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(42)).toBe("42");
    expect(sqlLiteral(-7)).toBe("-7");
    expect(sqlLiteral("ws_0123")).toBe("'ws_0123'");
    expect(sqlLiteral(`it's {"count":1}`)).toBe(`'it''s {"count":1}'`);
    for (const bad of [1.5, Number.NaN, 2 ** 60, true, {}, [], new Uint8Array(1), "a\u0000b", "a\nb", undefined]) expect(() => sqlLiteral(bad as never), String(bad)).toThrow("claims: a value that cannot be written as SQL");
    expect(inline("SELECT ? AS a, ? AS b", ["x", 1])).toBe("SELECT 'x' AS a, 1 AS b");
    expect(() => inline("SELECT ?", [])).toThrow("claims: the statement and its values do not match");
    expect(() => inline("SELECT 1", ["x"])).toThrow("claims: the statement and its values do not match");
  });
});

describe("clearing a claim on a Cloudflare install", () => {
  it("clears a workspace's unconfirmed storage mail with the Node command's words and audit row", async () => {
    const s = await install();
    await s.db.run("INSERT INTO storage_mail (workspace_id, stage, email_sha256, claimed_at, sent_at) VALUES (?, 80, ?, ?, NULL)", [s.workspaceId, SHA, Date.now() - 7_200_000]);
    // A claim a minute old may still be on its way: it stays.
    await s.db.run("INSERT INTO storage_mail (workspace_id, stage, email_sha256, claimed_at, sent_at) VALUES (?, 100, ?, ?, NULL)", [s.workspaceId, SHA, Date.now() - 60_000]);
    expect(await s.run("storage", s.workspaceId)).toBe(0);
    expect(s.out).toEqual(["Cleared 1 unconfirmed storage mail; the next check or sweep sends it again if it is still due."]);
    expect(await s.db.all("SELECT stage FROM storage_mail")).toEqual([{ stage: 100 }]);
    expect(await s.db.all("SELECT event, workspace_id, detail FROM audit WHERE event = 'storage_mail_claim_cleared'")).toEqual([{ event: "storage_mail_claim_cleared", workspace_id: s.workspaceId, detail: '{"count":1}' }]);
    // Every call reaches the install's own database by its name under the binding DB, on Cloudflare, through its own configuration.
    for (const args of s.calls) expect(args.slice(0, 7)).toEqual(["d1", "execute", "tours-db", "--remote", "--json", "--config", "wrangler.deploy.jsonc"]);
    // Again: nothing left, nothing changed.
    expect(await s.run("storage", s.workspaceId)).toBe(0);
    expect(s.out[1]).toBe("That workspace's unconfirmed storage mail is less than an hour old and may still be on its way. Nothing was changed; run this again later.");
    await s.db.run("DELETE FROM storage_mail");
    expect(await s.run("storage", s.workspaceId)).toBe(0);
    expect(s.out[2]).toBe("That workspace has no unconfirmed storage mail. Nothing was changed.");
  });

  for (const how of ["exit", "answer"] as const) {
    it(`a second statement that fails (${how === "exit" ? "Wrangler exits with an error" : "D1 answers success: false"}) leaves at worst a record with nothing cleared, and says so honestly`, async () => {
      const s = await install({ failAt: 1, how });
      await s.db.run("INSERT INTO storage_mail (workspace_id, stage, email_sha256, claimed_at, sent_at) VALUES (?, 80, ?, ?, NULL)", [s.workspaceId, SHA, Date.now() - 7_200_000]);
      expect(await s.run("storage", s.workspaceId)).toBe(1);
      expect(s.err).toEqual(["Wrangler could not finish the query on the install's database, so it may have been partly done: at worst a record of the clearing with nothing cleared. Run the same command again to see what is left."]);
      // The audit row came first and the delete did not run: the claim is still there.
      expect(await s.db.all("SELECT stage FROM storage_mail")).toEqual([{ stage: 80 }]);
      expect(await s.db.all("SELECT event FROM audit WHERE event = 'storage_mail_claim_cleared'")).toHaveLength(1);
      // Run again: it clears, with its own row.
      expect(await s.run("storage", s.workspaceId)).toBe(0);
      expect(s.out).toEqual(["Cleared 1 unconfirmed storage mail; the next check or sweep sends it again if it is still due."]);
      expect(await s.db.all("SELECT * FROM storage_mail")).toEqual([]);
      expect(await s.db.all("SELECT event FROM audit WHERE event = 'storage_mail_claim_cleared'")).toHaveLength(2);
    });
  }

  it("a run answers the number of rows changed, and refuses an answer without it", async () => {
    const s = await install();
    const db = d1OverWrangler(async () => ({ code: 0, stdout: JSON.stringify([{ results: [], success: true, meta: { changes: 3 } }]), stderr: "" }), "tours-db");
    expect(await db.run("DELETE FROM storage_mail")).toEqual({ changes: 3 });
    const blind = d1OverWrangler(async () => ({ code: 0, stdout: JSON.stringify([{ results: [], success: true }]), stderr: "" }), "tours-db");
    await expect(blind.run("DELETE FROM storage_mail")).rejects.toThrow();
    expect(s.calls).toEqual([]);
  });

  it("a configuration without a database under the binding DB is refused before any call", async () => {
    const s = await install();
    writeFileSync(join(s.root, "wrangler.deploy.jsonc"), JSON.stringify({ ...DEPLOY, d1_databases: [] }));
    expect(await s.run("storage", s.workspaceId)).toBe(1);
    expect(s.err.at(-1)).toBe("wrangler.deploy.jsonc names no database under the binding DB. Run `npm run setup:cloudflare -- status` to check the install.");
    expect(s.calls).toEqual([]);
  });

  it("clears a workspace's unconfirmed billing warning the same way", async () => {
    const s = await install();
    const day = Date.now() + 86_400_000;
    await s.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, 30, ?, ?, NULL, ?)", [s.workspaceId, day, SHA, Date.now() - 7_200_000, day]);
    await s.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, 7, ?, ?, NULL, ?)", [s.workspaceId, day, SHA, Date.now() - 60_000, day]);
    expect(await s.run("billing", s.workspaceId)).toBe(0);
    expect(s.out).toEqual(["Cleared 1 unconfirmed warning mail; the next sweep sends it again."]);
    // The minute-old warning claim stays.
    expect(await s.db.all("SELECT stage FROM billing_warning")).toEqual([{ stage: 7 }]);
    expect(await s.db.all("SELECT event FROM audit WHERE event = 'billing_warning_claim_cleared'")).toEqual([{ event: "billing_warning_claim_cleared" }]);
  });

  it("refuses what it does not take, and says what to do, before any call", async () => {
    const s = await install();
    expect(await s.run()).toBe(2);
    expect(await s.run("storage")).toBe(2);
    expect(await s.run("other", s.workspaceId)).toBe(2);
    expect(await s.run("storage", "ws_nope'; DROP TABLE audit; --")).toBe(1);
    expect(s.err).toContain("That is not a workspace id.");
    expect(s.calls).toEqual([]);
    rmSync(join(s.root, "wrangler.deploy.jsonc"));
    expect(await s.run("storage", s.workspaceId)).toBe(1);
    expect(s.err.at(-1)).toBe("There is no wrangler.deploy.jsonc here: run this in the checkout the install was set up from.");
  });

  it("a Wrangler that fails stops the command with one line", async () => {
    const s = await install();
    const err: string[] = [];
    const code = await claimsMain(["storage", s.workspaceId], { root: s.root, wrangler: async () => ({ code: 1, stdout: "", stderr: "no route" }), out: () => {}, err: (l) => err.push(l) });
    expect(code).toBe(1);
    expect(err[0]).toBe("Wrangler could not finish the query on the install's database, so it may have been partly done: at worst a record of the clearing with nothing cleared. Run the same command again to see what is left.");
  });
});
