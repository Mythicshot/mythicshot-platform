// The dashboard's shared script (src/dash/script.ts) as the tour editor uses it: Dash.api's options
// (a timeout, keepalive, holding at the terms instead of leaving for them) and Dash.refresh, which
// reads the session again and takes its new anti-forgery value, so the editor can go on saving
// after the person signed in again in another tab. Run under Node with a stand-in fetch.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { DASH_JS } from "../src/dash/script.ts";

type Call = { path: string; init: Record<string, unknown> };

function load(answers: Record<string, { status: number; body: unknown }[]>) {
  const calls: Call[] = [];
  const replaced: string[] = [];
  const fetch = (path: string, init: Record<string, unknown>) => {
    // Plain objects of this realm, so the checks compare values alone.
    calls.push({ path, init: JSON.parse(JSON.stringify(init)) });
    const list = answers[`${init.method} ${path}`] ?? [];
    const a = list.length > 1 ? list.shift()! : (list[0] ?? { status: 404, body: { error: "not_found" } });
    return Promise.resolve({ status: a.status, headers: { get: () => null }, text: () => Promise.resolve(JSON.stringify(a.body)) });
  };
  const context: Record<string, unknown> = {
    fetch,
    AbortSignal: Object.assign(function AbortSignal() {}, { timeout: (ms: number) => ({ timeoutMs: ms }) }),
    Blob: function Blob() {},
    location: { pathname: "/tours/x/edit", replace: (p: string) => replaced.push(p), reload() {} },
    // Elements take listeners and attributes: the shared script wires the bar's account menu once the session is read.
    document: { getElementById: () => ({ textContent: "", hidden: true, addEventListener() {}, setAttribute() {} }), createElement: () => ({}), head: { appendChild() {} }, addEventListener() {} },
  };
  runInNewContext(DASH_JS + "\nthis.Dash = Dash;", context);
  return { Dash: context.Dash as Record<string, (...a: unknown[]) => Promise<Record<string, unknown>>>, calls, replaced };
}

const session = (csrf: string, account = "u_1", workspace = "w_1") => ({ status: 200, body: { csrf, account: { id: account, username: "a" }, workspace: { id: workspace, name: "W" }, session: { id: "s" } } });

describe("Dash.api's options and Dash.refresh", () => {
  it("a timeout becomes the request's abort signal, keepalive is passed on, and nothing else changes", async () => {
    const { Dash, calls } = load({ "PATCH /api/v1/x": [{ status: 200, body: {} }] });
    await Dash.api("PATCH", "/api/v1/x", { a: 1 }, { timeout: 20_000, keepalive: true });
    expect(calls[0].init).toMatchObject({ method: "PATCH", credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", keepalive: true, signal: { timeoutMs: 20_000 } });
    await Dash.api("PATCH", "/api/v1/x", { a: 1 });
    expect(calls[1].init.signal).toBeUndefined();
    expect(calls[1].init.keepalive).toBeUndefined();
  });

  it("terms waiting: the page leaves for the terms screen, unless it asked to hold (the editor keeps its changes and says so itself)", async () => {
    const terms = { status: 403, body: { error: "terms_required" } };
    const a = load({ "PATCH /api/v1/x": [terms] });
    await a.Dash.api("PATCH", "/api/v1/x", {});
    expect(a.replaced).toEqual(["/terms?next=%2Ftours%2Fx%2Fedit"]);
    const b = load({ "PATCH /api/v1/x": [terms] });
    const res = await b.Dash.api("PATCH", "/api/v1/x", {}, { terms: "hold" });
    expect([res.status, b.replaced]).toEqual([403, []]);
  });

  it("refresh reads the session again, takes its new anti-forgery value for the next change, and names the account and workspace", async () => {
    const { Dash, calls } = load({ "GET /api/v1/session": [session("one"), session("two", "u_1", "w_1")], "PATCH /api/v1/x": [{ status: 200, body: {} }] });
    await new Promise<void>((resolve) => Dash.start(() => resolve()));
    await Dash.api("PATCH", "/api/v1/x", {});
    expect((calls.at(-1)!.init.headers as Record<string, string>)["X-Csrf-Token"]).toBe("one");
    const got = await Dash.refresh();
    expect(got).toEqual({ status: 200, error: "", accountId: "u_1", workspaceId: "w_1", kept: true });
    await Dash.api("PATCH", "/api/v1/x", {});
    expect((calls.at(-1)!.init.headers as Record<string, string>)["X-Csrf-Token"]).toBe("two");
  });

  it("refresh while signed out changes nothing and says so", async () => {
    const { Dash } = load({ "GET /api/v1/session": [{ status: 401, body: { error: "unauthorized" } }] });
    expect(await Dash.refresh()).toEqual({ status: 401, error: "unauthorized", accountId: "", workspaceId: "", kept: false });
  });

  it("refresh holds at the terms: it never navigates, and says terms_required", async () => {
    const { Dash, replaced } = load({ "GET /api/v1/session": [{ status: 403, body: { error: "terms_required" } }] });
    expect(await Dash.refresh()).toEqual({ status: 403, error: "terms_required", accountId: "", workspaceId: "", kept: false });
    expect(replaced).toEqual([]);
  });

  it("refresh keeps the new anti-forgery value only for the account and workspace the page was opened for", async () => {
    const { Dash, calls } = load({ "GET /api/v1/session": [session("one"), session("other", "u_2", "w_1"), session("same", "u_1", "w_1")], "PATCH /api/v1/x": [{ status: 200, body: {} }] });
    await new Promise<void>((resolve) => Dash.start(() => resolve()));
    expect(await Dash.refresh({ accountId: "u_1", workspaceId: "w_1" })).toEqual({ status: 200, error: "", accountId: "u_2", workspaceId: "w_1", kept: false });
    await Dash.api("PATCH", "/api/v1/x", {});
    expect((calls.at(-1)!.init.headers as Record<string, string>)["X-Csrf-Token"]).toBe("one");
    expect(await Dash.refresh({ accountId: "u_1", workspaceId: "w_1" })).toEqual({ status: 200, error: "", accountId: "u_1", workspaceId: "w_1", kept: true });
    await Dash.api("PATCH", "/api/v1/x", {});
    expect((calls.at(-1)!.init.headers as Record<string, string>)["X-Csrf-Token"]).toBe("same");
  });
});
