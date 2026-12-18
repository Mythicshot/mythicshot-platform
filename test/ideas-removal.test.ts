// Removing an account and the ideas board (Plan 22, migration 0052; the owner's approved rule): its votes are
// deleted and its ideas stay with no author, on every path that removes an account, on both targets. There is one
// such path in code: the last batch of src/account-removal.ts (finalStatements), which an admin's delete and the
// billing sweep's removal of a dormant account both end in; a workspace is removed only with its one account, in
// that same batch. The sweep's removal of a workspace's content keeps the account, so it touches nothing here.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { readTarget, work } from "../src/account-removal.ts";
import { ideaStatements, isBeforeIdeas } from "../src/idea-removal.ts";
import type { Config, Deps } from "../src/ports.ts";
import { SWEEP_ACTOR } from "../src/removal-rules.ts";
import { send, type Call } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";

const T0 = 1_800_000_000_000;
const ON: Partial<Config> = { ideasBoard: true };
const JSON_HEADERS = { "content-type": "application/json" };

type Person = { userId: string; workspaceId: string; email: string; username: string; headers: Record<string, string> };

/**
 * A board with the admin, the account to remove (`gone`) and another (`stays`): `gone` posted a public idea, a
 * waiting one and a declined one, and voted for `stays`'s public idea; `stays` voted for `gone`'s public idea.
 */
async function world(deps: Deps) {
  let now = T0;
  deps.now = () => now;
  const person = async (username: string, admin = false): Promise<Person> => {
    const a = await seedAccount(deps, { username, admin });
    return { ...a, username, headers: (await sessionOf(deps, a.userId)).headers };
  };
  const ask = (who: Person, method: string, path: string, json?: unknown): Promise<Call> =>
    send(deps, method, path, { headers: { ...who.headers, ...(json === undefined ? {} : JSON_HEADERS) }, body: json === undefined ? undefined : JSON.stringify(json) });
  const admin = await person("boss", true);
  const gone = await person("gone");
  const stays = await person("stays");
  const post = async (who: Person, title: string) => {
    now += 1;
    const r = await ask(who, "POST", "/api/v1/ideas", { title, body: "Body", area: "other" });
    expect(r.status, r.text).toBe(201);
    return r.json.id as string;
  };
  const ideas = { public: await post(gone, "Gone's public"), waiting: await post(gone, "Gone's waiting"), declined: await post(gone, "Gone's declined"), theirs: await post(stays, "Stays' public") };
  for (const id of [ideas.public, ideas.theirs]) expect((await ask(admin, "POST", `/api/v1/admin/ideas/${id}/approve`)).status).toBe(200);
  expect((await ask(admin, "POST", `/api/v1/admin/ideas/${ideas.declined}/decline`, { reason: "No." })).status).toBe(200);
  expect((await ask(gone, "PUT", `/api/v1/ideas/${ideas.theirs}/vote`)).status).toBe(200);
  expect((await ask(stays, "PUT", `/api/v1/ideas/${ideas.public}/vote`)).status).toBe(200);
  return { deps, admin, gone, stays, ideas, ask };
}

type World = Awaited<ReturnType<typeof world>>;

/** The board's rows, as the checks after a removal read them. */
async function boardOf(deps: Deps) {
  return {
    ideas: await deps.db.all<{ id: string; title: string; state: string; author_id: string | null }>("SELECT id, title, state, author_id FROM idea ORDER BY created_at"),
    votes: await deps.db.all<{ idea_id: string; user_id: string }>("SELECT idea_id, user_id FROM idea_vote ORDER BY idea_id, user_id"),
    changes: await deps.db.all("SELECT * FROM idea_change ORDER BY at, field"),
  };
}

/** What every removal of `gone` must leave: its votes gone, its ideas kept as they were with no author, everyone else's untouched. */
async function expectRemoved(w: World, before: Awaited<ReturnType<typeof boardOf>>) {
  const after = await boardOf(w.deps);
  expect(await w.deps.db.first("SELECT id FROM user WHERE id = ?", [w.gone.userId])).toBeNull();
  expect(after.votes).toEqual(before.votes.filter((v) => v.user_id !== w.gone.userId));
  expect(after.votes.some((v) => v.user_id === w.gone.userId)).toBe(false);
  expect(after.ideas).toEqual(before.ideas.map((i) => (i.author_id === w.gone.userId ? { ...i, author_id: null } : i)));
  expect(after.ideas.filter((i) => i.author_id === null).map((i) => i.id).sort()).toEqual([w.ideas.public, w.ideas.waiting, w.ideas.declined].sort());
  expect(after.changes).toEqual(before.changes);
  // The public board: the idea is still there, with one vote fewer each way; nothing names the account.
  const list = await send(w.deps, "GET", "/api/v1/ideas");
  expect(list.json.ideas.map((i: { id: string; votes: number }) => [i.id, i.votes]).sort()).toEqual(
    [
      [w.ideas.public, 1],
      [w.ideas.theirs, 1],
    ].sort(),
  );
  for (const n of [w.gone.userId, w.gone.email, w.gone.username, w.gone.workspaceId]) expect(list.text.includes(n), n).toBe(false);
  // The other account still sees its own idea as its own, and its vote for the removed account's idea stands.
  const mine = await w.ask(w.stays, "GET", "/api/v1/ideas/mine");
  expect(mine.json.ideas.map((i: { id: string }) => i.id)).toEqual([w.ideas.theirs]);
  expect((await w.ask(w.stays, "GET", `/api/v1/ideas/${w.ideas.public}`)).json.voted).toBe(true);
}

describe("removing an account and the ideas board", () => {
  it("an admin's delete: the account's votes are deleted, its ideas stay with no author, and nothing else of the board changes", { timeout: 120_000 }, async () => {
    const { deps } = await makeDeps(ON);
    const w = await world(deps);
    const before = await boardOf(deps);
    expect(before.votes.filter((v) => v.user_id === w.gone.userId)).toHaveLength(4);
    expect((await w.ask(w.admin, "POST", `/api/v1/admin/accounts/${w.gone.userId}/disable`)).status).toBe(204);
    // Disabling changes nothing of the board: the account may come back.
    expect(await boardOf(deps)).toEqual(before);
    let r: Call;
    do r = await w.ask(w.admin, "DELETE", `/api/v1/admin/accounts/${w.gone.userId}`, { username: "gone" });
    while (r.status === 202);
    expect([r.status, r.json]).toEqual([200, { deleted: true }]);
    // Its workspace went with it, in the same batch.
    expect(await deps.db.first("SELECT id FROM workspace WHERE id = ?", [w.gone.workspaceId])).toBeNull();
    await expectRemoved(w, before);
    // A new account can post and vote as before.
    expect((await w.ask(w.stays, "DELETE", `/api/v1/ideas/${w.ideas.public}/vote`)).json).toEqual({ id: w.ideas.public, voted: false, votes: 0 });
  });

  it("the billing sweep's removal of a dormant account (its own path into the same last batch) does the same", { timeout: 120_000 }, async () => {
    const { deps } = await makeDeps(ON);
    const w = await world(deps);
    const before = await boardOf(deps);
    await deps.db.batch([
      { sql: "UPDATE user SET status = 'disabled' WHERE id = ?", params: [w.gone.userId] },
      { sql: "INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", params: [w.gone.userId, w.gone.workspaceId, SWEEP_ACTOR, T0] },
    ]);
    const t = await readTarget(deps, w.gone.userId);
    expect(t).not.toBeNull();
    expect(await work(deps, () => 0, t!, SWEEP_ACTOR)).toBe("deleted");
    expect(await deps.db.first("SELECT id FROM workspace WHERE id = ?", [w.gone.workspaceId])).toBeNull();
    await expectRemoved(w, before);
  });

  it("the billing sweep's removal of a workspace's content keeps the account, and so its ideas, author and votes", { timeout: 120_000 }, async () => {
    const { deps } = await makeDeps(ON);
    const w = await world(deps);
    const before = await boardOf(deps);
    await deps.db.batch([
      { sql: "UPDATE user SET status = 'disabled' WHERE id = ?", params: [w.gone.userId] },
      { sql: "INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at, keeps_account) VALUES (?, ?, ?, 0, ?, 1)", params: [w.gone.userId, w.gone.workspaceId, SWEEP_ACTOR, T0] },
    ]);
    const t = await readTarget(deps, w.gone.userId);
    expect(await work(deps, () => 0, t!, SWEEP_ACTOR, true)).toBe("deleted");
    expect(await deps.db.first("SELECT status FROM user WHERE id = ?", [w.gone.userId])).toEqual({ status: "active" });
    expect(await boardOf(deps)).toEqual(before);
  });

  it("the database itself refuses to delete an account that still has a vote or an idea: no path can leave an id naming nobody", async () => {
    const { deps } = await makeDeps(ON);
    const w = await world(deps);
    const all = await boardOf(deps);
    // Everything else of the account and its workspace out of the way, so only the board's rows refer to it.
    const del = (sql: string) => ({ sql, params: [w.gone.userId] });
    const rest = ["session", "signin_code", "signin_method", "membership", "email_change", "terms_agreement", "api_token"].map((table) => del(`DELETE FROM ${table} WHERE user_id = ?`));
    await expect(deps.db.batch([...rest, del("DELETE FROM idea_vote WHERE user_id = ?"), del("DELETE FROM user WHERE id = ?")]), "ideas left").rejects.toThrow(/FOREIGN KEY/i);
    await expect(deps.db.batch([...rest, del("UPDATE idea SET author_id = NULL WHERE author_id = ?"), del("DELETE FROM user WHERE id = ?")]), "votes left").rejects.toThrow(/FOREIGN KEY/i);
    expect(await boardOf(deps)).toEqual(all);
    await deps.db.batch([...rest, ...ideaStatements(w.gone.userId), del("DELETE FROM user WHERE id = ?")]);
    expect(await deps.db.first("SELECT id FROM user WHERE id = ?", [w.gone.userId])).toBeNull();
  });

  it("on a database before migration 0052 a delete still finishes, without the board's statements; the migration then adds the empty tables", { timeout: 120_000 }, async () => {
    const before = await makeDepsBefore((name) => name < "0052");
    const deps = before.deps;
    const admin = await seedAccount(deps, { username: "boss", admin: true });
    const gone = await seedAccount(deps, { username: "gone" });
    const headers = { ...(await sessionOf(deps, admin.userId)).headers, ...JSON_HEADERS };
    expect((await send(deps, "POST", `/api/v1/admin/accounts/${gone.userId}/disable`, { headers })).status).toBe(204);
    let r: Call;
    do r = await send(deps, "DELETE", `/api/v1/admin/accounts/${gone.userId}`, { headers, body: JSON.stringify({ username: "gone" }) });
    while (r.status === 202);
    expect([r.status, r.json]).toEqual([200, { deleted: true }]);
    expect(await before.migrate()).toEqual(["0052_ideas.sql"]);
    expect(await deps.db.all("SELECT count(*) AS n FROM idea")).toEqual([{ n: 0 }]);
  });

  it("the board's statements are named by the account's id alone, and a database without the board's tables is told apart from any other failure", () => {
    const uid = `usr_${"a".repeat(24)}`;
    expect(ideaStatements(uid)).toEqual([
      { sql: "DELETE FROM idea_vote WHERE user_id = ?", params: [uid] },
      { sql: "UPDATE idea SET author_id = NULL WHERE author_id = ?", params: [uid] },
    ]);
    for (const m of ["no such table: idea_vote", "D1_ERROR: no such table: idea: SQLITE_ERROR", "no such table: main.idea"]) expect(isBeforeIdeas(new Error(m)), m).toBe(true);
    for (const m of ["no such table: ideas_other", "no such table: user", "FOREIGN KEY constraint failed"]) expect(isBeforeIdeas(new Error(m)), m).toBe(false);
  });

  it("in the code, the one statement that deletes an account is in the last batch of a removal, after the board's statements", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const deleting = Object.entries(sources).flatMap(([file, text]) => [...text.matchAll(/DELETE FROM "?user"?\b(?!_)/gi)].map(() => file));
    expect(deleting).toEqual(["../src/account-removal.ts"]);
    const removal = sources["../src/account-removal.ts"]!;
    const board = removal.indexOf("...(ideasToo ? ideaStatements(uid) : [])");
    expect(board).toBeGreaterThan(0);
    expect(board).toBeLessThan(removal.indexOf("DELETE FROM user WHERE id = ?"));
    // Nothing anywhere deletes an idea: declining, hiding and merging change its state.
    expect(Object.entries(sources).filter(([, text]) => /DELETE FROM idea\b(?!_)/i.test(text)).map(([file]) => file)).toEqual([]);
    // Votes are deleted only by a merge (moved first) and a vote taken back, and by the removal.
    expect(Object.entries(sources).filter(([, text]) => /DELETE FROM idea_vote\b/i.test(text)).map(([file]) => file).sort()).toEqual(["../src/idea-removal.ts", "../src/ideas.ts"]);
  });
});
