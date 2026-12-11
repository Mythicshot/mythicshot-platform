// The server command's plan (src/node/admin.ts, src/admin-edit.ts), run in this process on a
// database file in a scratch folder, as `cpanel.sh admin plan` runs it on a self-hosted site with
// billing: a plan given, its end changed, listed and taken back, each one plan_granted row under
// the operator's fixed id with by "cli"; the same refusals as the Admin page; the arguments it
// takes; a site without billing, which changes nothing; and an older database. Node only.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATOR_ACTOR } from "../src/jobs.ts";
import { runAdmin } from "../src/node/admin.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const BASE_ENV = { SETUP_CODE: "made-up-setup-code-0123456789abcdef", SITE_HOST: "app.example.com" };
const BILLING_ENV = { STRIPE_API_KEY: "rk_test_made_up", STRIPE_WEBHOOK_SECRET: "whsec_made_up", STRIPE_PUBLISHABLE_KEY: "pk_test_made_up" };
const none = { put: async () => {}, get: async () => null, delete: async () => {} };
const NOW = Date.UTC(2027, 0, 10, 12);

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A data folder with one workspace on its trial (made while billing was on). */
async function site(keep?: (name: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "demo-platform-test-plan-"));
  made.push(dir);
  const db = new NodeDb(join(dir, "db.sqlite"));
  if (keep === undefined) await migrate(db, MIGRATIONS_DIR);
  else {
    const { mkdirSync, readdirSync, copyFileSync } = await import("node:fs");
    const some = join(dir, "migrations");
    mkdirSync(some);
    for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith(".sql") && keep(f)) copyFileSync(join(MIGRATIONS_DIR, f), join(some, f));
    await migrate(db, some);
  }
  const deps: Deps = { db, drafts: none, pub: none, config: { publicImageBase: "", setupCode: null }, now: () => NOW };
  const a = await workspaceStatements(deps, "Alpha", "alpha@example.com");
  await db.batch([...a.stmts, { sql: "UPDATE workspace SET billing_trial = 1, created_at = ? WHERE id = ?", params: [NOW - 1000, a.workspaceId] }]);
  return { dir, db, ws: a.workspaceId };
}

async function run(dir: string, args: string[], env: Record<string, string> = BILLING_ENV) {
  const lines: string[] = [];
  const code = await runAdmin(args, { ...BASE_ENV, ...env, DATA_DIR: dir }, (l) => lines.push(l), { now: () => NOW });
  return { code, lines };
}

describe("plan", () => {
  it("gives, changes, lists and takes back a free plan, each one row under the operator's id", async () => {
    const s = await site();
    try {
      expect(await run(s.dir, ["plan", "list"])).toEqual({ code: 0, lines: ["No workspace has a free plan."] });
      expect(await run(s.dir, ["plan", "--workspace", s.ws, "essentials"])).toEqual({ code: 0, lines: [`${s.ws} now has Mythicshot Essentials for free, with no end date.`] });
      expect(await run(s.dir, ["plan", "--workspace", s.ws, "essentials"])).toEqual({ code: 0, lines: ["Nothing would change. Pick another plan or date."] });
      expect(await run(s.dir, ["plan", "personal", "--until", "2027-06-30", "--workspace", s.ws])).toEqual({ code: 0, lines: [`${s.ws} now has Mythicshot Personal for free, until 30 June 2027.`] });
      expect(await run(s.dir, ["plan", "list"])).toEqual({ code: 0, lines: [`${s.ws}  personal  until 2027-06-30`] });
      expect(await run(s.dir, ["plan", "--workspace", s.ws, "none"])).toEqual({ code: 0, lines: [`The free plan of ${s.ws} was taken back.`] });
      expect(await run(s.dir, ["plan", "list"])).toEqual({ code: 0, lines: ["No workspace has a free plan."] });
      const rows = await s.db.all<{ user_id: string; workspace_id: string; detail: string }>("SELECT user_id, workspace_id, detail FROM audit WHERE event = 'plan_granted' ORDER BY rowid");
      expect(rows.map((r) => [r.user_id, r.workspace_id, JSON.parse(r.detail)])).toEqual([
        [OPERATOR_ACTOR, s.ws, { plan: "essentials", plan_was: "none", until: null, until_was: null, actor: null, by: "cli" }],
        [OPERATOR_ACTOR, s.ws, { plan: "personal", plan_was: "essentials", until: Date.UTC(2027, 6, 1), until_was: null, actor: null, by: "cli" }],
        [OPERATOR_ACTOR, s.ws, { plan: "none", plan_was: "personal", until: NOW, until_was: Date.UTC(2027, 6, 1), actor: null, by: "cli" }],
      ]);
    } finally {
      s.db.close();
    }
  });

  it("refuses what the Admin page refuses, and arguments it does not take", async () => {
    const s = await site();
    try {
      expect(await run(s.dir, ["plan", "--workspace", s.ws, "essentials", "--until", "2033-01-01"])).toEqual({ code: 1, lines: ["Pick a day from tomorrow up to 5 years ahead."] });
      expect(await run(s.dir, ["plan", "--workspace", "ws_" + "0".repeat(24), "essentials"])).toEqual({ code: 1, lines: ["No workspace has that id. Nothing was changed."] });
      await s.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.ws]);
      expect((await run(s.dir, ["plan", "--workspace", s.ws, "essentials"])).code).toBe(1);
      await s.db.run("UPDATE workspace SET billing_trial = 1, subscription_status = 'incomplete', stripe_subscription_id = 'sub_P' WHERE id = ?", [s.ws]);
      expect(await run(s.dir, ["plan", "--workspace", s.ws, "essentials"])).toEqual({ code: 1, lines: ["A payment is being confirmed for this workspace. Try again in a few minutes."] });
      for (const args of [["plan"], ["plan", "--workspace", s.ws], ["plan", "--workspace", s.ws, "teams"], ["plan", "--workspace", s.ws, "none", "--until", "2027-03-01"], ["plan", "--workspace", "ws_x", "essentials"], ["plan", "list", "extra"]]) {
        expect((await run(s.dir, args)).code, args.join(" ")).toBe(2);
      }
      expect(await s.db.all("SELECT 1 FROM audit WHERE event = 'plan_granted'")).toEqual([]);
    } finally {
      s.db.close();
    }
  });

  it("on a site without billing says every workspace has everything and changes nothing; on an older database it says to update", async () => {
    const s = await site();
    try {
      expect(await run(s.dir, ["plan", "--workspace", s.ws, "essentials"], {})).toEqual({ code: 0, lines: ["This site has no billing, so every workspace already has everything."] });
      expect(await s.db.first("SELECT granted_plan FROM workspace WHERE id = ?", [s.ws])).toEqual({ granted_plan: null });
    } finally {
      s.db.close();
    }
    const old = await site((n) => n < "0050");
    try {
      expect(await run(old.dir, ["plan", "list"])).toEqual({ code: 1, lines: ["The database is from an older version. Update the site first."] });
    } finally {
      old.db.close();
    }
  });
});
