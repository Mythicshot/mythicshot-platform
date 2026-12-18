// The ideas board (Plan 22 part 1, src/ideas.ts): the switch, the data, the rules and the API, on both targets.
// The board's routes in the route tables are in test/hosts.test.ts, test/terms-gate.test.ts and
// test/isolation.test.ts; removing an account is in test/ideas-removal.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { auditStatement } from "../src/audit.ts";
import { auditTrim } from "../src/audit-trim.ts";
import { shownId } from "../src/audit-view.ts";
import { createApp } from "../src/app.ts";
import { IDEAS_BOARD_UNUSABLE, IDEAS_URL_DEFAULT, IDEAS_URL_UNUSABLE, ideasBoardSetting, ideasLinkOf, ideasUrlConfig, ideasUrlSetting } from "../src/ideas-settings.ts";
import { IDEAS_MAX_PAGES, IDEAS_PAGE, IDEA_AREA_LABELS, IDEA_AREAS, compareVersions } from "../src/ideas.ts";
import type { Config, Db, Deps, Stmt } from "../src/ports.ts";
import { LIMITS_IDEAS } from "../src/rate.ts";
import { send, type Call } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { IDEAS_ROUTE_KEYS } from "./ideas-kit.ts";

const T0 = 1_800_000_000_000;
const ON: Partial<Config> = { ideasBoard: true };
const JSON_HEADERS = { "content-type": "application/json" };
const ZERO = `idea_${"0".repeat(24)}`;

type Person = { userId: string; workspaceId: string; email: string; token: string; username: string | null; headers: Record<string, string> };

async function board(config: Partial<Config> = ON) {
  const made = await makeDeps(config);
  let now = T0;
  made.deps.now = () => now;
  const person = async (username: string | null, admin = false): Promise<Person> => {
    const a = await seedAccount(made.deps, { ...(username === null ? {} : { username }), admin });
    return { ...a, username, headers: (await sessionOf(made.deps, a.userId)).headers };
  };
  const admin = await person("boss", true);
  const ask = (who: Person | null, method: string, path: string, json?: unknown): Promise<Call> =>
    send(made.deps, method, path, { headers: { ...(who === null ? {} : who.headers), ...(json === undefined ? {} : JSON_HEADERS) }, body: json === undefined ? undefined : JSON.stringify(json) });
  const post = async (who: Person, title = "Dark mode for the editor", body = "Please add it.", area = "dashboard") => {
    const r = await ask(who, "POST", "/api/v1/ideas", { title, body, area });
    expect(r.status, r.text).toBe(201);
    return r.json.id as string;
  };
  const approve = async (id: string) => expect((await ask(admin, "POST", `/api/v1/admin/ideas/${id}/approve`)).status).toBe(200);
  return { ...made, person, admin, ask, post, approve, tick: (ms = 1) => void (now += ms), now: () => now };
}

/** Everything an answer must never hold of these people: their ids, addresses, usernames, and their workspaces' ids and names. */
async function namesOf(deps: Deps, people: Person[]): Promise<string[]> {
  const out: string[] = [];
  for (const p of people) {
    const ws = await deps.db.first<{ name: string }>("SELECT name FROM workspace WHERE id = ?", [p.workspaceId]);
    out.push(p.userId, p.email, p.workspaceId, ...(p.username === null ? [] : [p.username]), ...(ws === null ? [] : [ws.name]));
  }
  return out;
}

const counts = async (deps: Deps) =>
  deps.db.first<{ ideas: number; votes: number; changes: number; audit: number; counters: number }>(
    "SELECT (SELECT count(*) FROM idea) AS ideas, (SELECT count(*) FROM idea_vote) AS votes, (SELECT count(*) FROM idea_change) AS changes, (SELECT count(*) FROM audit) AS audit, (SELECT count(*) FROM rate_counter) AS counters",
  );

describe("the two settings", () => {
  it("IDEAS_BOARD is on only with exactly on; anything else is off, with one line that never holds the value", () => {
    expect(ideasBoardSetting("on")).toEqual({ on: true, problem: null });
    for (const off of [undefined, null, "", "off"]) expect(ideasBoardSetting(off), String(off)).toEqual({ on: false, problem: null });
    for (const bad of ["On", " on", "yes", "true", 1, true]) expect(ideasBoardSetting(bad), String(bad)).toEqual({ on: false, problem: IDEAS_BOARD_UNUSABLE });
    expect(IDEAS_BOARD_UNUSABLE).toContain("IDEAS_BOARD");
  });

  it("IDEAS_URL: unset or empty is the product's own board, off is no link, a strict https address is itself, anything else is no link with one line", () => {
    expect(IDEAS_URL_DEFAULT).toBe("https://app.mythicshot.com/ideas");
    // Empty is not set, as for every setting of the app: the Docker stack passes each one it names as empty.
    for (const unset of [undefined, null, "", "   "]) expect(ideasUrlSetting(unset), String(unset)).toEqual({ url: IDEAS_URL_DEFAULT, set: false, problem: null });
    expect(ideasUrlSetting("off")).toEqual({ url: null, set: true, problem: null });
    expect(ideasUrlSetting(" https://www.example.com/ideas ")).toEqual({ url: "https://www.example.com/ideas", set: true, problem: null });
    for (const bad of ["Off", "none", "http://www.example.com/ideas", "javascript:alert(1)", "https://user:pw@www.example.com/", "https://www.example.com/a#b", `https://www.example.com/${"a".repeat(300)}`, 7]) {
      expect(ideasUrlSetting(bad), String(bad)).toEqual({ url: null, set: true, problem: IDEAS_URL_UNUSABLE });
    }
    expect(IDEAS_URL_UNUSABLE).toContain("IDEAS_URL");
    expect(IDEAS_URL_UNUSABLE).not.toContain("example");
    // The config holds no key while it is not set (today's config), null for no link, else the address; the link follows.
    expect(ideasUrlConfig(undefined)).toEqual({});
    expect(ideasUrlConfig("")).toEqual({});
    expect(ideasUrlConfig("off")).toEqual({ ideasUrl: null });
    expect(ideasUrlConfig("bad")).toEqual({ ideasUrl: null });
    expect(ideasUrlConfig("https://www.example.com/ideas")).toEqual({ ideasUrl: "https://www.example.com/ideas" });
    expect([ideasLinkOf({}), ideasLinkOf({ ideasUrl: null }), ideasLinkOf({ ideasUrl: "https://www.example.com/ideas" }), ideasLinkOf({ ideasUrl: "javascript:alert(1)" })]).toEqual([IDEAS_URL_DEFAULT, null, "https://www.example.com/ideas", null]);
  });

  it("the Worker's vars reach the config, and the entry says a line that cannot be used once per instance", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { depsFromEnv(env: Record<string, unknown>, hosts: null): { config: Config } };
    const config = (env: Record<string, unknown>) => entry.depsFromEnv({ DB: {}, DRAFTS: {}, PUB: {}, ...env }, null).config;
    expect(config({}).ideasBoard).toBeUndefined();
    expect(config({ IDEAS_BOARD: "on" }).ideasBoard).toBe(true);
    expect(config({ IDEAS_BOARD: "yes" }).ideasBoard).toBeUndefined();
    expect("ideasUrl" in config({})).toBe(false);
    expect("ideasUrl" in config({ IDEAS_URL: "" })).toBe(false);
    expect(config({ IDEAS_URL: "off" }).ideasUrl).toBeNull();
    expect(config({ IDEAS_URL: "http://www.example.com/" }).ideasUrl).toBeNull();
    expect(config({ IDEAS_URL: "https://www.example.com/ideas" }).ideasUrl).toBe("https://www.example.com/ideas");
    const source = (import.meta.glob("../src/cloudflare/entry.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)["../src/cloudflare/entry.ts"];
    expect(source).toContain("    if (!ideasSaid) {\n      ideasSaid = true;\n      for (const problem of [ideasBoardSetting(env.IDEAS_BOARD).problem, ideasUrlSetting(env.IDEAS_URL).problem]) if (problem !== null) console.error(problem);\n    }");
  });

  it("the session's answer says whether the board is on (only when it is) and the link, last (none with IDEAS_URL=off)", async () => {
    for (const [config, board, link] of [
      [{}, undefined, IDEAS_URL_DEFAULT],
      [{ ideasBoard: true }, true, IDEAS_URL_DEFAULT],
      [{ ideasUrl: null }, undefined, undefined],
      [{ ideasBoard: true, ideasUrl: "https://www.example.com/ideas" }, true, "https://www.example.com/ideas"],
    ] as [Partial<Config>, true | undefined, string | undefined][]) {
      const { deps } = await makeDeps(config);
      const a = await seedAccount(deps, { username: "reader", admin: true });
      const r = await send(deps, "GET", "/api/v1/session", { headers: { cookie: (await sessionOf(deps, a.userId)).headers.cookie } });
      expect(r.status).toBe(200);
      expect([r.json.ideas_board, "ideas_board" in r.json, r.json.ideas_url, "ideas_url" in r.json]).toEqual([board, board !== undefined, link, link !== undefined]);
      // Added after every field before them.
      expect(Object.keys(r.json).slice(-[board, link].filter((x) => x !== undefined).length || undefined)).toEqual(link === undefined && board === undefined ? Object.keys(r.json) : [...(board === undefined ? [] : ["ideas_board"]), ...(link === undefined ? [] : ["ideas_url"])]);
    }
  });
});

describe("with the board off", () => {
  it("every route of the board answers exactly as an address that does not exist, for anyone, and nothing is read or written", async () => {
    const b = await board({});
    const member = await b.person("member");
    const before = await counts(b.deps);
    const unknown = await b.ask(null, "GET", "/api/v1/no-such-route");
    const fill = (path: string) => path.replace(":id{idea_[0-9a-f]{24}}", ZERO).replace(":id", ZERO);
    for (const key of IDEAS_ROUTE_KEYS) {
      const [method, route] = key.split(" ") as [string, string];
      for (const who of [null, member, b.admin]) {
        const r = await b.ask(who, method, fill(route), method === "GET" ? undefined : {});
        expect([r.status, r.text, [...r.headers.entries()].sort()], key).toEqual([unknown.status, unknown.text, [...unknown.headers.entries()].sort()]);
        expect(r.calls, key).toBe(0);
      }
    }
    expect(await counts(b.deps)).toEqual(before);
    // The route table has none of them.
    const routes = createApp(b.deps).routes.map((r) => `${r.method} ${r.path}`);
    expect(IDEAS_ROUTE_KEYS.filter((k) => routes.includes(k))).toEqual([]);
  });
});

describe("posting an idea", () => {
  it("takes a session alone, from the site's own page; it waits for review, its author's vote is its first, and it answers nothing of the author", async () => {
    const b = await board();
    const member = await b.person("mara");
    // No session, a token, and a session without the anti-forgery header: refused, nothing written.
    expect((await b.ask(null, "POST", "/api/v1/ideas", { title: "A", body: "B", area: "other" })).status).toBe(401);
    expect((await send(b.deps, "POST", "/api/v1/ideas", { token: member.token, headers: JSON_HEADERS, body: JSON.stringify({ title: "A", body: "B", area: "other" }) })).status).toBe(401);
    const noCsrf = { ...member, headers: { ...member.headers, "x-csrf-token": "0".repeat(64) } };
    expect((await b.ask(noCsrf, "POST", "/api/v1/ideas", { title: "A", body: "B", area: "other" })).status).toBe(403);
    expect((await counts(b.deps))!.ideas).toBe(0);
    const r = await b.ask(member, "POST", "/api/v1/ideas", { title: "Dark mode", body: "Line one\nLine two", area: "dashboard" });
    expect(r.status, r.text).toBe(201);
    expect(r.json.id).toMatch(/^idea_[0-9a-f]{24}$/);
    expect(r.json).toEqual({ id: r.json.id, title: "Dark mode", body: "Line one\nLine two", area: "dashboard", state: "waiting", status: "under_review", version: null, votes: 1, created_at: T0, decline_reason: null, merged_into: null });
    for (const n of await namesOf(b.deps, [member])) expect(r.text.includes(n), n).toBe(false);
    expect(await b.deps.db.all("SELECT idea_id, user_id FROM idea_vote")).toEqual([{ idea_id: r.json.id, user_id: member.userId }]);
    expect((await b.deps.db.first<{ author_id: string }>("SELECT author_id FROM idea WHERE id = ?", [r.json.id]))!.author_id).toBe(member.userId);
    // Waiting: not on the board, not readable by id, not to vote on; the author sees it in "mine".
    expect((await b.ask(null, "GET", "/api/v1/ideas")).json.ideas).toEqual([]);
    expect((await b.ask(member, "GET", `/api/v1/ideas/${r.json.id}`)).status).toBe(404);
    expect((await b.ask(member, "PUT", `/api/v1/ideas/${r.json.id}/vote`)).status).toBe(404);
    expect((await b.ask(member, "GET", "/api/v1/ideas/mine")).json.ideas.map((i: { id: string; state: string }) => [i.id, i.state])).toEqual([[r.json.id, "waiting"]]);
  });

  it("refuses every body but a title of one line, a description and an area of the list, each in its bounds", async () => {
    const b = await board();
    const member = await b.person("mara");
    const ok = { title: "T", body: "B", area: "tours" };
    const cases: [unknown, number, string][] = [
      [{ ...ok, extra: 1 }, 400, "bad_request"],
      [{ title: "T", body: "B" }, 400, "bad_request"],
      [[ok], 400, "bad_request"],
      [{ ...ok, title: "" }, 400, "bad_title"],
      [{ ...ok, title: "   " }, 400, "bad_title"],
      [{ ...ok, title: "x".repeat(101) }, 400, "bad_title"],
      [{ ...ok, title: "two\nlines" }, 400, "bad_title"],
      [{ ...ok, title: "tab\there" }, 400, "bad_title"],
      [{ ...ok, title: "bidi\u202ehere" }, 400, "bad_title"],
      [{ ...ok, title: "zero\u200bwidth" }, 400, "bad_title"],
      [{ ...ok, title: 7 }, 400, "bad_title"],
      // Characters that show as nothing, refused on the board beyond a workspace name's rule (rework round 1).
      [{ ...ok, title: "\u2800\u2800" }, 400, "bad_title"],
      [{ ...ok, title: "tag\u{e0041}here" }, 400, "bad_title"],
      [{ ...ok, title: "vs\ufe0chere" }, 400, "bad_title"],
      [{ ...ok, title: "vs\u{e0100}here" }, 400, "bad_title"],
      [{ ...ok, title: "note\ufff9here" }, 400, "bad_title"],
      [{ ...ok, title: "music\u{1d173}here" }, 400, "bad_title"],
      [{ ...ok, body: "\u2800\n\u2800" }, 400, "bad_body"],
      [{ ...ok, body: "tag\u{e007f}here" }, 400, "bad_body"],
      [{ ...ok, body: "vs\ufe00here" }, 400, "bad_body"],
      [{ ...ok, body: "line\n\ufe0fhere" }, 400, "bad_body"],
      [{ ...ok, body: "note\ufffbhere" }, 400, "bad_body"],
      [{ ...ok, body: "music\u{1d17a}here" }, 400, "bad_body"],
      [{ ...ok, body: "" }, 400, "bad_body"],
      [{ ...ok, body: "x".repeat(2001) }, 400, "bad_body"],
      [{ ...ok, body: "carriage\rreturn" }, 400, "bad_body"],
      [{ ...ok, body: "nul\u0000here" }, 400, "bad_body"],
      [{ ...ok, body: "\n\n" }, 400, "bad_body"],
      [{ ...ok, area: "Dashboard" }, 400, "bad_area"],
      [{ ...ok, area: "billing" }, 400, "bad_area"],
      [{ ...ok, area: null }, 400, "bad_area"],
    ];
    for (const [body, status, error] of cases) {
      const r = await b.ask(member, "POST", "/api/v1/ideas", body);
      expect([r.status, r.json.error], JSON.stringify(body).slice(0, 60)).toEqual([status, error]);
    }
    // Not JSON at all, and a body over the cap.
    expect((await send(b.deps, "POST", "/api/v1/ideas", { headers: { ...member.headers, "content-type": "text/plain" }, body: JSON.stringify(ok) })).status).toBe(400);
    expect((await b.ask(member, "POST", "/api/v1/ideas", { ...ok, body: "x".repeat(17_000) })).json.error).toBe("bad_request");
    // Nothing was written, and no refusal used up the day's count.
    expect((await counts(b.deps))!.ideas).toBe(0);
    expect((await counts(b.deps))!.counters).toBe(0);
    // The longest of each, every area, and text that looks like markup or a formula, stored and answered exactly as sent.
    for (const area of IDEA_AREAS.slice(0, 5)) {
      const title = area === "tours" ? "<b>=1+1</b> \"quoted\" 'single' & é 😀" : "x".repeat(100);
      const body = area === "tours" ? "<script>alert(1)</script>\nsecond line" : "y".repeat(2000);
      const r = await b.ask(member, "POST", "/api/v1/ideas", { title, body, area });
      expect(r.status, r.text).toBe(201);
      expect([r.json.title, r.json.body, r.json.area]).toEqual([title, body, area]);
    }
  });

  it("an account may post five ideas a UTC day; the sixth is 429 with retry-after and writes nothing; the next day it may again", async () => {
    const b = await board();
    expect(LIMITS_IDEAS.post).toEqual({ bucket: "idea_post", windowMs: 86_400_000, most: 5 });
    const member = await b.person("mara");
    const other = await b.person("bram");
    for (let i = 0; i < 5; i++) await b.post(member, `Idea ${i}`);
    const sixth = await b.ask(member, "POST", "/api/v1/ideas", { title: "Sixth", body: "B", area: "other" });
    expect([sixth.status, sixth.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await counts(b.deps))!.ideas).toBe(5);
    // Another account's count is its own.
    await b.post(other, "Bram's");
    b.tick(86_400_000);
    await b.post(member, "Next day");
  });
});

describe("the public board", () => {
  it("lists public ideas only, by votes or newest, of a status or all, a page at a time up to the cap; never an author, and voted only for a signed-in reader", async () => {
    const b = await board();
    const [m1, m2, m3] = [await b.person("mara"), await b.person(null), await b.person("rook")];
    const ids: string[] = [];
    for (const [who, title] of [[m1, "First"], [m2, "Second"], [m3, "Third"]] as [Person, string][]) {
      b.tick(1000);
      ids.push(await b.post(who, title));
    }
    const waiting = await b.post(m1, "Still waiting");
    for (const id of ids) await b.approve(id);
    // Two more votes for Second, one more for First: Second 3, First 2, Third 1.
    for (const who of [m1, m3]) expect((await b.ask(who, "PUT", `/api/v1/ideas/${ids[1]}/vote`)).status).toBe(200);
    expect((await b.ask(m2, "PUT", `/api/v1/ideas/${ids[0]}/vote`)).status).toBe(200);
    const anon = await b.ask(null, "GET", "/api/v1/ideas");
    expect(anon.status).toBe(200);
    expect(anon.json.ideas.map((i: { id: string; votes: number }) => [i.id, i.votes])).toEqual([[ids[1], 3], [ids[0], 2], [ids[2], 1]]);
    expect(Object.keys(anon.json.ideas[0]).sort()).toEqual(["area", "body", "created_at", "id", "status", "title", "version", "votes"]);
    expect(anon.json.next_page).toBeNull();
    expect(anon.text).not.toContain(waiting);
    const newest = await b.ask(null, "GET", "/api/v1/ideas?sort=newest");
    expect(newest.json.ideas.map((i: { id: string }) => i.id)).toEqual([ids[2], ids[1], ids[0]]);
    // Signed in: voted per idea, for the reader's own account only.
    const mine = await b.ask(m3, "GET", "/api/v1/ideas");
    expect(mine.json.ideas.map((i: { id: string; voted: boolean }) => [i.id, i.voted])).toEqual([[ids[1], true], [ids[0], false], [ids[2], true]]);
    // A status filter.
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${ids[2]}/roadmap`, { status: "planned", version: "1.4" })).status).toBe(200);
    expect((await b.ask(null, "GET", "/api/v1/ideas?status=planned")).json.ideas.map((i: { id: string; version: string }) => [i.id, i.version])).toEqual([[ids[2], "1.4"]]);
    expect((await b.ask(null, "GET", "/api/v1/ideas?status=shipped")).json.ideas).toEqual([]);
    // No answer holds anything of any account or workspace.
    const people = await namesOf(b.deps, [m1, m2, m3, b.admin]);
    for (const r of [anon, newest, mine, await b.ask(m1, "GET", `/api/v1/ideas/${ids[0]}`), await b.ask(null, "GET", "/api/v1/ideas/roadmap")]) for (const n of people) expect(r.text.includes(n), n).toBe(false);
    // Queries it does not take.
    for (const q of ["sort=top", "status=open", "page=0", "page=01", `page=${IDEAS_MAX_PAGES + 1}`, "page=x"]) expect((await b.ask(null, "GET", `/api/v1/ideas?${q}`)).json.error, q).toBe("bad_request");
  });

  it("pages: IDEAS_PAGE a page, next_page while there are more, and never past IDEAS_MAX_PAGES", async () => {
    const b = await board();
    const now = b.now();
    const rows = Array.from({ length: IDEAS_PAGE * 2 + 3 }, (_, i) => `idea_${i.toString(16).padStart(24, "0")}`);
    await b.deps.db.batch(rows.map((id, i) => ({ sql: "INSERT INTO idea (id, title, body, area, state, created_at, updated_at) VALUES (?, 'T', 'B', 'other', 'public', ?, ?)", params: [id, now + i, now + i] })));
    const p1 = await b.ask(null, "GET", "/api/v1/ideas?sort=newest");
    const p3 = await b.ask(null, "GET", "/api/v1/ideas?sort=newest&page=3");
    expect([p1.json.ideas.length, p1.json.next_page]).toEqual([IDEAS_PAGE, 2]);
    expect([p3.json.ideas.length, p3.json.next_page]).toEqual([3, null]);
    expect(p1.json.ideas[0].id).toBe(rows.at(-1));
    expect((await b.ask(null, "GET", `/api/v1/ideas?page=${IDEAS_MAX_PAGES}`)).json).toEqual({ ideas: [], next_page: null });
  });

  it("one idea by its id: a public one; a merged one answers where it went while that is public; anything else is the one 404, also a malformed id", async () => {
    const b = await board();
    const m = await b.person("mara");
    const [a, k, w] = [await b.post(m, "A"), await b.post(m, "Kept"), await b.post(m, "Waiting")];
    await b.approve(k);
    const notFound = await b.ask(null, "GET", `/api/v1/ideas/${ZERO}`);
    expect([notFound.status, notFound.text]).toEqual([404, '{"error":"not_found"}']);
    for (const path of [`/api/v1/ideas/${w}`, "/api/v1/ideas/idea_xyz", `/api/v1/ideas/${ZERO.toUpperCase()}`]) expect((await b.ask(null, "GET", path)).text, path).toBe('{"error":"not_found"}');
    expect((await b.ask(null, "GET", `/api/v1/ideas/${k}`)).json).toMatchObject({ id: k, title: "Kept", votes: 1 });
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${a}/merge`, { into: k })).status).toBe(200);
    expect((await b.ask(null, "GET", `/api/v1/ideas/${a}`)).json).toEqual({ id: a, merged_into: k });
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${k}/hide`)).status).toBe(200);
    expect((await b.ask(null, "GET", `/api/v1/ideas/${a}`)).status).toBe(404);
    expect((await b.ask(null, "GET", `/api/v1/ideas/${k}`)).status).toBe(404);
  });

  it("the roadmap: planned and in progress by version from the lowest, then those with no version, then shipped from the newest version, shipped with none last; nothing under review", async () => {
    const b = await board();
    const m = await b.person("mara");
    const set = async (title: string, status: string, version: string | null) => {
      // A day apart, so one account's five a day never stops the set.
      b.tick(86_400_000);
      const id = await b.post(m, title);
      await b.approve(id);
      if (status !== "under_review") expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}/roadmap`, { status, version })).status).toBe(200);
      return id;
    };
    await set("Review", "under_review", null);
    await set("P 1.10", "planned", "1.10");
    await set("I 1.9", "in_progress", "1.9");
    await set("P none", "planned", null);
    await set("S 1.2", "shipped", "1.2");
    await set("S 1.10", "shipped", "1.10");
    await set("S none", "shipped", null);
    const r = await b.ask(null, "GET", "/api/v1/ideas/roadmap");
    expect(r.json.groups.map((g: { kind: string; version: string | null; ideas: { title: string }[] }) => [g.kind, g.version, g.ideas.map((i) => i.title)])).toEqual([
      ["upcoming", "1.9", ["I 1.9"]],
      ["upcoming", "1.10", ["P 1.10"]],
      ["upcoming", null, ["P none"]],
      ["shipped", "1.10", ["S 1.10"]],
      ["shipped", "1.2", ["S 1.2"]],
      ["shipped", null, ["S none"]],
    ]);
    expect(compareVersions("1.10", "1.9")).toBeGreaterThan(0);
    expect(compareVersions("1.2", "1.2.0")).toBeLessThan(0);
  });
});

describe("voting", () => {
  it("only on a public idea, once per account whatever is sent twice, and taken back once; 404 for anything else", async () => {
    const b = await board();
    const [m, v] = [await b.person("mara"), await b.person("vera")];
    const id = await b.post(m, "Votable");
    await b.approve(id);
    expect((await b.ask(null, "PUT", `/api/v1/ideas/${id}/vote`)).status).toBe(401);
    for (let i = 0; i < 2; i++) expect((await b.ask(v, "PUT", `/api/v1/ideas/${id}/vote`)).json).toEqual({ id, voted: true, votes: 2 });
    for (let i = 0; i < 2; i++) expect((await b.ask(v, "DELETE", `/api/v1/ideas/${id}/vote`)).json).toEqual({ id, voted: false, votes: 1 });
    // The author may take back their own first vote too.
    expect((await b.ask(m, "DELETE", `/api/v1/ideas/${id}/vote`)).json).toEqual({ id, voted: false, votes: 0 });
    // A hidden idea, a waiting one and an id nobody has: the one 404, and nothing written.
    const waiting = await b.post(m, "Waiting");
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${id}/hide`)).status).toBe(200);
    const before = await counts(b.deps);
    for (const target of [id, waiting, ZERO]) for (const method of ["PUT", "DELETE"]) expect((await b.ask(v, method, `/api/v1/ideas/${target}/vote`)).text, `${method} ${target}`).toBe('{"error":"not_found"}');
    expect(await counts(b.deps)).toEqual(before);
  });

  it("an account may vote or take back 60 times an hour; the next is 429 and changes nothing", async () => {
    const b = await board();
    expect(LIMITS_IDEAS.vote).toEqual({ bucket: "idea_vote", windowMs: 3_600_000, most: 60 });
    const [m, v] = [await b.person("mara"), await b.person("vera")];
    const id = await b.post(m, "Votable");
    await b.approve(id);
    for (let i = 0; i < 60; i++) expect((await b.ask(v, i % 2 === 0 ? "PUT" : "DELETE", `/api/v1/ideas/${id}/vote`)).status).toBe(200);
    const over = await b.ask(v, "PUT", `/api/v1/ideas/${id}/vote`);
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect((await b.ask(null, "GET", `/api/v1/ideas/${id}`)).json.votes).toBe(1);
    // Another account's count is its own.
    expect((await b.ask(m, "DELETE", `/api/v1/ideas/${id}/vote`)).status).toBe(200);
  });
});

describe("my ideas", () => {
  it("answers the caller's own ideas only, with each one's state, and the decline reason only while it is declined", async () => {
    const b = await board();
    const [m, other] = [await b.person("mara"), await b.person("bram")];
    const a = await b.post(m, "Approved");
    b.tick();
    const d = await b.post(m, "Declined");
    await b.post(other, "Bram's own");
    await b.approve(a);
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${d}/decline`, { reason: "Out of scope for now." })).status).toBe(200);
    const mine = await b.ask(m, "GET", "/api/v1/ideas/mine");
    expect(mine.json.ideas.map((i: { title: string; state: string; decline_reason: string | null }) => [i.title, i.state, i.decline_reason])).toEqual([
      ["Declined", "declined", "Out of scope for now."],
      ["Approved", "public", null],
    ]);
    for (const n of await namesOf(b.deps, [other, b.admin])) expect(mine.text.includes(n), n).toBe(false);
    // Approving a declined idea clears its reason.
    await b.approve(d);
    expect((await b.ask(m, "GET", "/api/v1/ideas/mine")).json.ideas[0]).toMatchObject({ state: "public", decline_reason: null });
    expect((await b.ask(null, "GET", "/api/v1/ideas/mine")).status).toBe(401);
  });
});

describe("the admin's review", () => {
  it("answers anyone but an admin's session the one 404 and changes nothing", async () => {
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "Idea");
    const before = await counts(b.deps);
    const calls: [string, string, unknown?][] = [
      ["GET", "/api/v1/admin/ideas"],
      ["POST", `/api/v1/admin/ideas/${id}/approve`],
      ["POST", `/api/v1/admin/ideas/${id}/decline`, { reason: null }],
      ["POST", `/api/v1/admin/ideas/${id}/hide`],
      ["POST", `/api/v1/admin/ideas/${id}/unhide`],
      ["POST", `/api/v1/admin/ideas/${id}/merge`, { into: id }],
      ["PUT", `/api/v1/admin/ideas/${id}`, { title: "T", body: "B", area: "other" }],
      ["PUT", `/api/v1/admin/ideas/${id}/roadmap`, { status: "planned", version: null }],
    ];
    for (const [method, path, json] of calls) {
      for (const who of [null, m]) expect((await b.ask(who, method, path, json)).text, `${method} ${path}`).toBe('{"error":"not_found"}');
      expect((await send(b.deps, method, path, { token: b.admin.token })).text, `${method} ${path} by token`).toBe('{"error":"not_found"}');
    }
    expect(await counts(b.deps)).toEqual(before);
  });

  it("lists one state's ideas, newest first, with every state's count, and never an author", async () => {
    const b = await board();
    const m = await b.person("mara");
    const [x, y] = [await b.post(m, "X"), (b.tick(), await b.post(m, "Y"))];
    await b.approve(x);
    const waiting = await b.ask(b.admin, "GET", "/api/v1/admin/ideas");
    expect(waiting.json.state).toBe("waiting");
    expect(waiting.json.counts).toEqual({ waiting: 1, public: 1, declined: 0, hidden: 0, merged: 0 });
    expect(waiting.json.ideas.map((i: { id: string }) => i.id)).toEqual([y]);
    expect(Object.keys(waiting.json.ideas[0]).sort()).toEqual(["area", "body", "created_at", "decline_reason", "id", "merged_into", "state", "status", "title", "updated_at", "version", "votes"]);
    expect((await b.ask(b.admin, "GET", "/api/v1/admin/ideas?state=public")).json.ideas.map((i: { id: string }) => i.id)).toEqual([x]);
    expect((await b.ask(b.admin, "GET", "/api/v1/admin/ideas?state=open")).json.error).toBe("bad_request");
    for (const n of await namesOf(b.deps, [m])) expect(waiting.text.includes(n), n).toBe(false);
  });

  it("approve, decline, hide, unhide, edit and the roadmap: each change one audit row with who and the values before and after, text in idea_change; a change that changes nothing writes nothing", async () => {
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "Original title", "Original body", "tours");
    const rows = async () => b.deps.db.all<{ event: string; user_id: string; workspace_id: string | null; subject: string; detail: string; id: string; at: number }>("SELECT id, at, event, user_id, workspace_id, subject, detail FROM audit WHERE event GLOB 'idea_*' ORDER BY seq");
    const last = async () => {
      const r = (await rows()).at(-1)!;
      expect([r.user_id, r.workspace_id, r.subject]).toEqual([b.admin.userId, null, id]);
      return { event: r.event, detail: JSON.parse(r.detail), id: r.id };
    };
    const admin = (method: string, path: string, json?: unknown) => b.ask(b.admin, method, `/api/v1/admin/ideas/${id}${path}`, json);

    const declined = await admin("POST", "/decline", { reason: "Not now." });
    expect([declined.status, declined.json.changed, declined.json.idea.state, declined.json.idea.decline_reason]).toEqual([200, true, "declined", "Not now."]);
    let a = await last();
    expect(a).toMatchObject({ event: "idea_declined", detail: { state_before: "waiting", state_after: "declined", reason_changed: 1, reason: 1, actor: "boss" } });
    expect(await b.deps.db.all("SELECT field, before, after FROM idea_change WHERE audit_id = ?", [a.id])).toEqual([{ field: "decline_reason", before: null, after: "Not now." }]);
    // The same again: nothing written.
    const n = (await rows()).length;
    expect((await admin("POST", "/decline", { reason: "Not now." })).json.changed).toBe(false);
    expect((await rows()).length).toBe(n);
    // A bad reason, and hiding an idea that is not public.
    for (const reason of ["two\nlines", "x".repeat(301), 5]) expect((await admin("POST", "/decline", { reason })).status, String(reason)).toBe(400);
    expect((await admin("POST", "/hide")).json.error).toBe("bad_state");

    expect((await admin("POST", "/approve")).json.idea.state).toBe("public");
    a = await last();
    expect(a).toMatchObject({ event: "idea_approved", detail: { state_before: "declined", state_after: "public", reason_cleared: 1, actor: "boss" } });
    expect(await b.deps.db.all("SELECT field, before, after FROM idea_change WHERE audit_id = ?", [a.id])).toEqual([{ field: "decline_reason", before: "Not now.", after: null }]);
    expect((await admin("POST", "/approve")).json.changed).toBe(false);
    expect((await admin("POST", "/decline", { reason: null })).json.error).toBe("bad_state");

    expect((await admin("POST", "/hide")).json.idea.state).toBe("hidden");
    expect(await last()).toMatchObject({ event: "idea_hidden", detail: { state_before: "public", state_after: "hidden" } });
    expect((await admin("POST", "/unhide")).json.idea.state).toBe("public");
    expect(await last()).toMatchObject({ event: "idea_unhidden", detail: { state_before: "hidden", state_after: "public" } });

    const edited = await admin("PUT", "", { title: "Better title", body: "Original body", area: "dashboard" });
    expect(edited.json.idea).toMatchObject({ title: "Better title", body: "Original body", area: "dashboard" });
    a = await last();
    expect(a).toMatchObject({ event: "idea_edited", detail: { area_before: "tours", area_after: "dashboard", title_changed: 1, body_changed: 0 } });
    expect(await b.deps.db.all("SELECT field, before, after FROM idea_change WHERE audit_id = ?", [a.id])).toEqual([{ field: "title", before: "Original title", after: "Better title" }]);
    expect((await admin("PUT", "", { title: "Better title", body: "Original body", area: "dashboard" })).json.changed).toBe(false);
    expect((await admin("PUT", "", { title: "a\nb", body: "B", area: "dashboard" })).json.error).toBe("bad_title");

    const planned = await admin("PUT", "/roadmap", { status: "planned", version: "0.2.10" });
    expect(planned.json.idea).toMatchObject({ status: "planned", version: "0.2.10" });
    expect(await last()).toMatchObject({ event: "idea_status_set", detail: { status_before: "under_review", status_after: "planned", version_before: null, version_after: "0.2.10" } });
    expect((await admin("PUT", "/roadmap", { status: "shipped", version: "" })).json.idea).toMatchObject({ status: "shipped", version: null });
    expect(await last()).toMatchObject({ event: "idea_status_set", detail: { status_before: "planned", status_after: "shipped", version_before: "0.2.10", version_after: null } });
    for (const version of ["1.", ".1", "1..2", "v1", "1.2.3.4.5.6.7.8.9.10.11", 3]) expect((await admin("PUT", "/roadmap", { status: "planned", version })).status, String(version)).toBe(400);
    expect((await admin("PUT", "/roadmap", { status: "done", version: null })).json.error).toBe("bad_request");
    // The audit rows are the admin's actions, with the admin's username, and no idea's text.
    for (const r of await rows()) for (const text of ["Original title", "Better title", "Not now."]) expect(r.detail.includes(text)).toBe(false);
    // Nothing was ever deleted.
    expect((await counts(b.deps))!.ideas).toBe(1);
    // An unknown or malformed id: the one 404.
    for (const path of [`/api/v1/admin/ideas/${ZERO}/approve`, "/api/v1/admin/ideas/nope/approve"]) expect((await b.ask(b.admin, "POST", path)).text).toBe('{"error":"not_found"}');
  });

  it("merging moves the votes to the kept idea at most one per account, points the merged idea and those merged into it at the kept one, and refuses chains", async () => {
    const b = await board();
    const [m, v, w] = [await b.person("mara"), await b.person("vera"), await b.person("wren")];
    const [a, k, c, hidden] = [await b.post(m, "A"), await b.post(v, "Kept"), await b.post(w, "C"), await b.post(w, "Hidden")];
    for (const id of [a, k, c, hidden]) await b.approve(id);
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${hidden}/hide`)).status).toBe(200);
    // A: mara (author), vera, wren. Kept: vera (author). C: wren (author).
    for (const who of [v, w]) await b.ask(who, "PUT", `/api/v1/ideas/${a}/vote`);
    // C merged into A first.
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${c}/merge`, { into: a })).json.idea).toMatchObject({ state: "merged", merged_into: a, votes: 0 });
    expect((await b.ask(null, "GET", `/api/v1/ideas/${a}`)).json.votes).toBe(3);
    // Refusals: into itself, into a merged idea, into a hidden one, an unknown one, a malformed one, and of a merged idea.
    const merge = (from: string, into: unknown) => b.ask(b.admin, "POST", `/api/v1/admin/ideas/${from}/merge`, { into });
    expect((await merge(a, a)).json.error).toBe("same_idea");
    expect((await merge(a, c)).json.error).toBe("into_not_public");
    expect((await merge(a, hidden)).json.error).toBe("into_not_public");
    expect((await merge(a, ZERO)).json.error).toBe("into_not_public");
    expect((await merge(a, "nope")).json.error).toBe("into_not_public");
    expect((await merge(a, 5)).json.error).toBe("bad_request");
    expect((await merge(c, k)).json.error).toBe("already_merged");
    // A into Kept: mara and wren's votes move, vera's is already on Kept.
    const done = await merge(a, k);
    expect(done.json.idea).toMatchObject({ id: a, state: "merged", merged_into: k, votes: 0 });
    expect((await b.ask(null, "GET", `/api/v1/ideas/${k}`)).json.votes).toBe(3);
    expect((await b.deps.db.all<{ user_id: string }>("SELECT user_id FROM idea_vote WHERE idea_id = ? ORDER BY user_id", [k])).map((r) => r.user_id)).toEqual([m.userId, v.userId, w.userId].sort());
    // No chain: C now points at Kept.
    expect(await b.deps.db.all("SELECT id, state, merged_into FROM idea WHERE merged_into IS NOT NULL ORDER BY id", [])).toEqual([{ id: a, state: "merged", merged_into: k }, { id: c, state: "merged", merged_into: k }].sort((x, y) => (x.id < y.id ? -1 : 1)));
    expect((await b.ask(null, "GET", `/api/v1/ideas/${c}`)).json).toEqual({ id: c, merged_into: k });
    const row = (await b.deps.db.first<{ detail: string; user_id: string }>("SELECT detail, user_id FROM audit WHERE event = 'idea_merged' AND subject = ?", [a]))!;
    expect(row.user_id).toBe(b.admin.userId);
    expect(JSON.parse(row.detail)).toEqual({ state_before: "public", state_after: "merged", into: k, votes_from_merged: 3, repointed: 1, actor: "boss" });
    // A merged idea takes no other change.
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${a}`, { title: "T", body: "B", area: "other" })).json.error).toBe("already_merged");
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${a}/roadmap`, { status: "planned", version: null })).json.error).toBe("already_merged");
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${a}/approve`)).json.error).toBe("bad_state");
    // Its author sees where it went.
    expect((await b.ask(m, "GET", "/api/v1/ideas/mine")).json.ideas[0]).toMatchObject({ id: a, state: "merged", merged_into: k });
  });

  it("the database holds the rules too: a state, a status, an area, a version or a merge it does not take is refused", async () => {
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "Idea");
    for (const set of ["state = 'open'", "status = 'done'", "area = 'billing'", "version = '1.'", "version = 'a'", "state = 'merged'", `merged_into = '${id}', state = 'merged'`, "title = ''", `body = '${"x".repeat(2001)}'`, `author_id = 'usr_${"f".repeat(24)}'`]) {
      await expect(b.deps.db.run(`UPDATE idea SET ${set} WHERE id = ?`, [id]), set).rejects.toThrow();
    }
    await expect(b.deps.db.run("INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, 1)", [id, m.userId]), "a second vote").rejects.toThrow();
    await expect(b.deps.db.run("INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, 1)", [ZERO, m.userId]), "a vote for no idea").rejects.toThrow();
  });

  it("the areas' labels are the list's, each code once", () => {
    expect(Object.keys(IDEA_AREA_LABELS)).toEqual([...IDEA_AREAS]);
  });
});

describe("rework round 1", () => {
  it("the text checks refuse what shows as nothing in a decline reason and an admin's edit too, and leave a workspace name's rule as it was", async () => {
    const { hasHidden } = await import("../src/workspace-name.ts");
    for (const ch of ["\u{e0041}", "\ufe0f", "\u{e0100}", "\ufff9", "\u{1d173}", "\u2800"]) expect(hasHidden(`a${ch}b`), ch.codePointAt(0)!.toString(16)).toBe(false);
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "Idea");
    for (const reason of ["\u2800", "tag\u{e0041}", "vs\ufe0d", " \ufe0f", "note\ufffa", "music\u{1d175}"]) expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${id}/decline`, { reason })).json.error, reason).toBe("bad_reason");
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}`, { title: "\u2800", body: "B", area: "other" })).json.error).toBe("bad_title");
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}`, { title: "T", body: "x\ufe0e\ufe0e", area: "other" })).json.error).toBe("bad_body");
    // An ordinary emoji and accented text stay text.
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}`, { title: "Café 😀 ⠁", body: "Body", area: "other" })).status).toBe(200);
  });

  it("round 2: an emoji a keyboard writes (a selector right after a visible character, a keycap) is text, in a title, a description and a decline reason; a selector anywhere else is refused", async () => {
    const { titleOk, bodyOk, reasonOf } = await import("../src/ideas.ts");
    const good = ["I \u2764\ufe0f it", "1\ufe0f\u20e3 first", "\u00a9\ufe0f 2026", "\u2764\ufe0f", "text \u2764\ufe0e style", "Line one\n\u2764\ufe0f"];
    for (const t of good) {
      if (!t.includes("\n")) expect(titleOk(t), t).toBe(true);
      if (!t.includes("\n")) expect(reasonOf(t), t).toBe(t);
      expect(bodyOk(t), t).toBe(true);
    }
    const bad = ["\ufe0f", "\ufe0fstart", "two\u2764\ufe0f\ufe0f", "after \ufe0f space", "\ufe0f\ufe0f", "\ufe0e", "zwj\u200d\ufe0f", "tag\u{e0041}\ufe0f"];
    for (const t of bad) {
      expect(titleOk(t), t).toBe(false);
      expect(bodyOk(t), t).toBe(false);
      expect(reasonOf(t), t).toBeUndefined();
    }
    expect(bodyOk("line\n\ufe0f")).toBe(false);
    // Through the API too.
    const b = await board();
    const m = await b.person("mara");
    for (const [i, t] of ["I \u2764\ufe0f it", "1\ufe0f\u20e3 first", "\u00a9\ufe0f 2026"].entries()) {
      const r = await b.ask(m, "POST", "/api/v1/ideas", { title: t, body: t, area: "other" });
      expect([r.status, r.json.title, r.json.body], t).toEqual([201, t, t]);
      expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${r.json.id}/decline`, { reason: t })).json.idea?.decline_reason, `reason ${i}`).toBe(t);
    }
    for (const t of ["\ufe0f", "a\ufe0f\ufe0f", "a \ufe0f"]) expect((await b.ask(m, "POST", "/api/v1/ideas", { title: t, body: "B", area: "other" })).json.error, t).toBe("bad_title");
  });

  it("the roadmap holds public ideas only: a waiting, declined, hidden or merged one with a status is never on it", async () => {
    const b = await board();
    const m = await b.person("mara");
    const ids: Record<string, string> = {};
    for (const name of ["public", "waiting", "declined", "hidden", "merged"]) {
      b.tick(86_400_000);
      ids[name] = await b.post(m, name);
    }
    for (const name of ["public", "hidden", "merged"]) await b.approve(ids[name]!);
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${ids.declined}/decline`, { reason: null })).status).toBe(200);
    for (const name of ["public", "waiting", "declined", "hidden", "merged"]) expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${ids[name]}/roadmap`, { status: "planned", version: "1.0" })).status, name).toBe(200);
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${ids.hidden}/hide`)).status).toBe(200);
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${ids.merged}/merge`, { into: ids.public })).status).toBe(200);
    const r = await b.ask(m, "GET", "/api/v1/ideas/roadmap");
    expect(r.json.groups.flatMap((g: { ideas: { id: string }[] }) => g.ideas.map((i) => i.id))).toEqual([ids.public]);
    expect((await b.ask(null, "GET", "/api/v1/ideas?status=planned")).json.ideas.map((i: { id: string }) => i.id)).toEqual([ids.public]);
  });

  it("a vote on an idea that is not public, or that nobody has, answers 404 and uses none of the account's vote limit", async () => {
    const b = await board();
    const [m, v] = [await b.person("mara"), await b.person("vera")];
    const [pub, waiting] = [await b.post(m, "Public"), await b.post(m, "Waiting")];
    await b.approve(pub);
    const counted = async () => (await b.deps.db.first<{ n: number }>("SELECT coalesce(sum(count), 0) AS n FROM rate_counter WHERE bucket = 'idea_vote'"))!.n;
    for (let i = 0; i < 70; i++) expect((await b.ask(v, i % 2 === 0 ? "PUT" : "DELETE", `/api/v1/ideas/${i % 3 === 0 ? ZERO : waiting}/vote`)).status).toBe(404);
    expect(await counted()).toBe(0);
    // The whole hour's 60 are still there.
    for (let i = 0; i < 60; i++) expect((await b.ask(v, i % 2 === 0 ? "PUT" : "DELETE", `/api/v1/ideas/${pub}/vote`)).status).toBe(200);
    expect(await counted()).toBe(60);
  });

  it("an admin action that changes nothing writes nothing: not updated_at, not an audit row, not idea_change", async () => {
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "Idea", "Body", "tours");
    await b.approve(id);
    expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}/roadmap`, { status: "planned", version: "1.2" })).status).toBe(200);
    const row = async () => b.deps.db.first("SELECT * FROM idea WHERE id = ?", [id]);
    const before = { row: await row(), counts: await counts(b.deps) };
    b.tick(60_000);
    const same: [string, string, unknown?][] = [
      ["POST", "/approve"],
      ["POST", "/unhide"], // public already: shown, so nothing to change
      ["PUT", "", { title: "Idea", body: "Body", area: "tours" }],
      ["PUT", "/roadmap", { status: "planned", version: "1.2" }],
    ];
    for (const [method, rest, json] of same) {
      const r = await b.ask(b.admin, method, `/api/v1/admin/ideas/${id}${rest}`, json);
      expect([r.status, r.json.changed, r.json.idea.updated_at], rest).toEqual([200, false, (before.row as { updated_at: number }).updated_at]);
    }
    expect(await row()).toEqual(before.row);
    expect(await counts(b.deps)).toEqual(before.counts);
  });

  it("a merge whose idea gains a vote between its read and its write tries again, and ends with exact votes and exact counts in its audit row", async () => {
    const b = await board();
    const [m, v, late] = [await b.person("mara"), await b.person("vera"), await b.person("lena")];
    const [a, k] = [await b.post(m, "Merged"), await b.post(v, "Kept")];
    for (const id of [a, k]) await b.approve(id);
    // A has mara's vote; Kept has vera's. Lena's vote lands on A after the merge read A's count.
    const real: Db = b.deps.db;
    let armed = true;
    let tries = 0;
    const wrapped: Db = {
      all: (sql, params) => real.all(sql, params),
      first: (sql, params) => real.first(sql, params),
      run: (sql, params) => real.run(sql, params),
      batch: async (stmts: Stmt[]) => {
        if (stmts.some((st) => st.sql.includes("SELECT ?, v.user_id, v.at FROM idea_vote v"))) {
          tries += 1;
          if (armed) {
            armed = false;
            await real.run("INSERT INTO idea_vote (idea_id, user_id, at) VALUES (?, ?, ?)", [a, late.userId, b.now()]);
          }
        }
        return real.batch(stmts);
      },
    };
    b.deps.db = wrapped;
    const r = await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${a}/merge`, { into: k });
    b.deps.db = real;
    expect([r.status, r.json.changed, tries]).toEqual([200, true, 2]);
    expect((await real.all<{ user_id: string }>("SELECT user_id FROM idea_vote WHERE idea_id = ? ORDER BY user_id", [k])).map((x) => x.user_id)).toEqual([m.userId, v.userId, late.userId].sort());
    expect(await real.all("SELECT * FROM idea_vote WHERE idea_id = ?", [a])).toEqual([]);
    const rows = await real.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'idea_merged'");
    expect(rows.map((x) => JSON.parse(x.detail))).toEqual([{ state_before: "public", state_after: "merged", into: k, votes_from_merged: 2, repointed: 0, actor: "boss" }]);
  });

  it("the audit record shows which idea an admin changed, whole, as the subject and as a merge's into, in its view and its CSV file; every other kind stays its kind alone", async () => {
    expect(shownId(`idea_${"a".repeat(24)}`)).toBe(`idea_${"a".repeat(24)}`);
    for (const kind of ["tour", "med", "tok", "ses", "aud", "up"]) expect(shownId(`${kind}_${"a".repeat(24)}`), kind).toBe(`${kind}_`);
    for (const kind of ["usr", "ws", "trm", "inv"]) expect(shownId(`${kind}_${"a".repeat(24)}`), kind).toBe(`${kind}_${"a".repeat(24)}`);
    const b = await board();
    const m = await b.person("mara");
    const [a, k] = [await b.post(m, "Merged"), await b.post(m, "Kept")];
    await b.approve(k);
    expect((await b.ask(b.admin, "POST", `/api/v1/admin/ideas/${a}/merge`, { into: k })).status).toBe(200);
    const view = await b.ask(b.admin, "GET", "/api/v1/admin/audit?kind=admin");
    const rows = view.json.rows as { event: string; subject: string; detail: string }[];
    expect(rows.find((x) => x.event === "idea_approved")!.subject).toBe(k);
    const merged = rows.find((x) => x.event === "idea_merged")!;
    expect([merged.subject, JSON.parse(merged.detail).into]).toEqual([a, k]);
    const csv = await b.ask(b.admin, "GET", "/api/v1/admin/audit.csv?kind=admin");
    expect(csv.status).toBe(200);
    const line = csv.text.split("\n").find((l) => l.includes('"idea_merged"'))!;
    expect(line).toContain(`"${a}"`);
    expect(line).toContain(`""into"":""${k}""`);
    expect(csv.text).not.toMatch(/"idea_"/);
  });

  it("the audit trim deletes the idea_change rows of the audit rows it deletes, in the same write, and keeps those of the rows it keeps", async () => {
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "First", "Body", "tours");
    const edit = (title: string) => b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}`, { title, body: "Body", area: "tours" });
    expect((await edit("Second")).status).toBe(200);
    const old = (await b.deps.db.first<{ id: string }>("SELECT id FROM audit WHERE event = 'idea_edited'"))!.id;
    b.tick(40 * 86_400_000);
    // A session ends after 30 days unused: the admin signs in again.
    b.admin.headers = (await sessionOf(b.deps, b.admin.userId)).headers;
    expect((await edit("Third")).status).toBe(200);
    const kept = (await b.deps.db.first<{ id: string }>("SELECT id FROM audit WHERE event = 'idea_edited' AND id <> ?", [old]))!.id;
    expect((await b.deps.db.all<{ audit_id: string }>("SELECT audit_id FROM idea_change ORDER BY at")).map((r) => r.audit_id)).toEqual([old, kept]);
    const s = await auditTrim(b.deps, { keepDays: 30, adminKeepDays: 30, remove: true, allowLarge: true });
    expect(s.deleted).toBeGreaterThan(0);
    expect(await b.deps.db.first("SELECT id FROM audit WHERE id = ?", [old])).toBeNull();
    expect(await b.deps.db.all("SELECT audit_id, field, before, after FROM idea_change")).toEqual([{ audit_id: kept, field: "title", before: "Second", after: "Third" }]);
    // The idea itself, and its history's newer row, are untouched.
    expect((await b.deps.db.first<{ title: string }>("SELECT title FROM idea WHERE id = ?", [id]))!.title).toBe("Third");
  });

  it("on a database before migration 0052 the audit trim still deletes its due rows, without the board's table", async () => {
    const before = await makeDepsBefore((name) => name < "0052");
    let now = T0;
    before.deps.now = () => now;
    const user = await seedAccount(before.deps, { username: "boss", admin: true });
    await before.deps.db.batch([1, 2, 3].map(() => auditStatement(before.deps, { event: "signin", userId: user.userId, workspaceId: user.workspaceId })));
    const due = (await before.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit"))!.n;
    expect(due).toBeGreaterThanOrEqual(3);
    now += 40 * 86_400_000;
    const s = await auditTrim(before.deps, { keepDays: 30, adminKeepDays: 30, remove: true, allowLarge: true });
    expect([s.mode, s.deleted]).toEqual(["deleted", due]);
    // Only the trim's own record is left.
    expect(await before.deps.db.all("SELECT event FROM audit")).toEqual([{ event: "audit_trimmed" }]);
  });

  it("a trim stopped after a few small batches deletes the idea_change rows of those batches' audit rows only", async () => {
    const b = await board();
    const m = await b.person("mara");
    const id = await b.post(m, "Title 0", "Body", "tours");
    for (let i = 1; i <= 8; i++) {
      b.tick(1000);
      expect((await b.ask(b.admin, "PUT", `/api/v1/admin/ideas/${id}`, { title: `Title ${i}`, body: "Body", area: "tours" })).status).toBe(200);
    }
    expect((await counts(b.deps))!.changes).toBe(8);
    b.tick(40 * 86_400_000);
    const s = await auditTrim(b.deps, { keepDays: 30, adminKeepDays: 30, remove: true, allowLarge: true, batch: 2, maxBatches: 2 });
    expect([s.deleted, s.stoppedEarly]).toEqual([4, true]);
    // Every idea_change row whose audit row is still there is still there; the gone ones belonged to deleted rows.
    const left = await b.deps.db.all<{ audit_id: string; present: number }>("SELECT c.audit_id, EXISTS (SELECT 1 FROM audit a WHERE a.id = c.audit_id) AS present FROM idea_change c");
    expect(left.every((r) => r.present === 1)).toBe(true);
    const named = (await b.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit WHERE event = 'idea_edited'"))!.n;
    expect(left.length).toBe(named);
    expect(named).toBeGreaterThan(0);
    expect(named).toBeLessThan(8);
  });

});
