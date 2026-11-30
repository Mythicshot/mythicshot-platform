// The audit trim and the hold (0.1.78, src/audit-trim.ts), on both targets, with a clock that
// moves only when told: the setting's bounds, the boundary day, the batches, a held workspace
// (also one put on hold after its rows became old, between two batches, and one whose account
// was deleted), the mode that only counts, two runs at once, a run stopped half-way, and the
// lines, which hold counts and times only. No route is involved: none reaches any of this.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount, seedWorkspace } from "#harness";
import {
  ALLOW_DUE_UNUSABLE,
  AUDIT_ALLOW_DUE_SETTING,
  AUDIT_KEEP_SETTING,
  DEFAULT_KEEP_DAYS,
  ALL_DUE_REFUSED,
  FUTURE_REFUSED,
  HOLD_NOT_HELD,
  KEEP_UNUSABLE,
  LARGE_REFUSED,
  NODE_MAX_BATCHES,
  MAX_KEEP_DAYS,
  MIN_KEEP_DAYS,
  TRIM_BATCH,
  TRIM_MIN_CALLS,
  TRIM_NO_ROOM,
  TRIM_OFF_UNREAD,
  auditTrim,
  auditTrimLines,
  auditTrimSwitchedOn,
  auditTrimWithinBudget,
  futureAuditRows,
  keepDaysSetting,
  listAuditHolds,
  setAuditHold,
} from "../src/audit-trim.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { DAY_MS } from "../src/lifetimes.ts";
import type { Db, Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { ORIGIN, send } from "./bundle.ts";

const T0 = Date.UTC(2027, 5, 1, 12, 0);
const YEAR = DEFAULT_KEEP_DAYS * DAY_MS;

async function world() {
  const ctx = await makeDeps();
  let now = T0;
  ctx.deps.now = () => now;
  return { ...ctx, at: (ms: number) => (now = ms), now: () => now };
}

let rowN = 0;
/** Inserts `n` audit rows at `at` for the workspace (null for none): their ids. */
async function rows(deps: Deps, n: number, at: number, workspaceId: string | null): Promise<string[]> {
  const first = rowN;
  rowN += n;
  await deps.db.run(
    "WITH RECURSIVE k(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM k WHERE i + 1 < ?) INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) SELECT printf('aud_%024x', i), ?, 'signin', NULL, ?, NULL, NULL FROM k",
    [first, first + n, at, workspaceId],
  );
  return Array.from({ length: n }, (_, j) => "aud_" + (first + j).toString(16).padStart(24, "0"));
}

const ids = async (deps: Deps) => (await deps.db.all<{ id: string }>("SELECT id FROM audit WHERE event = 'signin' ORDER BY id")).map((r) => r.id);
const count = async (deps: Deps, sql = "SELECT count(*) AS n FROM audit WHERE event = 'signin'", params: (string | number)[] = []) => (await deps.db.first<{ n: number }>(sql, params))!.n;
const trimRows = (deps: Deps) => deps.db.all<{ event: string; workspace_id: string | null; detail: string | null }>("SELECT event, workspace_id, detail FROM audit WHERE event LIKE 'audit_%' ORDER BY at, id");
const on = (keepDays: number | null = DEFAULT_KEEP_DAYS, extra: { batch?: number; maxBatches?: number } = {}) => ({ keepDays, remove: true, ...extra });

/** A database that fails the test if it is used at all. */
function untouchableDb(): Db {
  const used = async (): Promise<never> => {
    throw new Error("the database was used");
  };
  return { all: used, first: used, run: used, batch: used };
}

/** The database with `hook` run after each DELETE FROM audit statement, which it is given the number of. */
function afterDeletes(db: Db, hook: (n: number, changes: number) => Promise<void>): Db {
  let n = 0;
  return {
    all: (sql, params) => db.all(sql, params),
    first: (sql, params) => db.first(sql, params),
    run: async (sql, params) => {
      const r = await db.run(sql, params);
      if (sql.startsWith("DELETE FROM audit WHERE")) await hook(++n, r.changes);
      return r;
    },
    batch: (stmts) => db.batch(stmts),
  };
}

describe("the setting", () => {
  it(`${AUDIT_KEEP_SETTING} is 30 to 3650 whole days, 365 when unset or empty, and anything else deletes nothing`, () => {
    expect([MIN_KEEP_DAYS, DEFAULT_KEEP_DAYS, MAX_KEEP_DAYS]).toEqual([30, 365, 3650]);
    expect(keepDaysSetting(undefined)).toBe(365);
    expect(keepDaysSetting(null)).toBe(365);
    expect(keepDaysSetting("")).toBe(365);
    expect(keepDaysSetting("   ")).toBe(365);
    expect(keepDaysSetting("30")).toBe(30);
    expect(keepDaysSetting(" 730 ")).toBe(730);
    expect(keepDaysSetting("0365")).toBe(365);
    expect(keepDaysSetting("3650")).toBe(3650);
    expect(keepDaysSetting(400)).toBe(400);
    for (const bad of ["29", "0", "1", "3651", "99999", "off", "365d", "-30", "36.5", "1e3", "on", -1, 36.5, true, {}]) expect(keepDaysSetting(bad), String(bad)).toBeNull();
  });

  it("AUDIT_TRIM is on only for on, in any case with spaces around it", () => {
    for (const yes of ["on", "ON", " On "]) expect(auditTrimSwitchedOn(yes)).toBe(true);
    for (const no of [undefined, null, "", "off", "yes", "1", "true", "o n", 1, true]) expect(auditTrimSwitchedOn(no)).toBe(false);
  });

  it("a value outside the bounds deletes nothing and says the one line, which never holds the value", async () => {
    const w = await world();
    await rows(w.deps, 3, T0 - 2 * YEAR, null);
    for (const keepDays of [null, 29, 3651, 0]) {
      const s = await auditTrim(w.deps, on(keepDays));
      expect(s.mode).toBe("refused");
      expect(auditTrimLines(s)).toEqual([KEEP_UNUSABLE]);
    }
    expect(await count(w.deps)).toBe(3);
    const said: string[] = [];
    await auditTrimWithinBudget(w.deps, { keep: "3651", trim: "on" }, (l) => said.push(l));
    expect(said).toEqual([KEEP_UNUSABLE]);
    expect(said.join("\n")).not.toContain("3651");
    expect(await count(w.deps)).toBe(3);
  });
});

describe("what is deleted", () => {
  it("the boundary: a row older than the days kept goes, one exactly that old or newer stays", async () => {
    const w = await world();
    const [older] = await rows(w.deps, 1, T0 - YEAR - 1, null);
    const [exactly] = await rows(w.deps, 1, T0 - YEAR, null);
    const [newer] = await rows(w.deps, 1, T0 - YEAR + 1, null);
    const [today] = await rows(w.deps, 1, T0, null);
    const s = await auditTrim(w.deps, on());
    expect([s.mode, s.deleted, s.cutoff, s.oldestKept]).toEqual(["deleted", 1, T0 - YEAR, T0 - YEAR]);
    expect(await ids(w.deps)).toEqual([exactly, newer, today]);
    expect(await ids(w.deps)).not.toContain(older);
    // One millisecond later the row that was exactly a year old is due.
    w.at(T0 + 1);
    expect((await auditTrim(w.deps, on())).deleted).toBe(1);
    expect(await ids(w.deps)).toEqual([newer, today]);
    // Another number of days moves the boundary with it.
    expect((await auditTrim(w.deps, on(30))).deleted).toBe(1);
    expect(await ids(w.deps)).toEqual([today]);
  });

  it("deletes in batches, oldest first, each one statement of at most the batch size", async () => {
    const w = await world();
    expect(TRIM_BATCH).toBe(500);
    await rows(w.deps, 1203, T0 - 2 * YEAR, null);
    const keep = await rows(w.deps, 5, T0 - DAY_MS, null);
    const sizes: number[] = [];
    const db = w.deps.db;
    w.deps.db = afterDeletes(db, async (_n, changes) => void sizes.push(changes));
    // Most of the record is due: past the sanity bound only with --allow-large.
    const s = await auditTrim(w.deps, { ...on(), allowLarge: true });
    expect(sizes).toEqual([500, 500, 203]);
    expect([s.deleted, s.stoppedEarly]).toEqual([1203, false]);
    expect(await ids(w.deps)).toEqual(keep);
    // The trim itself is recorded: counts only.
    expect(await trimRows(w.deps)).toEqual([{ event: "audit_trimmed", workspace_id: null, detail: '{"rows":1203,"keep_days":365}' }]);
    // Nothing more is due: one statement that takes nothing, and no second record.
    sizes.length = 0;
    expect((await auditTrim(w.deps, on())).deleted).toBe(0);
    expect(sizes).toEqual([0]);
    expect((await trimRows(w.deps)).length).toBe(1);
  });

  it("the oldest go first: a run cut short by its cap leaves the newest of the due rows", async () => {
    const w = await world();
    const oldest = await rows(w.deps, 10, T0 - 3 * YEAR, null);
    const old = await rows(w.deps, 10, T0 - 2 * YEAR, null);
    const s = await auditTrim(w.deps, { ...on(DEFAULT_KEEP_DAYS, { batch: 4, maxBatches: 3 }), allowLarge: true });
    expect([s.deleted, s.stoppedEarly]).toEqual([12, true]);
    expect(await ids(w.deps)).toEqual([...oldest, ...old].slice(12));
    expect(auditTrimLines(s).at(-1)).toBe("The trim stopped before it was done; the next run goes on.");
    expect((await auditTrim(w.deps, { ...on(DEFAULT_KEEP_DAYS, { batch: 4 }), allowLarge: true })).deleted).toBe(8);
    expect(await ids(w.deps)).toEqual([]);
  });

  it("never deletes a row of any other table, nor a new row of the audit record", async () => {
    const w = await world();
    const a = await seedAccount(w.deps);
    const tables = async () => {
      const names = (await w.deps.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name <> 'audit' ORDER BY name")).map((t) => t.name);
      const out: Record<string, unknown[]> = {};
      for (const n of names) out[n] = await w.deps.db.all(`SELECT * FROM "${n}"`);
      return out;
    };
    await rows(w.deps, 20, T0 - 2 * YEAR, a.workspaceId);
    const recent = await rows(w.deps, 3, T0 - 10 * DAY_MS, a.workspaceId);
    const before = await tables();
    expect((await auditTrim(w.deps, on())).deleted).toBe(20);
    expect(await tables()).toEqual(before);
    expect(await ids(w.deps)).toEqual(recent);
  });
});

describe("the hold", () => {
  it("rows of a held workspace stay however old; the others' and those of no workspace go", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    const b = await seedWorkspace(w.deps, "B");
    const heldOld = await rows(w.deps, 7, T0 - 2 * YEAR, a.workspaceId);
    await rows(w.deps, 5, T0 - 2 * YEAR, b.workspaceId);
    await rows(w.deps, 4, T0 - 2 * YEAR, null);
    const recent = await rows(w.deps, 2, T0, b.workspaceId);
    expect(await setAuditHold(w.deps, a.workspaceId, true)).toEqual({ ok: true, changed: true, heldSince: T0 });
    const s = await auditTrim(w.deps, on());
    expect([s.deleted, s.held, s.holds, s.oldestKept]).toEqual([9, 7, 1, T0 - 2 * YEAR]);
    expect(await ids(w.deps)).toEqual([...heldOld, ...recent]);
    expect(auditTrimLines(s)).toContain("Older audit rows kept because their workspace is on hold: 7 (workspaces on hold: 1).");
    // Off again: they go at the next run.
    expect(await setAuditHold(w.deps, a.workspaceId, false)).toEqual({ ok: true, changed: true, heldSince: T0 });
    expect((await auditTrim(w.deps, on())).deleted).toBe(7);
    expect(await ids(w.deps)).toEqual(recent);
  });

  it("a hold set after the rows became old keeps them, as does one set between two batches", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    const b = await seedWorkspace(w.deps, "B");
    // A year and more has passed: the rows are due, and a count says so.
    await rows(w.deps, 6, T0 - 400 * DAY_MS, null);
    const aRows = await rows(w.deps, 6, T0 - 400 * DAY_MS, a.workspaceId);
    expect((await auditTrim(w.deps, { keepDays: DEFAULT_KEEP_DAYS, remove: false })).wouldDelete).toBe(12);
    await setAuditHold(w.deps, a.workspaceId, true);
    expect((await auditTrim(w.deps, { keepDays: DEFAULT_KEEP_DAYS, remove: false })).wouldDelete).toBe(6);
    // Every row no hold keeps is due: past the sanity bound only with --allow-large.
    expect((await auditTrim(w.deps, { ...on(), allowLarge: true })).deleted).toBe(6);
    expect(await ids(w.deps)).toEqual(aRows);

    // B's rows are being deleted, 3 a batch, when the operator puts B on hold after the first batch.
    const bRows = await rows(w.deps, 9, T0 - 500 * DAY_MS, b.workspaceId);
    const db = w.deps.db;
    w.deps.db = afterDeletes(db, async (n) => {
      if (n === 1) await setAuditHold({ ...w.deps, db }, b.workspaceId, true);
    });
    // B's rows are every unheld row but the trim's own record: past the sanity bound only with --allow-large.
    const s = await auditTrim(w.deps, { ...on(DEFAULT_KEEP_DAYS, { batch: 3 }), allowLarge: true });
    w.deps.db = db;
    expect(s.deleted).toBe(3);
    expect(s.held).toBe(12);
    expect(await ids(w.deps)).toEqual([...aRows, ...bRows.slice(3)]);
  });

  it("a hold on the workspace of a deleted account keeps its remaining rows; the delete leaves the hold alone", async () => {
    const w = await world();
    const admin = await seedAccount(w.deps, { admin: true });
    const target = await seedAccount(w.deps);
    const old = await rows(w.deps, 4, T0 - 2 * YEAR, target.workspaceId);
    await rows(w.deps, 2, T0 - 2 * YEAR, admin.workspaceId);
    expect((await setAuditHold(w.deps, target.workspaceId, true)).ok).toBe(true);

    const made = await redeemSignInCode(w.deps, await createSignInCode(w.deps, admin.userId), null, null);
    const headers = { cookie: `${SESSION_COOKIE}=${made!.secret}`, "x-csrf-token": await csrfFor(made!.secret), origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
    expect((await send(w.deps, "POST", `/api/v1/admin/accounts/${target.userId}/disable`, { headers })).status).toBe(204);
    let r = await send(w.deps, "DELETE", `/api/v1/admin/accounts/${target.userId}`, { headers, body: JSON.stringify({ username: target.email }) });
    for (let i = 0; r.status === 202 && i < 20; i++) {
      w.at(w.now() + 100);
      r = await send(w.deps, "DELETE", `/api/v1/admin/accounts/${target.userId}`, { headers, body: JSON.stringify({ username: target.email }) });
    }
    expect([r.status, r.json]).toEqual([200, { deleted: true }]);
    expect(await count(w.deps, "SELECT count(*) AS n FROM workspace WHERE id = ?", [target.workspaceId])).toBe(0);
    // Its 4 old rows, and the hold's own record, the disable and the delete.
    expect(await listAuditHolds(w.deps)).toEqual([{ workspaceId: target.workspaceId, heldSince: T0, exists: false, rows: 4 + 3 }]);

    const s = await auditTrim(w.deps, on());
    expect([s.deleted, s.held]).toEqual([2, 4]);
    for (const id of old) expect(await ids(w.deps)).toContain(id);
    // The deleted workspace's id can be put on hold again, or taken off: its rows still name it.
    expect(await setAuditHold(w.deps, target.workspaceId, false)).toEqual({ ok: true, changed: true, heldSince: T0 });
    expect(await setAuditHold(w.deps, target.workspaceId, true)).toEqual(expect.objectContaining({ ok: true, changed: true }));
  });

  it("is refused for an id of the wrong shape and for one no workspace and no row names; on twice and off twice change nothing more", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    expect(await setAuditHold(w.deps, "ws_1", true)).toEqual({ ok: false, problem: "bad_id" });
    expect(await setAuditHold(w.deps, "WS_" + "a".repeat(24), true)).toEqual({ ok: false, problem: "bad_id" });
    expect(await setAuditHold(w.deps, "ws_" + "f".repeat(24), true)).toEqual({ ok: false, problem: "unknown" });
    expect(await setAuditHold(w.deps, "ws_" + "f".repeat(24), false)).toEqual({ ok: true, changed: false, heldSince: null });
    expect(await setAuditHold(w.deps, a.workspaceId, true)).toEqual({ ok: true, changed: true, heldSince: T0 });
    w.at(T0 + 3 * DAY_MS);
    expect(await setAuditHold(w.deps, a.workspaceId, true)).toEqual({ ok: true, changed: false, heldSince: T0 });
    expect(await setAuditHold(w.deps, a.workspaceId, false)).toEqual({ ok: true, changed: true, heldSince: T0 });
    expect(await setAuditHold(w.deps, a.workspaceId, false)).toEqual({ ok: true, changed: false, heldSince: null });
    // Each change is recorded against the workspace, so a hold's own record is held with it.
    expect(await trimRows(w.deps)).toEqual([
      { event: "audit_hold_on", workspace_id: a.workspaceId, detail: null },
      { event: "audit_hold_off", workspace_id: a.workspaceId, detail: '{"days":3}' },
    ]);
    expect(await listAuditHolds(w.deps)).toEqual([]);
  });

  it("two holds of the same workspace at the same moment write one hold and one record", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    const both = await Promise.all([setAuditHold(w.deps, a.workspaceId, true), setAuditHold(w.deps, a.workspaceId, true)]);
    expect(both.every((r) => r.ok)).toBe(true);
    expect(await count(w.deps, "SELECT count(*) AS n FROM audit_hold")).toBe(1);
    expect(await count(w.deps, "SELECT count(*) AS n FROM audit WHERE event = 'audit_hold_on'")).toBe(1);
  });
});

describe("off, the dry run, overlap and interruption", () => {
  it("off (or a dry run) deletes nothing and counts what it would delete", async () => {
    const w = await world();
    await rows(w.deps, 8, T0 - 2 * YEAR, null);
    await rows(w.deps, 2, T0, null);
    const before = await ids(w.deps);
    const off = await auditTrim(w.deps, { keepDays: DEFAULT_KEEP_DAYS, remove: false, why: "off" });
    expect([off.mode, off.deleted, off.wouldDelete, off.oldestKept]).toEqual(["counted", 0, 8, T0]);
    expect(auditTrimLines(off)).toEqual([
      "Audit trim is off (AUDIT_TRIM is not on): nothing was deleted.",
      `Audit rows are kept for 365 days: rows from before ${new Date(T0 - YEAR).toISOString()} are due.`,
      "Audit rows that would be deleted: 8.",
      "Older audit rows kept because their workspace is on hold: 0 (workspaces on hold: 0).",
      `Oldest audit row kept: ${new Date(T0).toISOString()}.`,
    ]);
    const dry = await auditTrim(w.deps, { keepDays: DEFAULT_KEEP_DAYS, remove: false, why: "dry_run" });
    expect(auditTrimLines(dry)[0]).toBe("Audit trim, dry run: nothing was deleted.");
    expect(await ids(w.deps)).toEqual(before);
    expect(await trimRows(w.deps)).toEqual([]);
    // The scheduled handler's run with the var unset, or anything but on, does not even read the
    // table: no daily scan of the record for a trim that is off. One line says so.
    const untouched = { ...w.deps, db: untouchableDb() };
    for (const trim of [undefined, "off", "yes"]) {
      const said: string[] = [];
      const r = await auditTrimWithinBudget(untouched, { keep: undefined, trim, allowDue: "lots" }, (l) => said.push(l));
      expect([r.summary, r.calls]).toEqual([null, 0]);
      expect(said).toEqual([TRIM_OFF_UNREAD]);
    }
    expect(TRIM_OFF_UNREAD).toBe("Audit trim is off (AUDIT_TRIM is not on): nothing was read or deleted.");
    // An AUDIT_KEEP_DAYS it cannot use still says its line, without reading either.
    const said: string[] = [];
    await auditTrimWithinBudget(untouched, { keep: "1", trim: undefined }, (l) => said.push(l));
    expect(said).toEqual([KEEP_UNUSABLE]);
    expect(await ids(w.deps)).toEqual(before);
  });

  it("on a Worker invocation without room for the probe and one delete, it reads nothing and says so", async () => {
    const w = await world();
    await rows(w.deps, 8, T0 - 2 * YEAR, null);
    await rows(w.deps, 2, T0, null);
    expect(TRIM_MIN_CALLS).toBe(5);
    const said: string[] = [];
    const none = await auditTrimWithinBudget({ ...w.deps, db: untouchableDb() }, { keep: undefined, trim: "on" }, (l) => said.push(l), SUBREQUEST_BUDGET - TRIM_MIN_CALLS + 1);
    expect([none.summary, none.calls]).toEqual([null, 0]);
    expect(said).toEqual([TRIM_NO_ROOM]);
    expect(TRIM_NO_ROOM).toBe("audit trim: the steps before it left too little of this run's call budget, so it read and deleted nothing; the next run goes on.");
    // Just enough room: it runs, and stays within the budget.
    const spent = SUBREQUEST_BUDGET - TRIM_MIN_CALLS;
    const some = await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on" }, () => {}, spent);
    expect(some.summary!.deleted).toBe(8);
    expect(spent + some.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });

  it("the lines hold counts and times only, never an id or a row's content", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "Secret name");
    await rows(w.deps, 3, T0 - 2 * YEAR, a.workspaceId);
    await setAuditHold(w.deps, a.workspaceId, true);
    const text = auditTrimLines(await auditTrim(w.deps, on())).join("\n");
    expect(text).not.toContain(a.workspaceId);
    expect(text).not.toMatch(/aud_|signin|Secret/);
  });

  it("two runs at once split the work: every due row goes once, no other row goes", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    await rows(w.deps, 300, T0 - 2 * YEAR, null);
    const held = await rows(w.deps, 20, T0 - 2 * YEAR, a.workspaceId);
    const recent = await rows(w.deps, 10, T0 - DAY_MS, null);
    await setAuditHold(w.deps, a.workspaceId, true);
    const [x, y] = await Promise.all([auditTrim(w.deps, on(DEFAULT_KEEP_DAYS, { batch: 25 })), auditTrim(w.deps, on(DEFAULT_KEEP_DAYS, { batch: 25 }))]);
    expect(x.deleted + y.deleted).toBe(300);
    expect(await ids(w.deps)).toEqual([...held, ...recent]);
  });

  it("a run stopped half-way leaves only due rows, and the next run finishes", async () => {
    const w = await world();
    await rows(w.deps, 50, T0 - 2 * YEAR, null);
    const recent = await rows(w.deps, 5, T0 - DAY_MS, null);
    const db = w.deps.db;
    w.deps.db = afterDeletes(db, async (n) => {
      if (n === 2) throw new Error("the process stopped");
    });
    await expect(auditTrim(w.deps, on(DEFAULT_KEEP_DAYS, { batch: 10 }))).rejects.toThrow("the process stopped");
    w.deps.db = db;
    // Two batches went (the second was written before the stop); the rest are still there, all due.
    expect(await count(w.deps)).toBe(30 + 5);
    expect((await auditTrim(w.deps, on(DEFAULT_KEEP_DAYS, { batch: 10 }))).deleted).toBe(30);
    expect(await ids(w.deps)).toEqual(recent);
  });

  it("on a Worker invocation it stays within the call budget and goes on at the next", async () => {
    const w = await world();
    await rows(w.deps, 40 * TRIM_BATCH, T0 - 2 * YEAR, null);
    const said: string[] = [];
    const first = await auditTrimWithinBudget(w.deps, { keep: "365", trim: "on", allowDue: String(40 * TRIM_BATCH) }, (l) => said.push(l));
    expect(first.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(first.summary!.stoppedEarly).toBe(true);
    expect(first.summary!.deleted).toBeGreaterThan(0);
    expect(said.at(-1)).toBe("The trim stopped before it was done; the next run goes on.");
    let total = first.summary!.deleted;
    // The var may be no more than the rows the record holds, so it is lowered as the rows go: the
    // first value is now more than are left, and lets nothing through.
    const stale = await auditTrimWithinBudget(w.deps, { keep: "365", trim: "on", allowDue: String(40 * TRIM_BATCH) }, () => {});
    expect([stale.summary!.refusal, stale.summary!.deleted, stale.summary!.allow]).toEqual(["large", 0, "unusable"]);
    for (let i = 0; i < 5 && total < 40 * TRIM_BATCH; i++) {
      const next = await auditTrimWithinBudget(w.deps, { keep: "365", trim: "on", allowDue: String(await count(w.deps)) }, () => {});
      expect(next.calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
      total += next.summary!.deleted;
    }
    expect(total).toBe(40 * TRIM_BATCH);
    expect(await count(w.deps)).toBe(0);
  });
});

/** A stand-in for a D1 binding over the harness's database: just what src/cloudflare/db.ts asks of one. */
function d1Over(db: Db) {
  const stmt = (sql: string, params: (string | number | null)[] = []) => ({
    sql,
    params,
    bind: (...p: (string | number | null)[]) => stmt(sql, p),
    all: async () => ({ results: await db.all(sql, params) }),
    first: async () => db.first(sql, params),
    run: async () => ({ meta: { changes: (await db.run(sql, params)).changes } }),
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: { sql: string; params: (string | number | null)[] }[]) => db.batch(list.map((s) => ({ sql: s.sql, params: s.params }))) };
}

describe("the audit trim on Workers", () => {
  it("the scheduled handler runs it after the two sweeps, without billing, deleting only with AUDIT_TRIM=on, and logs counts only", async () => {
    const w = await world();
    await rows(w.deps, 12, Date.now() - 2 * YEAR, null);
    const recent = await rows(w.deps, 2, Date.now(), null);
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as {
      scheduledAuditTrim(env: Record<string, unknown>): Promise<{ mode: string; deleted: number; wouldDelete: number } | null>;
      default: { scheduled(c: unknown, env: Record<string, unknown>, ctx: unknown): Promise<void> };
      runScheduledSteps(steps: unknown, env: Record<string, unknown>): Promise<void>;
      scheduledStepsFor(env: Record<string, unknown>): unknown;
    };
    const untouchable = new Proxy({}, { get: () => { throw new Error("a file store was used"); } });
    const env = { DB: d1Over(w.deps.db), DRAFTS: untouchable, PUB: untouchable };
    const logged: string[] = [];
    const errors: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
    try {
      // Unset: it reads nothing at all, and the invocation does not fail.
      const unread = { ...env, DB: d1Over(untouchableDb()) };
      expect(await entry.scheduledAuditTrim(unread)).toBeNull();
      // The trim reads nothing; the monitor, the handler's first step, fails on this database, and the invocation says so.
      await expect(entry.runScheduledSteps(entry.scheduledStepsFor(unread), unread)).rejects.toThrow("scheduled: 2 of 5 steps failed"); // the monitor and the upload clean-up, which reads the table on every Worker (card U3)
      expect(await count(w.deps)).toBe(14);
      // A setting of the billing sweep that cannot be used stops that sweep, never the trim.
      await entry.runScheduledSteps(entry.scheduledStepsFor({ ...env, STRIPE_API_KEY: "rk_test_FAKE", AUDIT_TRIM: "on" }), { ...env, STRIPE_API_KEY: "rk_test_FAKE", AUDIT_TRIM: "on" });
    } finally {
      console.log = log;
      console.error = error;
    }
    expect(await ids(w.deps)).toEqual(recent);
    expect(logged).toContain(TRIM_OFF_UNREAD);
    expect(logged).not.toContain("Audit rows that would be deleted: 12.");
    expect(logged).toContain("Audit rows deleted: 12.");
    expect(errors).toContain("billing sweep: a setting cannot be used; nothing was swept");
    for (const line of [...logged, ...errors]) expect(line).not.toMatch(/rk_test_FAKE|aud_/);
  });
});

describe("the scheduled handler with the trim off and room left", () => {
  it("the monitor and both sweeps run on the database without a failure, the trim has room, and with AUDIT_TRIM off it touches nothing", async () => {
    const w = await world();
    await rows(w.deps, 3, Date.now() - 2 * YEAR, null);
    // Every statement the handler sends, in order.
    const sent: string[] = [];
    const logging: Db = {
      all: (q, p) => (sent.push(q), w.deps.db.all(q, p)),
      first: (q, p) => (sent.push(q), w.deps.db.first(q, p)),
      run: (q, p) => (sent.push(q), w.deps.db.run(q, p)),
      batch: (b) => (b.forEach((x) => sent.push(x.sql)), w.deps.db.batch(b)),
    };
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { default: { scheduled(c: unknown, env: Record<string, unknown>, ctx: unknown): Promise<void> }; runScheduledSteps(steps: unknown, env: Record<string, unknown>): Promise<void>; scheduledStepsFor(env: Record<string, unknown>): unknown };
    const untouchable = new Proxy({}, { get: () => { throw new Error("a file store was used"); } });
    const logged: string[] = [];
    const errors: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
    try {
      // No step fails: the invocation resolves.
      await entry.runScheduledSteps(entry.scheduledStepsFor({ DB: d1Over(logging), DRAFTS: untouchable, PUB: untouchable }), { DB: d1Over(logging), DRAFTS: untouchable, PUB: untouchable });
    } finally {
      console.log = log;
      console.error = error;
    }
    expect(errors.filter((e) => e.startsWith("scheduled:"))).toEqual([]);
    // The earlier steps used the database (the monitor stored its results) and left room.
    expect(sent.some((q) => q.includes("monitor_check"))).toBe(true);
    expect(sent.length).toBeLessThan(SUBREQUEST_BUDGET);
    // The trim, off, said so and sent nothing: no statement touched the record or its holds.
    expect(logged).toContain(TRIM_OFF_UNREAD);
    expect(sent.filter((q) => /\baudit_hold\b|DELETE FROM audit\b|FROM audit\b/.test(q))).toEqual([]);
    expect(await count(w.deps)).toBe(3);
  });
});

describe("the sanity bound (a wrong clock makes every row look old)", () => {
  it("a clock two years ahead: most rows look due, so it refuses and deletes nothing", async () => {
    const w = await world();
    await rows(w.deps, 1200, T0 - 30 * DAY_MS, null);
    w.at(T0 + 2 * YEAR);
    const s = await auditTrim(w.deps, on());
    expect([s.mode, s.refusal, s.deleted, s.wouldDelete, s.total]).toEqual(["counted", "large", 0, 1200, 1200]);
    expect(auditTrimLines(s)[0]).toBe(LARGE_REFUSED("node", 1200, 1200, T0 + 2 * YEAR));
    expect(await count(w.deps)).toBe(1200);
    expect(await trimRows(w.deps)).toEqual([]);
  });

  it("a first run on an old install refuses without --allow-large and deletes with it; under 1,000 rows or half due it never asks", async () => {
    const w = await world();
    await rows(w.deps, 800, T0 - 3 * YEAR, null);
    const recent = await rows(w.deps, 300, T0 - DAY_MS, null);
    expect((await auditTrim(w.deps, on())).refusal).toBe("large");
    expect(await count(w.deps)).toBe(1100);
    const s = await auditTrim(w.deps, { ...on(), allowLarge: true });
    expect([s.mode, s.refusal, s.deleted]).toEqual(["deleted", null, 800]);
    expect(await ids(w.deps)).toEqual(recent);
    // 999 rows, all due: under the large bound, but every row it could delete is due, so it refuses too.
    const v = await world();
    await rows(v.deps, 999, T0 - 2 * YEAR, null);
    expect((await auditTrim(v.deps, on())).refusal).toBe("all_due");
    expect((await auditTrim(v.deps, { ...on(), allowLarge: true })).deleted).toBe(999);
    // 999 rows, all but one due: under the bound.
    const t = await world();
    await rows(t.deps, 998, T0 - 2 * YEAR, null);
    await rows(t.deps, 1, T0, null);
    expect((await auditTrim(t.deps, on())).deleted).toBe(998);
    // 1,000 rows, exactly half due: not more than half.
    const u = await world();
    await rows(u.deps, 500, T0 - 2 * YEAR, null);
    await rows(u.deps, 500, T0, null);
    expect((await auditTrim(u.deps, on())).deleted).toBe(500);
  });

  it("on Workers the bound gives way only to AUDIT_TRIM_ALLOW_DUE of at least the rows due, never to anything else", async () => {
    const w = await world();
    await rows(w.deps, 1200, T0 - 2 * YEAR, null);
    const said: string[] = [];
    const r = await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on" }, (l) => said.push(l));
    expect(r.summary!.refusal).toBe("large");
    expect(said[0]).toBe(LARGE_REFUSED("worker", 1200, 1200, T0));
    for (const allow of ["1199", "1201", "lots", "", "-1", "on"]) expect((await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on", allowDue: allow }, () => {})).summary!.refusal, allow).toBe("large");
    expect(await count(w.deps)).toBe(1200);
    const ok: string[] = [];
    const done = await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on", allowDue: "1200" }, (l) => ok.push(l));
    expect([done.summary!.refusal, done.summary!.deleted]).toEqual([null, 1200]);
    expect(ok).toContain(`${AUDIT_ALLOW_DUE_SETTING} is set: remove it once the rows due are back to a day's worth.`);
    expect(ok).not.toContain(ALLOW_DUE_UNUSABLE);
  });

  it(`${AUDIT_ALLOW_DUE_SETTING} above the rows the record holds, or not a whole number, is unusable: it lets nothing through, and one line says so`, async () => {
    const w = await world();
    await rows(w.deps, 1200, T0 - 2 * YEAR, null);
    expect(ALLOW_DUE_UNUSABLE).toBe(`audit trim: ${AUDIT_ALLOW_DUE_SETTING} is set but cannot be used (a whole number of rows, no more than the audit rows no hold keeps), so it lets nothing through.`);
    for (const allow of ["1201", "99999999", "lots", "-1", "1e9"]) {
      const said: string[] = [];
      const r = await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on", allowDue: allow }, (l) => said.push(l));
      expect([r.summary!.refusal, r.summary!.deleted, r.summary!.allow], allow).toEqual(["large", 0, "unusable"]);
      expect(said.filter((l) => l === ALLOW_DUE_UNUSABLE).length, allow).toBe(1);
      expect(said.join("\n"), allow).not.toContain("is set: remove it");
      expect(said.join("\n"), allow).not.toContain(allow);
    }
    // The same cap on the option itself.
    expect((await auditTrim(w.deps, { ...on(), allowLarge: 1201 })).refusal).toBe("large");
    expect(await count(w.deps)).toBe(1200);
    // Unset, or empty, says nothing of it.
    for (const allowDue of [undefined, "", "  "]) {
      const said: string[] = [];
      const r = await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on", allowDue }, (l) => said.push(l));
      expect(r.summary!.allow).toBe("none");
      expect(said).not.toContain(ALLOW_DUE_UNUSABLE);
      expect(said.join("\n")).not.toContain("is set");
    }
    // Held rows do not raise the cap: 500 held beside 1,200 unheld leave it at 1,200. (A new world
    // last: on Workers it empties the one database.)
    const h = await world();
    const a = await seedWorkspace(h.deps, "A");
    await rows(h.deps, 500, T0 - 2 * YEAR, a.workspaceId);
    await setAuditHold(h.deps, a.workspaceId, true);
    await rows(h.deps, 1200, T0 - 2 * YEAR, null);
    const held = await auditTrimWithinBudget(h.deps, { keep: undefined, trim: "on", allowDue: "1300" }, () => {});
    expect([held.summary!.refusal, held.summary!.deleted, held.summary!.allow]).toEqual(["large", 0, "unusable"]);
    expect((await auditTrimWithinBudget(h.deps, { keep: undefined, trim: "on", allowDue: "1200" }, () => {})).summary!.deleted).toBe(1200);
  });

  it("a row more than a day in the future of the clock refuses, whatever is allowed, and says how many, from when to when, and both ways it comes about", async () => {
    const w = await world();
    await rows(w.deps, 10, T0 - 2 * YEAR, null);
    await rows(w.deps, 2, T0 + DAY_MS + 1, null);
    await rows(w.deps, 1, T0 + 3 * YEAR, null);
    // Exactly a day ahead is not counted among them.
    await rows(w.deps, 1, T0 + DAY_MS, null);
    for (const opts of [on(), { ...on(), allowLarge: true as const }, { ...on(), allowLarge: 1_000_000 }]) {
      const s = await auditTrim(w.deps, opts);
      expect([s.mode, s.refusal, s.deleted, s.ahead, s.aheadFirst, s.newest]).toEqual(["counted", "future", 0, 3, T0 + DAY_MS + 1, T0 + 3 * YEAR]);
      expect(auditTrimLines(s)[0]).toBe(FUTURE_REFUSED("node", 3, T0 + DAY_MS + 1, T0 + 3 * YEAR, T0));
    }
    expect(await count(w.deps)).toBe(14);
    // The line names the count and both ends, and both causes: a clock wrong now, or one that was wrong when the rows were written.
    expect(FUTURE_REFUSED("node", 3, T0 + DAY_MS + 1, T0 + 3 * YEAR, T0)).toBe(
      `Audit trim refused: 3 audit rows are dated more than a day after this run's clock (${new Date(T0).toISOString()}), the earliest ${new Date(T0 + DAY_MS + 1).toISOString()}, the latest ${new Date(T0 + 3 * YEAR).toISOString()}. Nothing was deleted. Either the clock is wrong now: put it right and run it again. Or it was ahead when those rows were written and is right now: then the trim deletes nothing while they are there; audit-trim --future shows their times, and the README (How long it is kept) says how to go on.`,
    );
    expect(FUTURE_REFUSED("worker", 1, T0 + 2 * DAY_MS, T0 + 2 * DAY_MS, T0)).toBe(
      `Audit trim refused: 1 audit row is dated more than a day after this run's clock (${new Date(T0).toISOString()}), the earliest ${new Date(T0 + 2 * DAY_MS).toISOString()}, the latest ${new Date(T0 + 2 * DAY_MS).toISOString()}. Nothing was deleted. Either the clock is wrong now: put it right and run it again. Or it was ahead when those rows were written and is right now: then the trim deletes nothing while they are there; the README (How long it is kept) says how to go on.`,
    );
    // The read-only view: counts and times only, nothing changed.
    expect(await futureAuditRows(w.deps)).toEqual({ count: 3, first: T0 + DAY_MS + 1, last: T0 + 3 * YEAR, now: T0 });
    expect(await count(w.deps)).toBe(14);
    expect(await futureAuditRows((await world()).deps)).toEqual({ count: 0, first: null, last: null, now: T0 });
    // Rows written while the clock was two years ahead, the clock put right since: still refused, with the same line, never deleted.
    const c = await world();
    await rows(c.deps, 5, T0 - 2 * YEAR, null);
    await rows(c.deps, 4, T0 + 2 * YEAR, null);
    const after = await auditTrim(c.deps, on());
    expect([after.refusal, after.ahead, after.deleted]).toEqual(["future", 4, 0]);
    expect(await count(c.deps)).toBe(9);
    // Exactly a day ahead is still allowed.
    const v = await world();
    await rows(v.deps, 3, T0 - 2 * YEAR, null);
    await rows(v.deps, 1, T0 + DAY_MS, null);
    expect((await auditTrim(v.deps, on())).deleted).toBe(3);
  });

  it("a small install: 900 rows with the clock two years ahead are all due, so it refuses whatever the size", async () => {
    const w = await world();
    await rows(w.deps, 900, T0 - 30 * DAY_MS, null);
    w.at(T0 + 2 * YEAR);
    const s = await auditTrim(w.deps, on());
    expect([s.mode, s.refusal, s.deleted, s.wouldDelete, s.total, s.unheld]).toEqual(["counted", "all_due", 0, 900, 900, 900]);
    expect(auditTrimLines(s)[0]).toBe(ALL_DUE_REFUSED("node", 900, T0 + 2 * YEAR));
    expect(ALL_DUE_REFUSED("node", 900, T0 + 2 * YEAR)).toBe(
      `Audit trim refused: all 900 audit rows no hold keeps are due, as a clock set too far ahead would also make them. Nothing was deleted. The clock says ${new Date(T0 + 2 * YEAR).toISOString()}: check the server's clock, then run audit-trim --allow-large once.`,
    );
    expect(await count(w.deps)).toBe(900);
    // The same ways through as the large rule: --allow-large on Node, AUDIT_TRIM_ALLOW_DUE of at least the rows due on Workers.
    const said: string[] = [];
    expect((await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on", allowDue: "899" }, (l) => said.push(l))).summary!.refusal).toBe("all_due");
    expect(said[0]).toBe(ALL_DUE_REFUSED("worker", 900, T0 + 2 * YEAR));
    expect(await count(w.deps)).toBe(900);
    expect((await auditTrimWithinBudget(w.deps, { keep: undefined, trim: "on", allowDue: "900" }, () => {})).summary!.deleted).toBe(900);
    // An empty record refuses nothing.
    const e = await world();
    expect((await auditTrim(e.deps, on())).refusal).toBeNull();
  });

  it("a quiet install: the trim's own bookkeeping rows never make it refuse, and never hide a wrong clock", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    await rows(w.deps, 5, T0 - 2 * YEAR, a.workspaceId);
    await setAuditHold(w.deps, a.workspaceId, true);
    // The last trim, a year and more ago: its own audit_trimmed row is now the only unheld row, and due.
    await w.deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES ('aud_trim_old', ?, 'audit_trimmed', NULL, NULL, NULL, '{\"rows\":3}')", [T0 - 400 * DAY_MS]);
    const s = await auditTrim(w.deps, on());
    expect([s.refusal, s.deleted]).toEqual([null, 1]);
    expect(await count(w.deps, "SELECT count(*) AS n FROM audit WHERE id = 'aud_trim_old'")).toBe(0);
    // Nothing new since, and the clock moves on: a daily run keeps going without a refusal.
    w.at(T0 + 400 * DAY_MS);
    expect((await auditTrim(w.deps, on())).refusal).toBeNull();
    expect(await count(w.deps)).toBe(5);
    // Old rows of the trim's own beside rows that are all due still refuse, as without them.
    const v = await world();
    await rows(v.deps, 900, T0 - 30 * DAY_MS, null);
    await v.deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES ('aud_trim_new', ?, 'audit_trimmed', NULL, NULL, NULL, '{\"rows\":3}')", [T0 + 2 * YEAR - 3 * DAY_MS]);
    v.at(T0 + 2 * YEAR - 2 * DAY_MS);
    // A fresh audit_trimmed row does not dilute it: the 900 rows are all due.
    const t = await auditTrim(v.deps, on());
    expect([t.refusal, t.deleted]).toEqual(["all_due", 0]);
    expect(await count(v.deps)).toBe(900);
  });

  it("held rows do not dilute the bound: 2,000 held and 1,500 unheld rows all due refuse", async () => {
    const w = await world();
    const a = await seedWorkspace(w.deps, "A");
    await rows(w.deps, 2000, T0 - 2 * YEAR, a.workspaceId);
    await setAuditHold(w.deps, a.workspaceId, true);
    await rows(w.deps, 1500, T0 - 2 * YEAR, null);
    const s = await auditTrim(w.deps, on());
    // The hold's own record is a held row too.
    expect([s.refusal, s.deleted, s.wouldDelete, s.total, s.unheld]).toEqual(["large", 0, 1500, 3501, 1500]);
    expect(auditTrimLines(s)[0]).toBe(LARGE_REFUSED("node", 1500, 1500, T0));
    expect(LARGE_REFUSED("node", 1500, 1500, T0)).toBe(
      `Audit trim refused: 1500 of the 1500 audit rows no hold keeps are due, more than half, as a clock set too far ahead would also make them. Nothing was deleted. The clock says ${new Date(T0).toISOString()}: check the server's clock, then run audit-trim --allow-large once.`,
    );
    expect(await count(w.deps)).toBe(3500);
    // More than half of the unheld rows due, though not of all rows: refused as well.
    await rows(w.deps, 1000, T0, null);
    expect((await auditTrim(w.deps, on())).refusal).toBe("large");
    expect((await auditTrim(w.deps, { ...on(), allowLarge: true })).deleted).toBe(1500);
  });

  it("a count-only run says when a deleting run would refuse", async () => {
    const w = await world();
    await rows(w.deps, 1200, T0 - 2 * YEAR, null);
    const s = await auditTrim(w.deps, { keepDays: DEFAULT_KEEP_DAYS, remove: false, why: "dry_run" });
    expect(s.refusal).toBe("large");
    expect(auditTrimLines(s)).toContain(`A run that deletes would refuse: ${LARGE_REFUSED("node", 1200, 1200, T0)}`);
  });

  it(`a run on Node stops after ${NODE_MAX_BATCHES} batches and the next goes on`, async () => {
    expect(NODE_MAX_BATCHES).toBe(200);
    const w = await world();
    await rows(w.deps, 25, T0 - 2 * YEAR, null);
    await rows(w.deps, 1, T0, null);
    const s = await auditTrim(w.deps, { ...on(DEFAULT_KEEP_DAYS, { batch: 2 }) });
    expect([s.deleted, s.stoppedEarly]).toEqual([25, false]);
    await rows(w.deps, 450, T0 - 2 * YEAR, null);
    const t = await auditTrim(w.deps, { ...on(DEFAULT_KEEP_DAYS, { batch: 2, maxBatches: NODE_MAX_BATCHES }), allowLarge: true });
    expect([t.deleted, t.stoppedEarly]).toEqual([400, true]);
    expect((await auditTrim(w.deps, { ...on(DEFAULT_KEEP_DAYS, { batch: 2, maxBatches: NODE_MAX_BATCHES }), allowLarge: true })).deleted).toBe(50);
  });
});

describe("what the hold says", () => {
  it("on says which rows no hold can keep; the refusal of an unknown id says its rows may be trimmed already", () => {
    expect(HOLD_NOT_HELD).toBe("Rows that name no workspace (a visitor's link and sign-in on a shared tour, a checkout that matched no workspace) are not held.");
  });
});

describe("the scheduled handler's steps", () => {
  type Entry = {
    runScheduledSteps(steps: { name: string; run: (env: Record<string, unknown>, used: { calls: number }) => Promise<unknown> }[], env: Record<string, unknown>): Promise<void>;
    scheduledStepsFor(env: Record<string, unknown>): { name: string; run: (env: Record<string, unknown>, used: { calls: number }) => Promise<unknown> }[];
    SCHEDULED_FAILED: (n: number, of: number) => string;
    scheduledAuditTrim(env: Record<string, unknown>, used: { calls: number }): Promise<unknown>;
    default: { scheduled(c: unknown, env: Record<string, unknown>, ctx: unknown): Promise<void> };
  };
  const load = import.meta.glob("../src/cloudflare/entry.ts");
  const entryOf = async () => (await load["../src/cloudflare/entry.ts"]()) as Entry;
  async function quietly<T>(work: () => Promise<T>): Promise<{ result: T | Error; logged: string[]; errors: string[] }> {
    const logged: string[] = [];
    const errors: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void errors.push(a.map(String).join(" "));
    try {
      return { result: await work(), logged, errors };
    } catch (err) {
      return { result: err as Error, logged, errors };
    } finally {
      console.log = log;
      console.error = error;
    }
  }

  it("runs every step when one throws, names it, counts its whole share as spent, and rejects with one fixed line", async () => {
    const entry = await entryOf();
    const seen: number[] = [];
    const steps = [
      { name: "the first step", run: async (_e: unknown, used: { calls: number }) => { seen.push(used.calls); used.calls += 4; } },
      { name: "the second step", run: async (_e: unknown, used: { calls: number }) => { seen.push(used.calls); throw new Error("rk_test_SECRET in a message"); } },
      { name: "the third step", run: async (_e: unknown, used: { calls: number }) => { seen.push(used.calls); } },
    ];
    const r = await quietly(() => entry.runScheduledSteps(steps, {}));
    expect(r.result).toBeInstanceOf(Error);
    expect((r.result as Error).message).toBe(entry.SCHEDULED_FAILED(1, 3));
    expect(entry.SCHEDULED_FAILED(1, 3)).toBe("scheduled: 1 of 3 steps failed; the lines above name it");
    expect(seen).toEqual([0, 4, 4 + SUBREQUEST_BUDGET]);
    expect(r.errors).toEqual(["scheduled: the second step stopped on an unexpected error"]);
    for (const line of [...r.logged, ...r.errors, (r.result as Error).message]) expect(line).not.toContain("SECRET");
  });

  it("a database without the hold table: the trim says so in a fixed line, the sweeps still run, and the invocation fails", async () => {
    const w = await world();
    await w.deps.db.run("DROP TABLE audit_hold");
    const entry = await entryOf();
    const untouchable = new Proxy({}, { get: () => { throw new Error("a file store was used"); } });
    const env = { DB: d1Over(w.deps.db), DRAFTS: untouchable, PUB: untouchable, AUDIT_TRIM: "on" };
    const r = await quietly(() => entry.runScheduledSteps(entry.scheduledStepsFor(env), env));
    expect(r.result).toBeInstanceOf(Error);
    // The monitor, the two sweeps, the upload clean-up (nothing without the signing settings) and the trim: only the trim failed.
    expect((r.result as Error).message).toBe(entry.SCHEDULED_FAILED(1, 5));
    expect(r.errors).toContain("audit trim: the audit hold table is missing: apply the migrations");
    expect(r.errors).toContain("scheduled: the audit trim stopped on an unexpected error");
    // The two sweeps before it ran: the storage sweep's line is there.
    expect(r.logged).toContain("Mail is off, so no storage mail was sent. Nothing was changed.");
    // With AUDIT_TRIM not on, an install that has not applied migration 0029 has no failed run.
    const off = await quietly(() => entry.runScheduledSteps(entry.scheduledStepsFor({ ...env, AUDIT_TRIM: undefined }), { ...env, AUDIT_TRIM: undefined }));
    expect(off.result).toBeUndefined();
    expect(off.errors).toEqual([]);
    expect(off.logged).toContain("Audit trim is off (AUDIT_TRIM is not on): nothing was read or deleted.");
  });

  it("a step after a failed one: the trim, finding no room left, reads nothing", async () => {
    const entry = await entryOf();
    const steps = [
      { name: "the first step", run: async () => { throw new Error("stopped"); } },
      { name: "the trim", run: async (env: Record<string, unknown>, used: { calls: number }) => entry.scheduledAuditTrim(env, used) },
    ];
    const env = { DB: d1Over(untouchableDb()), AUDIT_TRIM: "on" };
    const r = await quietly(() => entry.runScheduledSteps(steps, env));
    expect((r.result as Error).message).toBe(entry.SCHEDULED_FAILED(1, 2));
    expect(r.logged).toContain(TRIM_NO_ROOM);
    expect(r.errors).toEqual(["scheduled: the first step stopped on an unexpected error"]);
  });
});
