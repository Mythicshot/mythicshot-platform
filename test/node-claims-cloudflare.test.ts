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
import { claimsMain, inline, sqlLiteral } from "../scripts/claims-cloudflare.ts";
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

/** A checkout with an install's Wrangler configuration, a database D1 stands in for, and a fake Wrangler that runs SQL on it. */
async function install() {
  const root = mkdtempSync(join(tmpdir(), "claims-cf-"));
  writeFileSync(join(root, "wrangler.deploy.jsonc"), JSON.stringify({ name: "demo-platform", vars: {} }));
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
  const wrangler = async (args: string[]): Promise<WranglerResult> => {
    calls.push(args);
    const command = args[args.indexOf("--command") + 1];
    const results = [];
    // The fake splits on the separator the script writes; D1 takes the same text.
    for (const sql of command.split(";\n")) results.push({ results: await db.all(sql), success: true });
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
    expect(await s.run("storage", s.workspaceId)).toBe(0);
    expect(s.out).toEqual(["Cleared 1 unconfirmed storage mail; the next check or sweep sends it again if it is still due."]);
    expect(await s.db.all("SELECT * FROM storage_mail")).toEqual([]);
    expect(await s.db.all("SELECT event, workspace_id, detail FROM audit WHERE event = 'storage_mail_claim_cleared'")).toEqual([{ event: "storage_mail_claim_cleared", workspace_id: s.workspaceId, detail: '{"count":1}' }]);
    // Every call reaches the install's own database, on Cloudflare, through its own configuration.
    for (const args of s.calls) expect(args.slice(0, 7)).toEqual(["d1", "execute", "demo-platform", "--remote", "--json", "--config", "wrangler.deploy.jsonc"]);
    // Again: nothing left, nothing changed.
    expect(await s.run("storage", s.workspaceId)).toBe(0);
    expect(s.out[1]).toBe("That workspace has no unconfirmed storage mail. Nothing was changed.");
  });

  it("clears a workspace's unconfirmed billing warning the same way", async () => {
    const s = await install();
    const day = Date.now() + 86_400_000;
    await s.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, 30, ?, ?, NULL, ?)", [s.workspaceId, day, SHA, Date.now() - 7_200_000, day]);
    expect(await s.run("billing", s.workspaceId)).toBe(0);
    expect(s.out).toEqual(["Cleared 1 unconfirmed warning mail; the next sweep sends it again."]);
    expect(await s.db.all("SELECT * FROM billing_warning")).toEqual([]);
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
    expect(err[0]).toBe("Wrangler could not run the query on the install's database. Nothing more was done.");
  });
});
