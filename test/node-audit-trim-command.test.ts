// The server command's audit-trim and audit-hold (0.1.78, src/node/admin.ts), run in this
// process on a database file in a scratch folder, as `cpanel.sh admin audit-trim` runs it: off
// unless the settings say AUDIT_TRIM=on, --dry-run, the setting's bounds, the hold on, off and
// listed, an older database, the usage, and two trims at once on two connections to the same
// file. Node only. The clock is the real one: rows are written relative to it.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HOLD_NOT_HELD, auditTrim } from "../src/audit-trim.ts";
import { DAY_MS } from "../src/lifetimes.ts";
import { ADMIN_SETTINGS, HOLD_SAID, TRIM_SOURCE, auditTrimFromProcessOne, processOneSetting, processOneSettings, runAdmin } from "../src/node/admin.ts";
import { NODE_SETTINGS } from "../src/node/config.ts";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import type { Deps } from "../src/ports.ts";
import { workspaceStatements } from "../src/workspaces.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url));
const BASE_ENV = { SETUP_CODE: "made-up-setup-code-0123456789abcdef", SITE_HOST: "app.example.com" };
const none = { put: async () => {}, get: async () => null, delete: async () => {} };
const OLD = 400 * DAY_MS;

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

let n = 0;
async function insert(db: NodeDb, count: number, at: number, ws: string | null) {
  for (let i = 0; i < count; i++) {
    n += 1;
    await db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'signin', NULL, ?, NULL, NULL)", ["aud_" + n.toString(16).padStart(24, "0"), at, ws]);
  }
}

/** A data folder with two workspaces: 30 old rows of A, 20 of B, 10 of none, and 5 recent ones. */
async function site(keep?: (name: string) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "demo-platform-test-audit-trim-"));
  made.push(dir);
  const db = new NodeDb(join(dir, "db.sqlite"));
  if (keep === undefined) {
    await migrate(db, MIGRATIONS_DIR);
  } else {
    const { mkdirSync, readdirSync, copyFileSync } = await import("node:fs");
    const some = join(dir, "migrations");
    mkdirSync(some);
    for (const f of readdirSync(MIGRATIONS_DIR)) if (f.endsWith(".sql") && keep(f)) copyFileSync(join(MIGRATIONS_DIR, f), join(some, f));
    await migrate(db, some);
  }
  const deps: Deps = { db, drafts: none, pub: none, config: { publicImageBase: "", setupCode: null }, now: () => Date.now() };
  const a = await workspaceStatements(deps, "Alpha", "alpha@example.com");
  const b = await workspaceStatements(deps, "Bravo", "bravo@example.com");
  await db.batch([...a.stmts, ...b.stmts]);
  const now = Date.now();
  await insert(db, 30, now - OLD, a.workspaceId);
  await insert(db, 20, now - OLD, b.workspaceId);
  await insert(db, 10, now - OLD, null);
  await insert(db, 5, now - DAY_MS, null);
  db.close();
  return { dir, env: { DATA_DIR: dir, ...BASE_ENV } as NodeJS.ProcessEnv, a: a.workspaceId, b: b.workspaceId };
}

async function run(env: NodeJS.ProcessEnv, argv: string[]) {
  const lines: string[] = [];
  const code = await runAdmin(argv, env, (line) => lines.push(line));
  return { code, lines };
}

function signins(dir: string): number {
  const db = new NodeDb(join(dir, "db.sqlite"));
  try {
    return Number((db.raw.prepare("SELECT count(*) AS n FROM audit WHERE event = 'signin'").get() as { n: number }).n);
  } finally {
    db.close();
  }
}

describe("audit-trim", () => {
  it("is in the usage, takes --dry-run alone, and refuses anything else", async () => {
    const s = await site();
    const help = (await run(s.env, ["--help"])).lines.join("\n");
    for (const t of ["audit-trim [--dry-run | --force]", "audit-hold --workspace <workspace id> on|off", "audit-hold list"]) expect(help).toContain(t);
    for (const argv of [["audit-trim", "--dry-run", "--dry-run"], ["audit-trim", "now"], ["audit-hold"], ["audit-hold", "--workspace", "ws_1", "on"], ["audit-hold", "--workspace", s.a], ["audit-hold", "--workspace", s.a, "yes"], ["audit-hold", "list", "all"], ["audit-hold", s.a, "on"]]) {
      expect((await run(s.env, argv)).code, argv.join(" ")).toBe(2);
    }
    expect(signins(s.dir)).toBe(65);
  });

  it("no route reaches it: only the admin command and the Worker's scheduled handler use the trim, and nothing else names the holds", () => {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts") && /audit-trim\.ts"|audit_hold\b|DELETE FROM audit\b/.test(readFileSync(p, "utf8"))) users.push(p.slice(root.length).replace(/\\/g, "/"));
      }
    };
    walk(root);
    // The viewer reads whether a workspace is held, to give its card no period (rework round 4, H5): a read, never the trim.
    expect(users.sort()).toEqual(["audit-trim.ts", "audit-view.ts", "cloudflare/entry.ts", "node/admin.ts"]);
    const view = readFileSync(join(root, "audit-view.ts"), "utf8");
    expect((view.match(/audit_hold\b/g) ?? []).length, "the viewer names the holds once, in its one read").toBe(1);
    expect(view).toContain('SELECT 1 AS x FROM audit_hold WHERE workspace_id = ?');
    expect(view).not.toMatch(/(INSERT|UPDATE|DELETE)[^;]*audit_hold|audit-trim\.ts"|DELETE FROM audit\b/);
    // In the Worker's entry it is the scheduled handler's alone: the fetch handler never calls it.
    const entry = readFileSync(join(root, "cloudflare/entry.ts"), "utf8");
    const fetchPart = entry.slice(entry.indexOf("  fetch(request: Request"));
    expect(fetchPart).not.toMatch(/AuditTrim|auditTrim/);
  });

  it("its two settings are read by this command only, and cleared from the shell like every other", () => {
    for (const name of ["AUDIT_KEEP_DAYS", "AUDIT_TRIM"]) {
      expect(ADMIN_SETTINGS).toContain(name);
      expect(NODE_SETTINGS).not.toContain(name);
    }
  });

  it("without AUDIT_TRIM=on, or with --dry-run, it deletes nothing and counts what it would", async () => {
    const s = await site();
    for (const env of [s.env, { ...s.env, AUDIT_TRIM: "off" }, { ...s.env, AUDIT_TRIM: "yes" }]) {
      const r = await run(env, ["audit-trim"]);
      expect(r.code).toBe(0);
      expect(r.lines[0]).toBe("Audit trim is off (AUDIT_TRIM is not on): nothing was deleted.");
      expect(r.lines).toContain("Audit rows that would be deleted: 60.");
    }
    const dry = await run({ ...s.env, AUDIT_TRIM: "on" }, ["audit-trim", "--dry-run"]);
    expect(dry.lines[0]).toBe("Audit trim, dry run: nothing was deleted.");
    expect(dry.lines).toContain("Audit rows that would be deleted: 60.");
    expect(signins(s.dir)).toBe(65);
  });

  it("with AUDIT_TRIM=on it deletes what is due, skips a held workspace, and prints counts only", async () => {
    const s = await site();
    const held = await run(s.env, ["audit-hold", "--workspace", s.a, "on"]);
    expect(held.code).toBe(0);
    expect(held.lines[0]).toMatch(new RegExp(`^Audit hold on for ${s.a} since \\d{4}-\\d\\d-\\d\\dT`));
    expect((await run(s.env, ["audit-hold", "--workspace", s.a, "on"])).lines[0]).toMatch(/is already on hold, since .*\. Nothing was changed\.$/);
    const r = await run({ ...s.env, AUDIT_TRIM: " ON " }, ["audit-trim"]);
    expect(r.code).toBe(0);
    expect(r.lines.slice(0, 2)).toEqual([TRIM_SOURCE.settings, "Audit trim done."]);
    expect(r.lines).toContain("Audit rows deleted: 30.");
    expect(r.lines).toContain("Older audit rows kept because their workspace is on hold: 30 (workspaces on hold: 1).");
    expect(r.lines.join("\n")).not.toMatch(/ws_|aud_|signin/);
    expect(signins(s.dir)).toBe(35);
    // The list, then off, then the next run takes the rest.
    const list = await run(s.env, ["audit-hold", "list"]);
    expect(list.lines).toEqual([expect.stringMatching(new RegExp(`^${s.a}  held since .*  workspace exists  31 audit rows$`))]);
    expect((await run(s.env, ["audit-hold", "--workspace", s.a, "off"])).lines).toEqual([HOLD_SAID.off(s.a)]);
    expect((await run(s.env, ["audit-hold", "--workspace", s.a, "off"])).lines).toEqual([HOLD_SAID.notHeld(s.a)]);
    expect((await run(s.env, ["audit-hold", "list"])).lines).toEqual([HOLD_SAID.none]);
    expect((await run({ ...s.env, AUDIT_TRIM: "on" }, ["audit-trim"])).lines).toContain("Audit rows deleted: 30.");
    expect(signins(s.dir)).toBe(5);
  });

  it("refuses an unknown workspace id, and an AUDIT_KEEP_DAYS outside 30 to 3650 deletes nothing", async () => {
    const s = await site();
    expect(await run(s.env, ["audit-hold", "--workspace", "ws_" + "f".repeat(24), "on"])).toEqual({ code: 1, lines: [HOLD_SAID.unknown] });
    for (const keep of ["29", "3651", "off", "365 days"]) {
      const r = await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_KEEP_DAYS: keep }, ["audit-trim"]);
      expect(r.code).toBe(1);
      expect(r.lines).toEqual([TRIM_SOURCE.settings, "audit trim: AUDIT_KEEP_DAYS is not a whole number of days from 30 to 3650, so nothing was deleted. Correct or remove the line."]);
    }
    // 500 days keeps the rows that are 400 days old.
    expect((await run({ ...s.env, AUDIT_TRIM: "on", AUDIT_KEEP_DAYS: "500" }, ["audit-trim"])).lines).toContain("Audit rows deleted: 0.");
    expect(signins(s.dir)).toBe(65);
  });

  it("on a database without the hold's migration it says to update first and changes nothing", async () => {
    const s = await site((f) => f < "0029");
    for (const argv of [["audit-trim"], ["audit-hold", "list"], ["audit-hold", "--workspace", s.a, "on"]]) {
      expect(await run({ ...s.env, AUDIT_TRIM: "on" }, argv)).toEqual({ code: 1, lines: ["The database is from an older version. Update the site first."] });
    }
    expect(signins(s.dir)).toBe(65);
  });

  it("two trims at once on two connections to the same file delete every due row once, and nothing else", async () => {
    const s = await site();
    await run(s.env, ["audit-hold", "--workspace", s.b, "on"]);
    const one = new NodeDb(join(s.dir, "db.sqlite"));
    const two = new NodeDb(join(s.dir, "db.sqlite"));
    try {
      const deps = (db: NodeDb): Deps => ({ db, drafts: none, pub: none, config: { publicImageBase: "", setupCode: null }, now: () => Date.now() });
      // Small batches, and each connection waits for the other between them.
      const trims = [one, two].map(async (db) => {
        const d = deps(db);
        const slow: Deps = { ...d, db: { ...d.db, all: d.db.all.bind(d.db), first: d.db.first.bind(d.db), batch: d.db.batch.bind(d.db), run: async (sql, p) => (await new Promise((r) => setTimeout(r, 1)), db.run(sql, p)) } };
        return auditTrim(slow, { keepDays: 365, remove: true, batch: 3 });
      });
      const [x, y] = await Promise.all(trims);
      expect(x.deleted + y.deleted).toBe(40);
      expect(x.deleted).toBeGreaterThan(0);
      expect(y.deleted).toBeGreaterThan(0);
    } finally {
      one.close();
      two.close();
    }
    expect(signins(s.dir)).toBe(25);
  });
});

describe("audit-trim's guards", () => {
  it("refuses a large trim without --allow-large, and takes it with the flag for that run only", async () => {
    const s = await site();
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    await insert(db, 1200, Date.now() - OLD, null);
    db.close();
    const env = { ...s.env, AUDIT_TRIM: "on" };
    const refused = await run(env, ["audit-trim"]);
    expect(refused.code).toBe(1);
    expect(refused.lines[1]).toMatch(/^Audit trim refused: 1260 of the 1265 audit rows no hold keeps are due, more than half, .* run audit-trim --allow-large once\.$/);
    expect(signins(s.dir)).toBe(1265);
    for (const argv of [["audit-trim", "--allow-large", "--allow-large"], ["audit-trim", "--allow-large=yes"]]) expect((await run(env, argv)).code, argv.join(" ")).toBe(2);
    const dry = await run(env, ["audit-trim", "--dry-run", "--allow-large"]);
    expect(dry.lines[0]).toBe("Audit trim, dry run: nothing was deleted.");
    expect(signins(s.dir)).toBe(1265);
    const ok = await run(env, ["audit-trim", "--allow-large"]);
    expect(ok.code).toBe(0);
    expect(ok.lines).toContain("Audit rows deleted: 1260.");
    expect(signins(s.dir)).toBe(5);
    expect((await run(env, ["--help"])).lines.join("\n")).toContain("audit-trim [--dry-run | --force] [--allow-large]");
  });

  it("--future shows the rows dated more than a day after the clock, counts and times only, changes nothing, and goes with no other flag", async () => {
    const s = await site();
    const none = await run(s.env, ["audit-trim", "--future"]);
    expect(none.code).toBe(0);
    expect(none.lines).toEqual([expect.stringMatching(/^No audit row is dated more than a day after the clock \(\d{4}-\d\d-\d\dT[^)]*Z\)\. Nothing was changed\.$/)]);
    const db = new NodeDb(join(s.dir, "db.sqlite"));
    const ahead = Date.now() + 700 * DAY_MS;
    await insert(db, 2, ahead, s.a);
    await insert(db, 1, ahead + 5 * DAY_MS, null);
    db.close();
    const env = { ...s.env, AUDIT_TRIM: "on" };
    const r = await run(env, ["audit-trim", "--future"]);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      expect.stringMatching(new RegExp(`^Audit rows dated more than a day after the clock \\(\\d{4}-[^)]*Z\\): 3, the earliest ${new Date(ahead).toISOString()}, the latest ${new Date(ahead + 5 * DAY_MS).toISOString()}\\. Nothing was changed\\.$`)),
    ]);
    expect(r.lines.join("\n")).not.toMatch(/ws_|aud_|signin/);
    expect(signins(s.dir)).toBe(68);
    // The trim itself refuses with the count and both ends.
    const refused = await run(env, ["audit-trim"]);
    expect(refused.code).toBe(1);
    expect(refused.lines[1]).toMatch(/^Audit trim refused: 3 audit rows are dated more than a day after this run's clock .* audit-trim --future shows their times/);
    expect(signins(s.dir)).toBe(68);
    for (const argv of [["audit-trim", "--future", "--dry-run"], ["audit-trim", "--future", "--allow-large"], ["audit-trim", "--future", "--future"]]) expect((await run(env, argv)).code, argv.join(" ")).toBe(2);
    expect((await run(env, ["--help"])).lines.join("\n")).toContain("audit-trim --future");
  });

  it("says where AUDIT_TRIM=on came from before it deletes: the settings file through cpanel.sh, process 1 when run as its own file", async () => {
    const s = await site();
    const lines: string[] = [];
    // Run as its own file: the command's own environment does not count, process 1's does.
    await runAdmin(["audit-trim"], { ...s.env, AUDIT_TRIM: "on" }, (l) => lines.push(l), { auditTrim: { trim: undefined, keep: undefined, source: "process-one" } });
    expect(lines[0]).toBe("Audit trim is off (AUDIT_TRIM is not on): nothing was deleted.");
    expect(signins(s.dir)).toBe(65);
    lines.length = 0;
    await runAdmin(["audit-trim"], s.env, (l) => lines.push(l), { auditTrim: { trim: "on", keep: undefined, source: "process-one" } });
    expect(lines[0]).toBe(TRIM_SOURCE.processOne);
    expect(signins(s.dir)).toBe(5);
    const viaFile = await run({ ...s.env, AUDIT_TRIM: "on" }, ["audit-trim"]);
    expect(viaFile.lines[0]).toBe(TRIM_SOURCE.settings);
  });

  it("when process 1 cannot be read it says it could not tell what the running app uses, points to cpanel.sh admin, and deletes nothing", async () => {
    const s = await site();
    // The command has checked the migrations by then, so the line claims only that nothing was deleted.
    expect(TRIM_SOURCE.unknown).toBe(
      "audit-trim could not tell what the running app uses for AUDIT_TRIM and AUDIT_KEEP_DAYS: run as its own file it reads them only from the environment of process 1, which here cannot be read or is not the app's own server. Nothing was deleted. On shared hosting run it as cpanel.sh admin audit-trim, which reads the settings file.",
    );
    for (const argv of [["audit-trim"], ["audit-trim", "--dry-run"], ["audit-trim", "--allow-large"]]) {
      const lines: string[] = [];
      const code = await runAdmin(argv, { ...s.env, AUDIT_TRIM: "on" }, (l) => lines.push(l), { auditTrim: { source: "process-one-unknown" } });
      expect([code, lines], argv.join(" ")).toEqual([1, [TRIM_SOURCE.unknown]]);
      expect(lines.join("\n")).not.toContain("Audit trim is off");
    }
    expect(signins(s.dir)).toBe(65);
    // --future needs neither setting, so it still answers.
    const lines: string[] = [];
    expect(await runAdmin(["audit-trim", "--future"], s.env, (l) => lines.push(l), { auditTrim: { source: "process-one-unknown" } })).toBe(0);
    expect(lines[0]).toMatch(/^No audit row is dated more than a day after the clock/);
  });

  it("tells a process 1 it cannot read from one that has no such line", () => {
    const env = (pairs: string[]) => Buffer.from(pairs.join("\0") + "\0");
    const at = (cmd: string[], environ: string[] | null, platform: NodeJS.Platform = "linux", pid = 42) => ({
      pid,
      platform,
      read: (p: string) => {
        if (p === "/proc/1/cmdline") return Buffer.from(cmd.join("\0"));
        if (environ === null) throw new Error("EACCES");
        return env(environ);
      },
    });
    const app = ["node", "dist/node/entry.js"];
    const names = ["AUDIT_TRIM", "AUDIT_KEEP_DAYS"];
    expect(processOneSettings(names, at(app, ["AUDIT_TRIM=on"]))).toEqual({ AUDIT_TRIM: "on", AUDIT_KEEP_DAYS: undefined });
    expect(processOneSettings(names, at(app, []))).toEqual({ AUDIT_TRIM: undefined, AUDIT_KEEP_DAYS: undefined });
    for (const unknown of [at(app, null), at(["bash"], ["AUDIT_TRIM=on"]), at(app, ["AUDIT_TRIM=on"], "win32"), at(app, ["AUDIT_TRIM=on"], "linux", 1)]) expect(processOneSettings(names, unknown)).toBeNull();
    expect(auditTrimFromProcessOne(at(app, null))).toEqual({ source: "process-one-unknown" });
    expect(auditTrimFromProcessOne(at(app, ["AUDIT_KEEP_DAYS=400"]))).toEqual({ trim: undefined, keep: "400", source: "process-one" });
  });

  it("reads a setting of process 1 only from the app's own server, only on Linux, never from itself", () => {
    const env = (pairs: string[]) => Buffer.from(pairs.join("\0") + "\0");
    const at = (cmd: string[], environ: string[], platform: NodeJS.Platform = "linux", pid = 42) => ({
      pid,
      platform,
      read: (p: string) => (p === "/proc/1/cmdline" ? Buffer.from(cmd.join("\0")) : env(environ)),
    });
    const app = ["node", "dist/node/entry.js"];
    expect(processOneSetting("AUDIT_TRIM", at(app, ["AUDIT_TRIM=on", "X=1"]))).toBe("on");
    expect(processOneSetting("AUDIT_TRIM", at(app, ["X=1"]))).toBeUndefined();
    expect(processOneSetting("AUDIT_TRIM", at(["bash"], ["AUDIT_TRIM=on"]))).toBeUndefined();
    expect(processOneSetting("AUDIT_TRIM", at(app, ["AUDIT_TRIM=on"], "win32"))).toBeUndefined();
    expect(processOneSetting("AUDIT_TRIM", at(app, ["AUDIT_TRIM=on"], "linux", 1))).toBeUndefined();
  });

  it("audit-hold on names the rows no hold keeps, and the refusal of an unknown id says they may be trimmed already", async () => {
    const s = await site();
    const r = await run(s.env, ["audit-hold", "--workspace", s.a, "on"]);
    expect(r.lines[1]).toBe(HOLD_NOT_HELD);
    expect(HOLD_SAID.unknown).toBe("No workspace and no audit row has that id, or its rows were already trimmed. Nothing was changed.");
  });
});
