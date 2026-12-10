// What the Admin page's script does when it runs, for the list of accounts and for setting an
// allowance (from a workspace's page since the admin edits mockup, 2026-12-03, with a confirmation step): the page's document, the shared /dash/dash.js and the page's /dash/admin.js are
// run in one fresh Node `vm` context against a stand-in document built from the page's own
// HTML (test/pages-dom.ts), with a stand-in address and fetch (test/node-admin-page.ts). The fetch
// either answers from the test or is handed to the real app, as a browser on the app address
// would send it. Node only: the Workers runtime runs no code from a string. The size parser
// (SIZE_JS) is also run on its own, on its table of inputs. Invites, disabling, enabling and
// deleting are in test/node-dash-admin-actions.test.ts.
//
// What this leaves unproven, for docs/dashboard-browser-check.md: real layout at phone
// width, focus rings, `inert` as a browser applies it, and a screen reader.
import { isBrandMark } from "./dash-checks.ts";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { SIZE_JS } from "../src/dash/admin.ts";
import { AUDIT_PART_ROWS } from "../src/audit-view.ts";
import { renameWorkspace } from "../src/admin-edit.ts";
import { HIDDEN_CODE_POINTS, hasHidden } from "../src/workspace-name.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { send } from "./bundle.ts";
import { withBilling } from "./fake-stripe.ts";
import { FakeElement } from "./pages-dom.ts";
import { SIZE_TABLE } from "./sizes.ts";
import {
  APP,
  CSRF,
  FAILED,
  FIREFOX,
  GB,
  MB,
  MOCKUP,
  MOCKUP_USED,
  NOT_FOUND,
  SIGNED_OUT,
  STANDARD,
  U1,
  U2,
  U3,
  W1,
  W2,
  W3,
  TOO_MANY,
  account,
  allowFor,
  choose,
  allowanceChange,
  saveAllowance,
  answers,
  browser,
  cells,
  checkTabs,
  key,
  list,
  more,
  openAdmin,
  rowOf,
  rows,
  session,
  sessionOf,
  standard,
  summary,
  type,
  type Answer,
  type Responder,
  type Tab,
} from "./node-admin-page.ts";

afterEach(checkTabs);

// ---- The size parser on its own ----

function sizeOf(): (text: string) => number | null | undefined {
  const ctx = vm.createContext({});
  vm.runInContext(SIZE_JS, ctx);
  return vm.runInContext("sizeOf", ctx) as (text: string) => number | null | undefined;
}

describe("the size parser", () => {
  // undefined: refused. null: empty, the standard allowance.
  const TABLE: [string, number | null | undefined][] = [
    ["", null],
    ["   ", null],
    ["0", 0],
    ["1", 1],
    ["1024", 1024],
    ["512 bytes", 512],
    ["1 byte", 1],
    ["7 B", 7],
    ["7b", 7],
    ["1 KB", 1024],
    ["500 MB", 500 * MB],
    ["500mb", 500 * MB],
    ["10 GB", 10 * GB],
    ["10gb", 10 * GB],
    [" 10 GB ", 10 * GB],
    ["10 Gb", 10 * GB],
    ["10GB", 10 * GB],
    ["10  GB", 10 * GB],
    ["1.5 GB", 1.5 * GB],
    ["1.2 GB", Math.round(1.2 * GB)],
    ["0.1 GB", Math.round(0.1 * GB)],
    ["010 MB", 10 * MB],
    ["8388608 GB", undefined],
    ["8388607 GB", 8_388_607 * GB],
    ["9007199254740991", 9_007_199_254_740_991],
    ["9007199254740992", undefined],
    ["99999999999999999999", undefined],
    ["1,5 GB", undefined],
    ["1.5.1 GB", undefined],
    ["1. GB", undefined],
    [".5 GB", undefined],
    ["-1", undefined],
    ["-1 GB", undefined],
    ["+1 GB", undefined],
    ["1e3", undefined],
    ["10 TB", undefined],
    ["10 G", undefined],
    ["10 KiB", undefined],
    ["GB", undefined],
    ["ten GB", undefined],
    ["1.5", undefined],
    ["1.5 bytes", undefined],
    ["10 GB extra", undefined],
    ["Infinity", undefined],
    ["NaN", undefined],
    ["0x10", undefined],
    ["١٠ GB", undefined],
    // Exact to the byte, however many digits the fraction has (review follow-up B6).
    ["167518636910.729 KB", 171_539_084_196_586],
    ["3573639.63091475 GB", Number((357363963091475n * 1073741824n + 50000000n) / 100000000n)],
    ["0.0000000005 GB", 1],
    ["0.0000000004 GB", 0],
  ];

  it("takes sizes such as 500 MB, 10 GB, 1.5 GB and plain bytes, in any case, counting 1024 to the next unit, and refuses everything else", () => {
    const parse = sizeOf();
    for (const [text, want] of TABLE) expect(parse(text), JSON.stringify(text)).toBe(want);
  });

  it("rounds to the nearest byte exactly, as whole-number arithmetic on the digits does", () => {
    const parse = sizeOf();
    const units: [string, bigint][] = [["KB", 1024n], ["MB", 1048576n], ["GB", 1073741824n]];
    // A fixed-seed generator, so a failure can be repeated.
    let seed = 20261119;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const digits = (n: number) => Array.from({ length: n }, () => String(rand(10))).join("");
    for (let i = 0; i < 3000; i++) {
      const [unit, factor] = units[rand(3)];
      const whole = digits(1 + rand(10));
      const frac = digits(1 + rand(18));
      const scale = 10n ** BigInt(frac.length);
      const exact = (BigInt(whole) * scale + BigInt(frac)) * factor;
      let want = exact / scale;
      if ((exact % scale) * 2n >= scale) want += 1n;
      const text = `${whole}.${frac} ${unit}`;
      expect(parse(text), text).toBe(want <= 9007199254740991n ? Number(want) : undefined);
    }
  });

  it("reads back every size the pages write, so a size shown can be saved as it is", () => {
    const parse = sizeOf();
    const ctx = vm.createContext({ document: {}, location: {}, fetch: () => Promise.reject(new Error("no")) });
    vm.runInContext(DASH_JS, ctx);
    const format = vm.runInContext("Dash.formatBytes", ctx) as (n: number) => string;
    for (const [n, text] of SIZE_TABLE) {
      expect(format(n)).toBe(text);
      // The largest allowance there is shows as 8388608 GB, which is one byte past it: the field then holds the bytes.
      if (n === Number.MAX_SAFE_INTEGER) {
        expect(parse(text)).toBeUndefined();
        continue;
      }
      const back = parse(text);
      expect(typeof back, text).toBe("number");
      // What is read back is within the rounding of the shown size: half a tenth of its unit.
      const unit = n < 1024 ? 1 : n < 1024 ** 2 ? 1024 : n < 1024 ** 3 ? 1024 ** 2 : 1024 ** 3;
      expect(Math.abs((back as number) - n), text).toBeLessThanOrEqual(unit <= 1 ? 0 : unit * 0.05 + 1);
    }
  });
});

// ---- A member ----

describe("the Admin page for a member", () => {
  it("shows a missing page, asks nothing of the admin routes, and keeps nothing of the admin screen in the page", async () => {
    for (const admin of [false, "yes", 1, null, undefined]) {
      const tab = openAdmin(answers({ "GET /api/v1/session": session(admin, "<b>member</b>") }));
      await tab.settle();
      expect(tab.fetched.map((f) => `${f.method} ${f.path}`), String(admin)).toEqual(["GET /api/v1/session"]);
      expect(tab.left()).toBeNull();
      expect(tab.shows(), String(admin)).toEqual(["Mythicshot", "<b>member</b>", "Page not found", "Back to Tours"]);
      expect(tab.$("missing").shown).toBe(true);
      const back = tab.$("missing").all().find((e) => e.tagName === "a")!;
      expect([back.getAttribute("href"), back.textContent, back.shown]).toEqual(["/tours", "Back to Tours", true]);
      // The admin screen and its question are gone from the page, not just hidden.
      for (const id of ["admin", "admin-rows", "admin-summary", "allow-dialog", "allow-input"]) expect(tab.has(id), `#${id}`).toBe(false);
      expect(tab.doc.root.all().some((e) => e.tagName === "table")).toBe(false);
      expect(tab.$("tab-admin").hidden).toBe(true);
      expect(tab.doc.title).toBe("Page not found");
    }
  });

  it("a session that says admin but whose admin routes answer 404 shows the missing page too", async () => {
    for (const which of ["GET /api/v1/admin/summary", "GET /api/v1/admin/accounts"]) {
      const tab = openAdmin(standard({ [which]: NOT_FOUND }));
      await tab.settle();
      expect(tab.shows(), which).toEqual(["Mythicshot", "morgan", "Page not found", "Back to Tours"]);
      expect(tab.has("admin-rows"), which).toBe(false);
      expect(tab.$("dash-load").textContent).toBe("");
    }
  });

  it("a visitor who is not signed in goes to /signin and asks nothing else", async () => {
    const tab = openAdmin(answers({ "GET /api/v1/session": SIGNED_OUT }));
    await tab.settle();
    expect(tab.left()).toBe("/signin");
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`)).toEqual(["GET /api/v1/session"]);
    expect(tab.$("admin").hidden).toBe(true);
    expect(tab.$("missing").hidden).toBe(true);
  });
});

// ---- The admin ----

describe("the Admin page for the admin", () => {
  it("shows mockup 9 and the invites set's mockup 1: the summary line, the invite card, a row per account with its tags, bar, sizes and More, and the hint", async () => {
    const tab = openAdmin(standard());
    await tab.settle();
    // The invites are read once the accounts were shown, never before.
    // Then the site's audit record (its admin actions), and the scheduled jobs card last (Plan 7c); with no schedule it stays hidden.
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`)).toEqual(["GET /api/v1/session", "GET /api/v1/admin/summary", "GET /api/v1/admin/accounts", "GET /api/v1/admin/invites", "GET /api/v1/admin/audit?kind=admin", "GET /api/v1/admin/jobs"]);
    expect(tab.$("tab-admin").hidden).toBe(false);
    expect(tab.$("admin-summary").textContent).toBe("3 accounts · 6.6 GB used in all · standard allowance 5 GB");
    expect(rows(tab).map(rowOf)).toEqual([
      { name: "morgan", tags: ["Admin"], email: "you@example.com", workspace: "Cowfee Raid Tools", tours: "12", bar: { cls: "mini", width: "24%" }, used: "1.2 GB", over: [], allowance: "5 GB", joined: "17 Nov 2026", button: "More", menu: ["Edit workspace"] },
      { name: "mara", tags: [], email: "mara@example.com", workspace: "Harbor Studio", tours: "31", bar: { cls: "mini over", width: "100%" }, used: "5.3 GBOver", over: ["Over"], allowance: "5 GB", joined: "18 Nov 2026", button: "More", menu: ["Edit workspace", "Disable"] },
      { name: "bram", tags: [], email: "bram@example.com", workspace: "Bram's demos", tours: "2", bar: { cls: "mini", width: "1%" }, used: "96 MB", over: [], allowance: "20 GB", joined: "19 Nov 2026", button: "More", menu: ["Edit workspace", "Disable"] },
    ]);
    expect(tab.shows()).toEqual([
      "Mythicshot",
      "morgan",
      "Admin",
      "3 accounts · 6.6 GB used in all · standard allowance 5 GB",
      "Invite someone",
      "They get a mail with a link that works once and for 7 days. They pick their own username and get an empty workspace of their own.",
      "Email address",
      "Send invite",
      "Open invites",
      "No open invites.",
      "Accounts",
      "More",
      "More",
      "More",
      "You see totals only. What is in another person's workspace is never shown here.",
      // The site's audit record, read-only (the admin edits' mockup): its Show dropdown, its file, and no row yet.
      "Audit record",
      "Show",
      "Download as CSV",
      "No entries yet.",
      // No period known: the first sentence only (rework round 3, F4: the record never says none are deleted).
      "Entries cannot be changed or deleted from this page.",
    ]);
    // The menus are closed.
    for (const row of rows(tab)) expect(row.all().find((e) => e.getAttribute("role") === "menu")!.shown).toBe(false);
    expect(tab.$("admin-more").shown).toBe(false);
    expect(tab.$("missing").hidden).toBe(true);
    // Each button names its account for a screen reader; on a phone each figure carries its column's name.
    for (const [i, row] of rows(tab).entries()) {
      expect(more(row).getAttribute("aria-describedby")).toBe(`account-${i}`);
      expect(more(row).getAttribute("type")).toBe("button");
      expect(cells(row).map((c) => c.getAttribute("data-label"))).toEqual([null, null, "Tours", null, "Used", "Allowance", "Joined", "Terms", null]);
    }
    expect(tab.$("allow-dialog").hidden).toBe(true);
  });

  it("writes one account in the singular, no standard allowance, None where no allowance applies, and no bar without one", async () => {
    const none = account(U1, W1, { username: null, email: "only@example.com", workspace_name: "Solo", used_bytes: 0, standard: null });
    const own = account(U2, W2, { used_bytes: 10, storage_allowance_bytes: 0, standard: null });
    const tab = openAdmin(standard({ "GET /api/v1/admin/summary": summary(1, 0, null), "GET /api/v1/admin/accounts": list([none, own]) }));
    await tab.settle();
    expect(tab.$("admin-summary").textContent).toBe("1 account · 0 bytes used in all · no standard allowance");
    const [a, b] = rows(tab).map(rowOf);
    // An account without a username is named by its email address, once.
    expect(a).toMatchObject({ name: "only@example.com", email: null, bar: null, used: "0 bytes", allowance: "None" });
    // An allowance of 0 is an allowance: 10 bytes are over it.
    expect(b).toMatchObject({ bar: { cls: "mini over", width: "100%" }, used: "10 bytesOver", allowance: "0 bytes" });
  });

  it("tags a disabled account Disabled", async () => {
    const off = account(U2, W2, { username: "gone", status: "disabled" });
    const tab = openAdmin(standard({ "GET /api/v1/admin/accounts": list([MOCKUP[0], off]) }));
    await tab.settle();
    expect(rows(tab).map((r) => rowOf(r).tags)).toEqual([["Admin"], ["Disabled"]]);
  });

  it("shows usernames, emails and workspace names holding markup as text", async () => {
    const evil = account(U1, W1, { username: "<img src=x onerror=alert(1)>", email: '"<b>"@example.com', workspace_name: "</td><script>x</script>" });
    const tab = openAdmin(standard({ "GET /api/v1/admin/accounts": list([evil]) }));
    await tab.settle();
    expect(rowOf(rows(tab)[0])).toMatchObject({ name: "<img src=x onerror=alert(1)>", email: '"<b>"@example.com', workspace: "</td><script>x</script>" });
    expect(tab.doc.root.all().some((e) => ["img", "b", "script"].includes(e.tagName) && !isBrandMark(e) && e.parent?.tagName !== "head")).toBe(false);
    allowFor(rows(tab)[0]);
    expect(tab.$("allow-title").textContent).toBe("Storage allowance for </td><script>x</script>");
    expect(tab.$("allow-title").children.every((c) => !(c instanceof FakeElement))).toBe(true);
  });

  it("Show more asks for the page after the last one while the list says there is one, and adds its rows", async () => {
    const page2 = [account("usr_" + "4".repeat(24), "ws_" + "4".repeat(24), { username: "tess" }), account("usr_" + "5".repeat(24), "ws_" + "5".repeat(24), { username: "rook" })];
    const tab = openAdmin(standard({ "GET /api/v1/admin/summary": summary(5, MOCKUP_USED, STANDARD), "GET /api/v1/admin/accounts": list(MOCKUP, U3), [`GET /api/v1/admin/accounts?after=${U3}`]: list(page2) }));
    await tab.settle();
    expect(rows(tab)).toHaveLength(3);
    const button = tab.$("admin-more");
    expect([button.shown, button.textContent, button.getAttribute("type")]).toEqual([true, "Show more", "button"]);
    button.click();
    expect(button.disabled).toBe(true);
    await tab.settle();
    expect(tab.fetched.map((f) => f.path).filter((p) => p.startsWith("/api/v1/admin/accounts"))).toEqual(["/api/v1/admin/accounts", `/api/v1/admin/accounts?after=${U3}`]);
    expect(rows(tab).map((r) => rowOf(r).name)).toEqual(["morgan", "mara", "bram", "tess", "rook"]);
    expect(button.shown).toBe(false);
    expect(button.disabled).toBe(false);
    // The focus moves to the first new row.
    expect(tab.doc.activeElement).toBe(more(rows(tab)[3]));
    // Distinct ids for every row, across pages.
    expect(new Set(rows(tab).map((r) => more(r).getAttribute("aria-describedby"))).size).toBe(5);
  });

  it("Show more that fails says so and stays; a next that is not an account id shows no Show more", async () => {
    const tab = openAdmin(standard({ "GET /api/v1/admin/accounts": list(MOCKUP, U3), [`GET /api/v1/admin/accounts?after=${U3}`]: { status: 429, json: { error: "rate_limited" } } }));
    await tab.settle();
    tab.$("admin-more").click();
    await tab.settle();
    expect([tab.$("admin-message").textContent, tab.$("admin-message").hidden]).toEqual([TOO_MANY, false]);
    expect([tab.$("admin-more").shown, tab.$("admin-more").disabled]).toEqual([true, false]);
    expect(rows(tab)).toHaveLength(3);

    for (const next of ["x", "../summary", "usr_1&after=x", 7]) {
      const odd = openAdmin(standard({ "GET /api/v1/admin/accounts": list(MOCKUP, next as string) }));
      await odd.settle();
      expect(odd.$("admin-more").shown, String(next)).toBe(false);
    }
  });

  it("says when the list cannot be read, with the approved sentences, and a lost session goes to /signin", async () => {
    for (const [table, text] of [
      [{ "GET /api/v1/admin/summary": { status: 500, json: { error: "internal" } } }, FAILED],
      [{ "GET /api/v1/admin/accounts": { status: 429, json: { error: "rate_limited" } } }, TOO_MANY],
      [{ "GET /api/v1/admin/accounts": "network" }, FAILED],
      [{ "GET /api/v1/admin/accounts": { status: 200, json: { accounts: "x" } } }, FAILED],
      [{ "GET /api/v1/admin/summary": { status: 200, json: { accounts: 1 } } }, FAILED],
    ] as const) {
      const tab = openAdmin(standard(table as Record<string, Answer>));
      await tab.settle();
      expect(tab.$("dash-load").textContent, JSON.stringify(table)).toBe(text);
      expect(tab.$("admin").hidden).toBe(true);
      expect(tab.$("missing").hidden).toBe(true);
    }
    const out = openAdmin(standard({ "GET /api/v1/admin/accounts": SIGNED_OUT }));
    await out.settle();
    expect(out.left()).toBe("/signin");
  });
});

// ---- Setting an allowance ----

describe("setting an allowance", () => {
  it("asks mockup 10's question: the title, what is used, the field with the workspace's own number, and the hint with the standard allowance", async () => {
    const tab = openAdmin(standard());
    await tab.settle();
    allowFor(rows(tab)[1]);
    const opener = allowanceChange(rows(tab)[1]);
    expect(tab.$("allow-dialog").hidden).toBe(false);
    expect(tab.$("allow-title").textContent).toBe("Storage allowance for Harbor Studio");
    expect(tab.$("allow-uses").textContent).toBe("Uses 5.3 GB now.");
    expect(tab.$("allow-input").value).toBe("");
    expect(tab.$("allow-hint").textContent).toBe("Write a size such as 500 MB or 10 GB. Leave it empty to use the standard allowance of 5 GB.");
    expect(tab.doc.activeElement).toBe(tab.$("allow-input"));
    // The page behind is inert and hidden from screen readers while it is open: the bar and the admin screen.
    const behind = tab.doc.body.all().filter((e) => e.hasAttribute("inert"));
    expect(behind.map((e) => e.id)).toEqual(["dash-top", "admin", "source-line"]);
    for (const e of behind) expect(e.getAttribute("aria-hidden"), e.id).toBe("true");
    expect(tab.$("allow-dialog").hasAttribute("inert")).toBe(false);
    type(tab, "10 GB");
    expect([tab.$("allow-hint").shown, tab.$("allow-warn").shown, tab.$("allow-save").textContent]).toEqual([true, false, "Continue"]);
    expect(tab.shows().slice(-6)).toEqual(["Storage allowance for Harbor Studio", "Uses 5.3 GB now.", "Allowance", "Write a size such as 500 MB or 10 GB. Leave it empty to use the standard allowance of 5 GB.", "Cancel", "Continue"]);
    type(tab, "2 GB");
    expect(tab.$("allow-warn").textContent).toBe("That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 2 GB.");
    expect([tab.$("allow-hint").shown, tab.$("allow-warn").shown, tab.$("allow-save").textContent]).toEqual([false, true, "Continue"]);
    expect(tab.shows().slice(-6)).toEqual(["Storage allowance for Harbor Studio", "Uses 5.3 GB now.", "Allowance", "That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 2 GB.", "Cancel", "Continue"]);
    // Exactly what is used leaves no room either: the warning says so (review follow-up B2).
    type(tab, "5690831667");
    expect(tab.$("allow-warn").textContent).toBe("That is exactly what this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 5.3 GB.");
    expect(tab.$("allow-save").textContent).toBe("Continue");
    // Empty is the standard allowance, which is below what this workspace uses: the warning, with the standard number.
    type(tab, "");
    expect(tab.$("allow-warn").textContent).toBe("That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 5 GB.");
    expect(tab.$("allow-save").textContent).toBe("Continue");
    // A size that cannot be read gives no warning until Continue.
    type(tab, "lots");
    expect([tab.$("allow-hint").shown, tab.$("allow-warn").shown, tab.$("allow-save").textContent]).toEqual([true, false, "Continue"]);
    // Cancel closes it, gives the focus back, and the page is no longer inert.
    tab.$("allow-cancel").click();
    expect(tab.$("allow-dialog").hidden).toBe(true);
    expect(tab.doc.activeElement).toBe(opener);
    expect(tab.doc.body.all().filter((e) => e.hasAttribute("inert") || e.hasAttribute("aria-hidden") && ["dash-top", "admin"].includes(e.id))).toEqual([]);
    expect(tab.fetched.filter((f) => f.method !== "GET")).toEqual([]);
  });

  it("goes on to a confirmation with Before and After, what it changes and the warning; Back returns to the size", async () => {
    const tab = openAdmin(standard());
    await tab.settle();
    allowFor(rows(tab)[1]);
    type(tab, "2 GB");
    tab.$("allow-save").click();
    expect(tab.$("allow-title").textContent).toBe("Change the storage allowance?");
    expect([tab.$("allow-ask").hidden, tab.$("allow-confirm").hidden, tab.$("allow-cancel").textContent, tab.$("allow-save").textContent]).toEqual([true, false, "Back", "Save change"]);
    const parts = tab.$("allow-confirm").all().filter((e) => ["dt", "dd", "p"].includes(e.tagName)).map((e) => e.textContent);
    expect(parts).toEqual(["Before", "5 GB", "After", "2 GB", "An allowance set here wins over their plan's storage. Nothing is deleted if it is below what they use; their new uploads are refused until they are under it.", "That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 2 GB."]);
    expect(tab.doc.activeElement).toBe(tab.$("allow-save"));
    tab.$("allow-cancel").click();
    expect([tab.$("allow-title").textContent, tab.$("allow-ask").hidden, tab.$("allow-input").value, tab.$("allow-save").textContent]).toEqual(["Storage allowance for Harbor Studio", false, "2 GB", "Continue"]);
    expect(tab.doc.activeElement).toBe(tab.$("allow-input"));
    expect(tab.fetched.filter((f) => f.method !== "GET")).toEqual([]);
  });

  it("fills in the workspace's own allowance as the very number, so that unchanged changes nothing, and with no standard allowance says so", async () => {
    const odd = account(U2, W2, { workspace_name: "Odd", used_bytes: 0, storage_allowance_bytes: 1_234_567_890, standard: null });
    const round = account(U3, W3, { workspace_name: "Round", used_bytes: 0, storage_allowance_bytes: 20 * GB, standard: null });
    const tab = openAdmin(
      standard({
        "GET /api/v1/admin/summary": summary(2, 0, null),
        "GET /api/v1/admin/accounts": list([odd, round]),
        [`PATCH /api/v1/admin/workspaces/${W2}`]: { status: 200, json: { workspace_id: W2, allowance_bytes: 1_234_567_890, storage_allowance_bytes: 1_234_567_890, used_bytes: 0, over: false } },
      }),
    );
    await tab.settle();
    allowFor(rows(tab)[1]);
    expect(tab.$("allow-input").value).toBe("20 GB");
    expect(tab.$("allow-hint").textContent).toBe("Write a size such as 500 MB or 10 GB. Leave it empty for no allowance.");
    tab.$("allow-cancel").click();
    allowFor(rows(tab)[0]);
    // 1.1 GB would not read back as the same number: the field holds the bytes, so it is the very number and nothing would change.
    expect(tab.$("allow-input").value).toBe("1234567890");
    tab.$("allow-save").click();
    await tab.settle();
    expect(tab.$("allow-message").textContent).toBe("Nothing would change.");
    expect(tab.fetched.filter((f) => f.method === "PATCH")).toEqual([]);
    type(tab, "1234567891");
    saveAllowance(tab);
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PATCH").map((f) => f.body)).toEqual(['{"storage_allowance_bytes":1234567891}']);
  });

  it("Save sends the size in bytes with the anti-forgery header, then reads the list again rather than trusting what it sent", async () => {
    const after = MOCKUP.map((a) => (a.id === U2 ? { ...a, storage_allowance_bytes: 10 * GB, allowance_bytes: 10 * GB, over: false } : a));
    const tab = openAdmin(
      standard({
        "GET /api/v1/admin/accounts": [list(MOCKUP), list(after)],
        "GET /api/v1/admin/summary": [summary(3, MOCKUP_USED, STANDARD), summary(3, MOCKUP_USED + 1, STANDARD)],
        [`PATCH /api/v1/admin/workspaces/${W2}`]: { status: 200, json: { workspace_id: W2, allowance_bytes: 10 * GB, storage_allowance_bytes: 10 * GB, used_bytes: 5_690_831_667, over: false } },
      }),
    );
    await tab.settle();
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    const save = tab.$("allow-save");
    save.click();
    save.click();
    // While it runs, nothing in the question can be pressed, and Escape and a click outside do nothing.
    expect([save.textContent, save.disabled, tab.$("allow-cancel").disabled, tab.$("allow-input").hasAttribute("readonly")]).toEqual(["Saving…", true, true, true]);
    key(tab.$("allow-input"), "Escape");
    tab.$("allow-dialog").click();
    expect(tab.$("allow-dialog").hidden).toBe(false);
    // Tab and Shift+Tab keep the focus in the question, on its title, while the buttons are disabled.
    expect(key(tab.$("allow-input"), "Tab").defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(tab.$("allow-title"));
    expect(key(tab.$("allow-title"), "Tab", true).defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(tab.$("allow-title"));
    await tab.settle();
    const sent = tab.fetched.filter((f) => f.method === "PATCH");
    expect(sent.map((f) => [f.path, f.headers["X-Csrf-Token"], f.headers["content-type"], f.body])).toEqual([[`/api/v1/admin/workspaces/${W2}`, CSRF, "application/json", `{"storage_allowance_bytes":${10 * GB}}`]]);
    // The list and the summary are read again, and the row shows what the server now says.
    expect(tab.fetched.filter((f) => f.path === "/api/v1/admin/accounts")).toHaveLength(2);
    expect(tab.fetched.filter((f) => f.path === "/api/v1/admin/summary")).toHaveLength(2);
    expect(tab.$("allow-dialog").hidden).toBe(true);
    expect(rowOf(rows(tab)[1])).toMatchObject({ used: "5.3 GB", over: [], allowance: "10 GB", bar: { cls: "mini", width: "53%" } });
    // Back on the workspace's page, which shows the new allowance too.
    expect(tab.doc.activeElement).toBe(tab.$("detail-title"));
    expect(tab.$("edit-rows").textContent).toContain("10 GB");
    expect([save.textContent, save.disabled, tab.$("allow-cancel").disabled]).toEqual(["Continue", false, false]);
    expect(tab.doc.body.all().filter((e) => e.hasAttribute("inert") || e.hasAttribute("aria-hidden") && ["dash-top", "admin"].includes(e.id))).toEqual([]);
  });

  it("a save that worked but whose list cannot be read again says so and keeps the numbers shown", async () => {
    for (const failure of [{ status: 500, json: { error: "internal" } }, "network"] as Answer[]) {
      const tab = openAdmin(
        standard({
          "GET /api/v1/admin/accounts": [list(MOCKUP), failure],
          [`PATCH /api/v1/admin/workspaces/${W2}`]: { status: 200, json: { workspace_id: W2, allowance_bytes: 10 * GB, storage_allowance_bytes: 10 * GB, used_bytes: 5_690_831_667, over: false } },
        }),
      );
      await tab.settle();
      const before = rows(tab).map(rowOf);
      allowFor(rows(tab)[1]);
      type(tab, "10 GB");
      saveAllowance(tab);
      await tab.settle();
      expect(tab.$("allow-dialog").hidden).toBe(true);
      expect([tab.$("admin-message").textContent, tab.$("admin-message").hidden]).toEqual(["The change was made, but the list could not be loaded again. Reload the page to see it.", false]);
      expect(rows(tab).map(rowOf)).toEqual(before);
      expect(tab.$("admin-summary").textContent).toBe("3 accounts · 6.6 GB used in all · standard allowance 5 GB");
      expect(tab.doc.activeElement).toBe(tab.$("detail-title"));
    }
  });

  it("an empty field sends null, which puts the workspace back on the standard allowance", async () => {
    const tab = openAdmin(standard({ [`PATCH /api/v1/admin/workspaces/${W3}`]: { status: 200, json: { workspace_id: W3, allowance_bytes: STANDARD, storage_allowance_bytes: null, used_bytes: 96 * MB, over: false } } }));
    await tab.settle();
    allowFor(rows(tab)[2]);
    expect(tab.$("allow-input").value).toBe("20 GB");
    type(tab, "  ");
    saveAllowance(tab);
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PATCH").map((f) => f.body)).toEqual(['{"storage_allowance_bytes":null}']);
  });

  it("a size that cannot be read says how to write one and sends nothing", async () => {
    const tab = openAdmin(standard());
    await tab.settle();
    allowFor(rows(tab)[0]);
    for (const text of ["1,5 GB", "10 TB", "-1", "lots", "9007199254740992"]) {
      type(tab, text);
      tab.$("allow-save").click();
      await tab.settle();
      expect(tab.$("allow-message").textContent, text).toBe("Write a size such as 500 MB or 10 GB.");
      expect(tab.$("allow-message").hidden, text).toBe(false);
      expect(tab.$("allow-input").getAttribute("aria-invalid"), text).toBe("true");
      expect(tab.doc.activeElement).toBe(tab.$("allow-input"));
    }
    expect(tab.fetched.filter((f) => f.method !== "GET")).toEqual([]);
    // Typing again clears the complaint.
    type(tab, "1 GB");
    expect([tab.$("allow-message").textContent, tab.$("allow-message").hidden, tab.$("allow-input").getAttribute("aria-invalid")]).toEqual(["", true, null]);
  });

  it("a save that fails says so with the approved sentences, keeps the question open, gives the buttons back and reads the list again", async () => {
    for (const [answer, text] of [[{ status: 429, json: { error: "rate_limited" } }, TOO_MANY], [{ status: 404, json: { error: "not_found" } }, FAILED], [{ status: 400, json: { error: "bad_allowance" } }, FAILED], [{ status: 500, json: { error: "internal" } }, FAILED], ["network", FAILED]] as const) {
      const tab = openAdmin(standard({ [`PATCH /api/v1/admin/workspaces/${W1}`]: answer as Answer }));
      await tab.settle();
      allowFor(rows(tab)[0]);
      type(tab, "2 GB");
      saveAllowance(tab);
      await tab.settle();
      expect(tab.$("allow-message").textContent, JSON.stringify(answer)).toBe(text);
      expect(tab.$("allow-dialog").hidden).toBe(false);
      expect([tab.$("allow-save").textContent, tab.$("allow-save").disabled, tab.$("allow-cancel").disabled, tab.$("allow-input").hasAttribute("readonly")]).toEqual(["Save change", false, false, false]);
      expect(tab.fetched.filter((f) => f.path === "/api/v1/admin/accounts"), JSON.stringify(answer)).toHaveLength(2);
      expect(tab.doc.activeElement).toBe(tab.$("allow-save"));
      // Back to the size, then closing it gives the focus to the workspace's page's Change as it was drawn again.
      tab.$("allow-cancel").click();
      tab.$("allow-cancel").click();
      expect(tab.doc.activeElement).toBe(allowanceChange(rows(tab)[0]));
    }
    const out = openAdmin(standard({ [`PATCH /api/v1/admin/workspaces/${W1}`]: SIGNED_OUT }));
    await out.settle();
    allowFor(rows(out)[0]);
    type(out, "2 GB");
    saveAllowance(out);
    await out.settle();
    expect(out.left()).toBe("/signin");
  });

  it("the question keeps the keyboard: Escape anywhere closes it, Tab and Shift+Tab go round its controls, a click on the backdrop closes it", async () => {
    const tab = openAdmin(standard());
    await tab.settle();
    allowFor(rows(tab)[1]);
    const opener = allowanceChange(rows(tab)[1]);
    const [input, cancel, save] = ["allow-input", "allow-cancel", "allow-save"].map((id) => tab.$(id));
    // Tab from the last goes to the first, Shift+Tab from the first to the last; in between the browser moves.
    tab.doc.activeElement = save;
    expect(key(save, "Tab").defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(input);
    expect(key(input, "Tab", true).defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(save);
    // In between, the question moves the focus itself, as every dashboard question does (Dash.question).
    cancel.focus();
    expect(key(cancel, "Tab").defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(save);
    cancel.focus();
    expect(key(cancel, "Tab", true).defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(input);
    // Focus that got out of the question (on the page itself) is brought back by Tab, at the document.
    tab.doc.activeElement = tab.doc.body;
    expect(key(tab.doc.body, "Tab").defaultPrevented).toBe(true);
    expect(tab.doc.activeElement).toBe(input);
    // Escape at the document closes it, wherever the focus is.
    tab.doc.activeElement = tab.doc.body;
    key(tab.doc.body, "Escape");
    expect(tab.$("allow-dialog").hidden).toBe(true);
    expect(tab.doc.activeElement).toBe(opener);
    // Closed, the document's keys are left alone.
    expect(key(tab.doc.body, "Tab").defaultPrevented).toBe(false);
    // A click on the backdrop closes it; a click inside the question does not.
    opener.click();
    tab.$("allow-title").click();
    input.click();
    expect(tab.$("allow-dialog").hidden).toBe(false);
    tab.$("allow-dialog").click();
    expect(tab.$("allow-dialog").hidden).toBe(true);
    expect(tab.doc.activeElement).toBe(opener);
    expect(tab.fetched.filter((f) => f.method !== "GET")).toEqual([]);
  });
});

describe("the allowance question: an allowance that leaves no room, Enter, and what a screen reader hears", () => {
  // Proposed (review follow-ups B2, then M1): one sentence, with no advice that could lead in a circle.
  const ZERO = "An allowance of 0 refuses every upload from this workspace.";
  const SAVED: Answer = { status: 200, json: { workspace_id: W2, allowance_bytes: 10 * GB, storage_allowance_bytes: 10 * GB, used_bytes: 5_690_831_667, over: false } };

  it("an allowance of 0 warns and asks Save anyway, for a workspace that uses nothing and for one that uses some", async () => {
    const empty = account(U1, W1, { workspace_name: "Empty", used_bytes: 0 });
    const some = account(U2, W2, { workspace_name: "Some", used_bytes: 5 * MB });
    const tab = openAdmin(standard({ "GET /api/v1/admin/accounts": list([empty, some]), [`PATCH /api/v1/admin/workspaces/${W1}`]: { status: 200, json: { workspace_id: W1, allowance_bytes: 0, storage_allowance_bytes: 0, used_bytes: 0, over: false } } }));
    await tab.settle();
    for (const row of [0, 1]) {
      allowFor(rows(tab)[row]);
      type(tab, "0");
      expect([tab.$("allow-warn").textContent, tab.$("allow-warn").shown, tab.$("allow-hint").shown, tab.$("allow-save").textContent], String(row)).toEqual([ZERO, true, false, "Continue"]);
      type(tab, "0 GB");
      expect(tab.$("allow-warn").textContent, String(row)).toBe(ZERO);
      tab.$("allow-cancel").click();
    }
    // Above what is used, no warning: 1 KB for the empty workspace, 6 MB for the other.
    allowFor(rows(tab)[0]);
    type(tab, "1 KB");
    expect([tab.$("allow-warn").shown, tab.$("allow-hint").shown, tab.$("allow-save").textContent]).toEqual([false, true, "Continue"]);
    tab.$("allow-cancel").click();
    allowFor(rows(tab)[1]);
    type(tab, "6 MB");
    expect([tab.$("allow-warn").shown, tab.$("allow-save").textContent]).toEqual([false, "Continue"]);
    // Exactly what it uses, and below it.
    type(tab, "5 MB");
    expect(tab.$("allow-warn").textContent).toBe("That is exactly what this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 5 MB.");
    type(tab, "4 MB");
    expect(tab.$("allow-warn").textContent).toBe("That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 4 MB.");
    tab.$("allow-cancel").click();
    // Saving 0 anyway sends 0: the confirmation says the warning again.
    allowFor(rows(tab)[0]);
    type(tab, "0");
    tab.$("allow-save").click();
    expect(tab.$("allow-confirm").textContent).toContain(ZERO);
    tab.$("allow-save").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PATCH").map((f) => f.body)).toEqual(['{"storage_allowance_bytes":0}']);
  });

  it("with no standard allowance a typed 0 gives the same sentence, and an empty field (no allowance) none", async () => {
    const empty = account(U1, W1, { workspace_name: "Empty", used_bytes: 0, standard: null });
    const tab = openAdmin(standard({ "GET /api/v1/admin/summary": summary(1, 0, null), "GET /api/v1/admin/accounts": list([empty]) }));
    await tab.settle();
    allowFor(rows(tab)[0]);
    type(tab, "0");
    expect([tab.$("allow-warn").textContent, tab.$("allow-save").textContent]).toEqual([ZERO, "Continue"]);
    // An empty field is no allowance at all: nothing to warn about.
    type(tab, "");
    expect([tab.$("allow-warn").shown, tab.$("allow-save").textContent]).toEqual([false, "Continue"]);
  });

  it("the warning is decided on the allowance that would apply: an empty field with a standard allowance of 0 is 0, and never 'under 0 bytes'", async () => {
    const empty = account(U1, W1, { workspace_name: "Empty", used_bytes: 0, standard: 0 });
    const some = account(U2, W2, { workspace_name: "Some", used_bytes: 5 * MB, standard: 0 });
    const tab = openAdmin(standard({ "GET /api/v1/admin/summary": summary(2, 5 * MB, 0), "GET /api/v1/admin/accounts": list([empty, some]) }));
    await tab.settle();
    for (const row of [0, 1]) {
      allowFor(rows(tab)[row]);
      type(tab, "");
      expect([tab.$("allow-warn").textContent, tab.$("allow-warn").shown, tab.$("allow-save").textContent], String(row)).toEqual([ZERO, true, "Continue"]);
      type(tab, "0");
      expect(tab.$("allow-warn").textContent, String(row)).toBe(ZERO);
      expect(tab.$("allow-warn").textContent, String(row)).not.toContain("0 bytes");
      tab.$("allow-cancel").click();
    }
  });

  it("a typed 0 gives the one sentence whether the standard allowance is above or below what the workspace uses", async () => {
    for (const standardBytes of [5 * GB, 1 * MB]) {
      const some = account(U2, W2, { workspace_name: "Some", used_bytes: 5 * MB, standard: standardBytes });
      const tab = openAdmin(standard({ "GET /api/v1/admin/summary": summary(1, 5 * MB, standardBytes), "GET /api/v1/admin/accounts": list([some]) }));
      await tab.settle();
      allowFor(rows(tab)[0]);
      type(tab, "0");
      expect([tab.$("allow-warn").textContent, tab.$("allow-save").textContent], String(standardBytes)).toEqual([ZERO, "Continue"]);
    }
  });

  it("the field is tied to the hint or to the warning for a screen reader, never to the one that is hidden", async () => {
    const tab = openAdmin(standard());
    await tab.settle();
    allowFor(rows(tab)[1]);
    const input = tab.$("allow-input");
    type(tab, "10 GB");
    expect(input.getAttribute("aria-describedby")).toBe("allow-hint allow-message");
    type(tab, "1 GB");
    expect(input.getAttribute("aria-describedby")).toBe("allow-warn allow-message");
    type(tab, "0");
    expect(input.getAttribute("aria-describedby")).toBe("allow-warn allow-message");
    type(tab, "lots");
    expect(input.getAttribute("aria-describedby")).toBe("allow-hint allow-message");
  });

  it("Enter in the field goes on, once, as Continue does; Save change sends", async () => {
    const tab = openAdmin(standard({ [`PATCH /api/v1/admin/workspaces/${W2}`]: SAVED }));
    await tab.settle();
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    expect(key(tab.$("allow-input"), "Enter").defaultPrevented).toBe(true);
    expect(tab.$("allow-title").textContent).toBe("Change the storage allowance?");
    // A second Enter (the field is hidden now) and a held key's repeats send nothing.
    key(tab.$("allow-input"), "Enter");
    key(tab.$("allow-input"), "Enter", false, true);
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PATCH")).toEqual([]);
    tab.$("allow-save").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PATCH").map((f) => f.body)).toEqual([`{"storage_allowance_bytes":${10 * GB}}`]);
    expect(tab.$("allow-dialog").hidden).toBe(true);
    // Other keys type as usual.
    allowFor(rows(tab)[1]);
    expect(key(tab.$("allow-input"), "a").defaultPrevented).toBe(false);
  });

  it("a double click on Save sends one request", async () => {
    const tab = openAdmin(standard({ [`PATCH /api/v1/admin/workspaces/${W2}`]: SAVED }));
    await tab.settle();
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    tab.$("allow-save").click();
    tab.$("allow-save").click();
    tab.$("allow-save").dispatch("click");
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "PATCH")).toHaveLength(1);
  });
});

describe("the list with two pages loaded: one request at a time", () => {
  const U4 = "usr_" + "4".repeat(24);
  const U5 = "usr_" + "5".repeat(24);
  const U6 = "usr_" + "6".repeat(24);
  const PAGE2 = [account(U4, "ws_" + "4".repeat(24), { username: "tess" }), account(U5, "ws_" + "5".repeat(24), { username: "rook" })];
  const PAGE3 = [account(U6, "ws_" + "6".repeat(24), { username: "vale" })];
  const SAVED: Answer = { status: 200, json: { workspace_id: W2, allowance_bytes: 10 * GB, storage_allowance_bytes: 10 * GB, used_bytes: 5_690_831_667, over: false } };
  const names = (tab: Tab) => rows(tab).map((r) => rowOf(r).name);

  /** A responder over three pages of accounts; while holding, every GET waits until the test releases it, in order. */
  function paged(extra: Record<string, Answer | Answer[]> = {}) {
    const waiting: { path: string; release: () => void }[] = [];
    let holding = false;
    const base = standard({
      "GET /api/v1/admin/summary": summary(6, MOCKUP_USED, STANDARD),
      "GET /api/v1/admin/accounts": list(MOCKUP, U3),
      [`GET /api/v1/admin/accounts?after=${U3}`]: list(PAGE2, U5),
      [`GET /api/v1/admin/accounts?after=${U5}`]: list(PAGE3),
      ...extra,
    });
    const respond: Responder = (req) => {
      if (!holding || req.method !== "GET" || req.path.startsWith("/api/v1/admin/workspaces/")) return base(req);
      return new Promise<Answer>((resolve) => waiting.push({ path: req.path, release: () => resolve(base(req) as Answer) }));
    };
    return { respond, hold: (on: boolean) => (holding = on), waiting };
  }

  async function twoPages(p: ReturnType<typeof paged>): Promise<Tab> {
    const tab = openAdmin(p.respond);
    await tab.settle();
    tab.$("admin-more").click();
    await tab.settle();
    expect(names(tab)).toEqual(["morgan", "mara", "bram", "tess", "rook"]);
    return tab;
  }

  it("Show more does nothing, and is disabled, while the list is read again after a save", async () => {
    const p = paged({ [`PATCH /api/v1/admin/workspaces/${W2}`]: SAVED });
    const tab = await twoPages(p);
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    p.hold(true);
    saveAllowance(tab);
    await tab.settle();
    // The save is done; the list is being read again, and the site's audit record with it (rework B11).
    expect(p.waiting.map((w) => w.path)).toEqual(["/api/v1/admin/audit?kind=admin", "/api/v1/admin/summary", "/api/v1/admin/accounts"]);
    expect(tab.$("admin-more").disabled).toBe(true);
    tab.$("admin-more").click();
    tab.$("admin-more").dispatch("click");
    await tab.settle();
    expect(tab.fetched.filter((f) => f.path === `/api/v1/admin/accounts?after=${U5}`)).toEqual([]);
    p.hold(false);
    while (p.waiting.length > 0) {
      p.waiting.shift()!.release();
      await tab.settle();
    }
    expect(names(tab)).toEqual(["morgan", "mara", "bram", "tess", "rook"]);
    tab.$("detail-back").click();
    expect([tab.$("admin-more").shown, tab.$("admin-more").disabled]).toEqual([true, false]);
    expect(tab.fetched.filter((f) => f.path === `/api/v1/admin/accounts?after=${U5}`)).toEqual([]);
  });

  it("a save while Show more is on its way: the list is read again only after it, with every page it then has, nothing twice and nothing dropped", async () => {
    const p = paged({ [`PATCH /api/v1/admin/workspaces/${W2}`]: SAVED });
    const tab = await twoPages(p);
    p.hold(true);
    tab.$("admin-more").click();
    await tab.settle();
    expect(p.waiting.map((w) => w.path)).toEqual([`/api/v1/admin/accounts?after=${U5}`]);
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    saveAllowance(tab);
    await tab.settle();
    // The save went out; its reading of the list waits for Show more. (The workspace's page asked for its audit record when it opened; that read is held too, and is no read of the list.)
    expect(tab.fetched.filter((f) => f.method === "PATCH")).toHaveLength(1);
    expect(p.waiting.map((w) => w.path).filter((path) => !path.startsWith("/api/v1/admin/audit?"))).toEqual([`/api/v1/admin/accounts?after=${U5}`]);
    p.hold(false);
    p.waiting.shift()!.release();
    await tab.settle();
    expect(names(tab)).toEqual(["morgan", "mara", "bram", "tess", "rook", "vale"]);
    // Then the list was read again with its three pages.
    const reads = tab.fetched.filter((f) => f.path.startsWith("/api/v1/admin/accounts")).map((f) => f.path);
    expect(reads.slice(-3)).toEqual(["/api/v1/admin/accounts", `/api/v1/admin/accounts?after=${U3}`, `/api/v1/admin/accounts?after=${U5}`]);
  });

  it("after a save that fails, the list is read again with both pages, nothing twice and nothing dropped", async () => {
    const p = paged({ [`PATCH /api/v1/admin/workspaces/${W2}`]: { status: 500, json: { error: "internal" } } });
    const tab = await twoPages(p);
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    saveAllowance(tab);
    await tab.settle();
    expect(tab.$("allow-message").textContent).toBe(FAILED);
    expect(names(tab)).toEqual(["morgan", "mara", "bram", "tess", "rook"]);
    expect(tab.fetched.filter((f) => f.path.startsWith("/api/v1/admin/accounts")).map((f) => f.path).slice(-2)).toEqual(["/api/v1/admin/accounts", `/api/v1/admin/accounts?after=${U3}`]);
    tab.$("allow-cancel").click();
    tab.$("allow-cancel").click();
    tab.$("detail-back").click();
    expect([tab.$("admin-more").shown, tab.$("admin-more").disabled]).toEqual([true, false]);
  });

  it("after a save that works, the list is read again with both pages, and the row shows the new allowance", async () => {
    const changed = MOCKUP.map((a) => (a.id === U2 ? { ...a, storage_allowance_bytes: 10 * GB, allowance_bytes: 10 * GB, over: false } : a));
    const p = paged({ "GET /api/v1/admin/accounts": [list(MOCKUP, U3), list(changed, U3)], [`PATCH /api/v1/admin/workspaces/${W2}`]: SAVED });
    const tab = await twoPages(p);
    allowFor(rows(tab)[1]);
    type(tab, "10 GB");
    saveAllowance(tab);
    await tab.settle();
    expect(names(tab)).toEqual(["morgan", "mara", "bram", "tess", "rook"]);
    expect(rowOf(rows(tab)[1]).allowance).toBe("10 GB");
    expect(tab.doc.activeElement).toBe(tab.$("detail-title"));
  });
});

// ---- Against the real app ----

describe("the Admin page against the real app", () => {
  it("the admin sees every account and sets, lowers and clears an allowance through the API", async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" }, storageAllowanceBytes: STANDARD });
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const member = await seedAccount(deps, { username: "realmember" });
    await deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["<b>Harbor</b> Studio", member.workspaceId]);
    const real = browser(deps, await sessionOf(deps, admin.userId));
    const tab = openAdmin(real.respond);
    await tab.settle();
    expect(tab.$("admin-summary").textContent).toBe("2 accounts · 0 bytes used in all · standard allowance 5 GB");
    expect(rows(tab).map(rowOf).map((r) => [r.name, r.tags, r.email, r.workspace, r.allowance])).toEqual([
      ["realadmin", ["Admin"], admin.email, "Account", "5 GB"],
      ["realmember", [], member.email, "<b>Harbor</b> Studio", "5 GB"],
    ]);

    allowFor(rows(tab)[1]);
    expect(tab.$("allow-title").textContent).toBe("Storage allowance for <b>Harbor</b> Studio");
    type(tab, "1.5 gb");
    saveAllowance(tab);
    await tab.settle();
    expect(tab.$("allow-dialog").hidden).toBe(true);
    expect(await deps.db.first("SELECT storage_allowance_bytes FROM workspace WHERE id = ?", [member.workspaceId])).toEqual({ storage_allowance_bytes: 1.5 * GB });
    expect(rowOf(rows(tab)[1]).allowance).toBe("1.5 GB");

    // Back to the standard allowance with an empty field.
    allowFor(rows(tab)[1]);
    expect(tab.$("allow-input").value).toBe("1.5 GB");
    type(tab, "");
    saveAllowance(tab);
    await tab.settle();
    expect(await deps.db.first("SELECT storage_allowance_bytes FROM workspace WHERE id = ?", [member.workspaceId])).toEqual({ storage_allowance_bytes: null });
    expect(rowOf(rows(tab)[1]).allowance).toBe("5 GB");
    const audit = await deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'allowance_set' ORDER BY rowid");
    expect(audit.map((a) => JSON.parse(a.detail))).toEqual([{ old_bytes: null, new_bytes: 1.5 * GB, actor: "realadmin" }, { old_bytes: 1.5 * GB, new_bytes: null, actor: "realadmin" }]);
  });

  it("a free plan that ended shows its last free day, as the customer reads it: until 30 May (stored 31 May 00:00) and a take-back at 04:00 on 1 June", async () => {
    for (const [until, now, day] of [[Date.UTC(2027, 4, 31), Date.UTC(2027, 4, 31, 0, 1), "30 May 2027"], [Date.UTC(2027, 5, 1, 4), Date.UTC(2027, 5, 1, 5), "1 Jun 2027"]] as const) {
      const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
      withBilling(deps);
      const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
      const member = await seedAccount(deps, { username: "realmember" });
      // The trial long over, the free plan's end stored as the moment it ended.
      await deps.db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = ?, granted_at = ?, trial_ends_at = ? WHERE id = ?", [until, until - 60 * 86_400_000, until - 30 * 86_400_000, member.workspaceId]);
      deps.now = () => now;
      const real = browser(deps, await sessionOf(deps, admin.userId));
      const tab = openAdmin(async (req) => {
        const answer = await real.respond(req);
        return req.path === "/api/v1/session" && answer !== "network" ? { ...answer, json: { ...(answer.json as Record<string, unknown>), billing: false } } : answer;
      });
      await tab.settle();
      const row = () => rows(tab).find((r) => rowOf(r).name === "realmember")!;
      // The Plan cell: the tag, and since when it is read-only (the stored moment's day: true as it stands).
      expect(cells(row())[2]!.textContent).toContain("Free plan ended");
      choose(row(), "Edit workspace");
      await tab.settle();
      // The Edit card's Plan row: the last free day.
      expect(tab.$("admin-detail").textContent).toContain(`Free plan ended ${day}`);
    }
  });

  it("on a site with billing, the admin opens a workspace's page and gives, takes back and edits through the two-step questions; each change is in the database and the note says so", async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    withBilling(deps);
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const member = await seedAccount(deps, { username: "realmember" });
    const real = browser(deps, await sessionOf(deps, admin.userId));
    // The stand-in document loads no further script: the session's billing flag (which loads the billing screens' script) is left out here.
    const tab = openAdmin(async (req) => {
      const answer = await real.respond(req);
      return req.path === "/api/v1/session" && answer !== "network" ? { ...answer, json: { ...(answer.json as Record<string, unknown>), billing: false } } : answer;
    });
    await tab.settle();
    const row = () => rows(tab).find((r) => rowOf(r).name === "realmember")!;
    // The Plan column, with the list's plan line.
    expect(cells(row())[2]!.textContent).toContain("Trial");
    choose(row(), "Edit workspace");
    await tab.settle();
    expect([tab.$("admin-list").hidden, tab.$("admin-detail").hidden, tab.$("detail-title").textContent]).toEqual([true, false, "Account"]);
    expect(tab.doc.activeElement).toBe(tab.$("detail-title"));
    const go = () => tab.$("ed-go").click();
    const pick = (id: string, value: string) => {
      tab.$(id).value = value;
      tab.$(id).dispatch("change");
    };
    // The plan: Essentials with no end date, in two steps.
    tab.$("edit-plan").click();
    expect(tab.$("ed-title").textContent).toBe("Plan for Account");
    pick("pl-plan", "essentials");
    go();
    expect([tab.$("ed-title").textContent, tab.$("ed-go").textContent, tab.$("ed-cancel").textContent]).toEqual(["Give Account Mythicshot Essentials for free?", "Give plan", "Back"]);
    expect(tab.$("ed-body").all().filter((e) => e.tagName === "dd").map((e) => e.textContent)).toEqual(["none", "Essentials, free, no end date"]);
    go();
    await tab.settle();
    expect(tab.$("edit-dialog").hidden).toBe(true);
    expect(await deps.db.first("SELECT granted_plan, granted_until FROM workspace WHERE id = ?", [member.workspaceId])).toEqual({ granted_plan: "essentials", granted_until: null });
    expect(tab.$("detail-note").textContent).toBe("Saved. Account: Essentials, free, no end date.");
    // Nothing changed: said in the first step, nothing sent.
    tab.$("edit-plan").click();
    go();
    expect(tab.$("ed-message").textContent).toBe("Nothing would change. Pick another plan or date.");
    tab.$("ed-cancel").click();
    // The name.
    tab.$("edit-name").click();
    tab.$("ws-name").value = "  Harbor Studio ";
    go();
    expect(tab.$("ed-title").textContent).toBe("Rename the workspace?");
    go();
    await tab.settle();
    expect((await deps.db.first<{ name: string }>("SELECT name FROM workspace WHERE id = ?", [member.workspaceId]))!.name).toBe("Harbor Studio");
    expect(tab.$("detail-title").textContent).toBe("Harbor Studio");
    // The note names the new name once (the approved wording).
    expect(tab.$("detail-note").textContent).toBe("Saved. Workspace name: Harbor Studio.");
    // The username: held back until the box is ticked, then a warning in the confirmation.
    tab.$("edit-username").click();
    tab.$("us-name").value = "mythicshot-team";
    go();
    expect(tab.$("ed-message").textContent).toBe("The site holds this name back. Tick the box below to give it anyway.");
    tab.$("us-reserved").click();
    go();
    expect(tab.$("ed-body").textContent).toContain("This name is held back for the site itself. Give it only to an account the site runs.");
    go();
    await tab.settle();
    expect((await deps.db.first<{ username: string }>("SELECT username FROM user WHERE id = ?", [member.userId]))!.username).toBe("mythicshot-team");
    // The workspace it belongs to, then the new username: not the doubled shape.
    expect(tab.$("detail-note").textContent).toBe("Saved. Username of Harbor Studio: mythicshot-team.");
    // Take the plan back: back on the trial.
    tab.$("edit-plan").click();
    pick("pl-plan", "none");
    go();
    // The box opens on the workspace's own read, made again then (rework round 2, D10).
    await tab.settle();
    expect([tab.$("ed-title").textContent, tab.$("ed-go").textContent, tab.$("ed-go").className]).toEqual(["Take back the free plan from Harbor Studio?", "Take back", "btn danger"]);
    go();
    await tab.settle();
    expect((await deps.db.first<{ until: number | null }>("SELECT granted_until AS until FROM workspace WHERE id = ?", [member.workspaceId]))!.until).not.toBeNull();
    // The trial's end, now that it is on its trial again.
    tab.$("edit-trial").click();
    const day = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    tab.$("tr-date").value = day;
    go();
    expect(tab.$("ed-title").textContent).toBe("Change the trial end of Harbor Studio?");
    go();
    await tab.settle();
    expect((await deps.db.first<{ t: number }>("SELECT trial_ends_at AS t FROM workspace WHERE id = ?", [member.workspaceId]))!.t).toBe(Date.parse(day) + 86_400_000 - 1);
    // Every change is one row in the audit record, by this admin.
    const events = await deps.db.all<{ event: string; user_id: string }>("SELECT event, user_id FROM audit WHERE event IN ('plan_granted', 'workspace_renamed', 'username_changed', 'trial_end_set') ORDER BY at, rowid");
    expect(events.map((e) => [e.event, e.user_id])).toEqual([["plan_granted", admin.userId], ["workspace_renamed", admin.userId], ["username_changed", admin.userId], ["plan_granted", admin.userId], ["trial_end_set", admin.userId]]);
    // Back to accounts.
    tab.$("detail-back").click();
    expect([tab.$("admin-list").hidden, tab.$("admin-detail").hidden]).toEqual([false, true]);
  });

  it("taking a free plan back shows the read-only and removal box only for a workspace that would really be on an ended clock, with the server's dates; never for an exempt one, the site's own or a shared one", async () => {
    const DAY = 86_400_000;
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    withBilling(deps);
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const over = await seedAccount(deps, { username: "overmember" });
    const byhand = await seedAccount(deps, { username: "handmember" });
    const own = await seedAccount(deps, { username: "sitemember" });
    const shared = await seedAccount(deps, { username: "sharedmember" });
    const running = await seedAccount(deps, { username: "runmember" });
    const past = Date.now() - 10 * DAY;
    for (const w of [over, byhand, own, shared]) await deps.db.run("UPDATE workspace SET trial_ends_at = ?, granted_plan = 'essentials', granted_until = NULL, granted_at = ? WHERE id = ?", [past, past, w.workspaceId]);
    await deps.db.run("UPDATE workspace SET granted_plan = 'personal', granted_until = NULL, granted_at = ? WHERE id = ?", [past, running.workspaceId]);
    await deps.db.run("UPDATE workspace SET storage_allowance_bytes = 5000 WHERE id = ?", [byhand.workspaceId]);
    await deps.db.run("INSERT INTO setup (id, workspace_id, completed_at) VALUES (1, ?, 1)", [own.workspaceId]);
    // A second account of it, as an older build recorded one (its own row names the workspace).
    await deps.db.run("INSERT INTO user (id, workspace_id, email, created_at) VALUES (?, ?, 'second@example.com', 1)", ["usr_" + "5".repeat(24), shared.workspaceId]);
    const real = browser(deps, await sessionOf(deps, admin.userId));
    let failDetail = false;
    const tab = openAdmin(async (req) => {
      if (failDetail && req.method === "GET" && /^\/api\/v1\/admin\/workspaces\/ws_[0-9a-f]{24}$/.test(req.path)) return "network";
      const answer = await real.respond(req);
      return req.path === "/api/v1/session" && answer !== "network" ? { ...answer, json: { ...(answer.json as Record<string, unknown>), billing: false } } : answer;
    });
    await tab.settle();
    const detailReads = () => tab.fetched.filter((f) => f.method === "GET" && /^\/api\/v1\/admin\/workspaces\/ws_/.test(f.path)).length;
    const confirmation = async (username: string) => {
      tab.$("detail-back").click();
      choose(rows(tab).find((r) => rowOf(r).name === username)!, "Edit workspace");
      await tab.settle();
      tab.$("edit-plan").click();
      tab.$("pl-plan").value = "none";
      tab.$("pl-plan").dispatch("change");
      // The box opens on the workspace's own read, made again then (rework round 2, D10).
      const reads = detailReads();
      tab.$("ed-go").click();
      await tab.settle();
      expect(detailReads(), username).toBe(reads + 1);
      expect(tab.$("ed-go").textContent, username).toBe("Take back");
      const text = tab.$("ed-body").textContent;
      tab.$("ed-cancel").click();
      tab.$("ed-cancel").click();
      return text;
    };
    tab.$("detail-back").click();
    choose(rows(tab).find((r) => rowOf(r).name === "overmember")!, "Edit workspace");
    await tab.settle();
    // On an ended clock from now: the box, with the clock's own days (links 30 days, removal the day after 90).
    const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    const now = Date.now();
    // The workspace's read failing as the box would open: no confirmation without what it leads to; it says the read failed and stays on the first step.
    tab.$("detail-back").click();
    choose(rows(tab).find((r) => rowOf(r).name === "overmember")!, "Edit workspace");
    await tab.settle();
    tab.$("edit-plan").click();
    tab.$("pl-plan").value = "none";
    tab.$("pl-plan").dispatch("change");
    failDetail = true;
    tab.$("ed-go").click();
    await tab.settle();
    failDetail = false;
    expect(tab.$("ed-go").textContent).toBe("Continue");
    expect(tab.$("ed-body").textContent).not.toContain("read-only");
    expect(tab.shows().join(" ")).toContain(FAILED);
    tab.$("ed-cancel").click();
    const overText = await confirmation("overmember");
    expect(overText).toContain("Their workspace becomes read-only now");
    expect(overText).toContain("Their links stay up until " + day(now + 30 * DAY));
    expect(overText).toContain("removed on " + day(Math.floor((now + 90 * DAY) / DAY) * DAY + DAY));
    // Exempt (an allowance set by hand, no subscription), the site's own workspace, one with two accounts: no box.
    for (const name of ["handmember", "sitemember", "sharedmember"]) {
      const text = await confirmation(name);
      expect(text, name).not.toContain("read-only");
      expect(text, name).not.toContain("removed on");
    }
    // Days left on the trial: back on it.
    const runText = await confirmation("runmember");
    expect(runText).toContain("They go back to their trial, which ends on ");
    expect(runText).not.toContain("read-only");
    // Everything in the box comes from the read made as it opens (rework round 3, F6): a trial end and a plan
    // changed since the page was drawn show as they are now.
    tab.$("detail-back").click();
    choose(rows(tab).find((r) => rowOf(r).name === "runmember")!, "Edit workspace");
    await tab.settle();
    tab.$("edit-plan").click();
    tab.$("pl-plan").value = "none";
    tab.$("pl-plan").dispatch("change");
    const later = Date.now() + 200 * DAY;
    await deps.db.run("UPDATE workspace SET trial_ends_at = ?, granted_plan = 'essentials' WHERE id = ?", [later, running.workspaceId]);
    tab.$("ed-go").click();
    await tab.settle();
    expect(tab.$("ed-body").textContent).toContain("They go back to their trial, which ends on " + day(later));
    expect(tab.$("ed-body").all().filter((e) => e.tagName === "dd").map((e) => e.textContent)[0]).toBe("Essentials, free, no end date");
    tab.$("ed-cancel").click();
    tab.$("ed-cancel").click();
    // The answer says it, for any client.
    const takeBack = async (ws: string) => ((await real.respond({ method: "GET", path: `/api/v1/admin/workspaces/${ws}`, headers: {} } as Parameters<typeof real.respond>[0])) as { json: { take_back: unknown } }).json.take_back;
    expect(await takeBack(byhand.workspaceId)).toEqual({ state: "exempt", links_down_at: null, removal_day: null });
    expect(await takeBack(shared.workspaceId)).toEqual({ state: "ended", links_down_at: null, removal_day: null });
    expect(await takeBack(own.workspaceId)).toEqual({ state: "ended", links_down_at: null, removal_day: null });
  });

  it("the record's sentence follows the audit trim's last run: the first sentence alone when no period is known, never that none are deleted; the admin rows' period under Admin actions, both periods under Everything", async () => {
    const off = openAdmin(standard());
    await off.settle();
    // Even an answer of an older build that still said null shows the first sentence only (rework round 3, F4).
    expect([off.$("site-audit-keep").hidden, off.$("site-audit-keep").textContent]).toEqual([false, "Entries cannot be changed or deleted from this page."]);
    const on = openAdmin(standard({ "GET /api/v1/admin/audit*": { status: 200, json: { rows: [], next: null, keep: { keep_days: 365, admin_keep_days: 2555 } } } }));
    await on.settle();
    expect(on.$("site-audit-keep").textContent).toBe("Entries cannot be changed or deleted from this page. They are kept for 7 years, also after an account is deleted.");
    on.$("site-audit-filter").value = "all";
    on.$("site-audit-filter").dispatch("change");
    await on.settle();
    expect(on.$("site-audit-keep").textContent).toBe("Entries cannot be changed or deleted from this page. Admin actions are kept for 7 years and the rest for 12 months, also after an account is deleted.");
    const unknown = openAdmin(standard({ "GET /api/v1/admin/audit*": { status: 200, json: { rows: [], next: null, keep: { keep_days: null, admin_keep_days: null } } } }));
    await unknown.settle();
    expect(unknown.$("site-audit-keep").textContent).toBe("Entries cannot be changed or deleted from this page.");
    const same = openAdmin(standard({ "GET /api/v1/admin/audit*": { status: 200, json: { rows: [], next: null, keep: { keep_days: 400, admin_keep_days: 400 } } } }));
    await same.settle();
    same.$("site-audit-filter").value = "all";
    same.$("site-audit-filter").dispatch("change");
    await same.settle();
    expect(same.$("site-audit-keep").textContent).toBe("Entries cannot be changed or deleted from this page. They are kept for 400 days, also after an account is deleted.");
  });

  it("the audit record cards: the workspace's own rows and the site's, read-only, as text, with Show, older pages and the CSV file", async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    withBilling(deps);
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const member = await seedAccount(deps, { username: "realmember" });
    const real = browser(deps, await sessionOf(deps, admin.userId));
    const tab = openAdmin(async (req) => {
      const answer = await real.respond(req);
      return req.path === "/api/v1/session" && answer !== "network" ? { ...answer, json: { ...(answer.json as Record<string, unknown>), billing: false } } : answer;
    });
    await tab.settle();
    // The site's card, under the Accounts card: no admin action yet.
    expect([tab.$("site-audit-empty").hidden, tab.$("site-audit-table").hidden]).toEqual([false, true]);
    const row = () => rows(tab).find((r) => rowOf(r).name === "realmember")!;
    choose(row(), "Edit workspace");
    await tab.settle();
    expect(tab.$("audit-empty").hidden).toBe(false);
    // A rename whose name holds markup: the row shows it as text, before and after.
    tab.$("edit-name").click();
    tab.$("ws-name").value = "<img src=x onerror=alert(1)>";
    tab.$("ed-go").click();
    tab.$("ed-go").click();
    await tab.settle();
    const auditRows = () => tab.$("audit-rows").children.filter((c): c is FakeElement => c instanceof FakeElement);
    expect(auditRows()).toHaveLength(1);
    const cellsOf = (r: FakeElement) => r.children.filter((c): c is FakeElement => c instanceof FakeElement);
    const [when, who, what, before, after] = cellsOf(auditRows()[0]!);
    expect(when!.textContent).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2} UTC$/);
    expect(who!.textContent).toBe("realadmin (admin)");
    expect((what!.children[0] as FakeElement).textContent).toBe("Workspace name");
    expect(what!.textContent).toContain('workspace_renamed before="Account" after="<img src=x onerror=alert(1)>" actor="realadmin"');
    expect([before!.textContent, after!.textContent]).toEqual(["Account", "<img src=x onerror=alert(1)>"]);
    expect(tab.$("audit-rows").all().some((e) => e.tagName === "img")).toBe(false);
    // The site's card is read again after the edit: the same row is at its top without a reload (rework B11).
    const siteRows = () => tab.$("site-audit-rows").children.filter((c): c is FakeElement => c instanceof FakeElement);
    expect([tab.$("site-audit-empty").hidden, tab.$("site-audit-table").hidden]).toEqual([true, false]);
    expect(siteRows()).toHaveLength(1);
    expect(cellsOf(siteRows()[0]!)[4]!.textContent).toBe("<img src=x onerror=alert(1)>");
    // An admin since deleted: "Deleted account", then the username the row recorded, then the row's account id.
    const gone = "usr_" + "e".repeat(24);
    await deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'trial_end_set', ?, ?, NULL, ?)", [`aud_${"f".repeat(24)}`, Date.now() + 60_000, gone, member.workspaceId, JSON.stringify({ before: null, after: Date.now(), actor: "<b>formeradmin</b>" })]);
    tab.$("site-audit-filter").dispatch("change");
    await tab.settle();
    const goneWho = cellsOf(siteRows()[0]!)[1]!;
    expect(goneWho.children.filter((c): c is FakeElement => c instanceof FakeElement).map((c) => c.textContent)).toEqual(["Deleted account", "<b>formeradmin</b>", gone]);
    expect(goneWho.all().some((e) => e.tagName === "b")).toBe(false);
    // Everything: the sign-ins too, and the period of the rest.
    tab.$("audit-filter").value = "all";
    tab.$("audit-filter").dispatch("change");
    await tab.settle();
    expect(tab.fetched.some((f) => f.path === `/api/v1/admin/audit?kind=all&workspace=${member.workspaceId}`)).toBe(true);
    // This site's trim never ran: it may delete at its first run, so only the first sentence, whichever filter (rework round 2, D3).
    expect(tab.$("audit-keep").textContent).toBe("Entries cannot be changed or deleted from this page.");
    // Older pages: more than a page of rows, then Show older entries adds the rest.
    for (let i = 0; i < 60; i++) await deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'signin', ?, ?, NULL, NULL)", [`aud_${(i + 1).toString(16).padStart(24, "0")}`, 1_000 + i, member.userId, member.workspaceId]);
    tab.$("audit-filter").dispatch("change");
    await tab.settle();
    expect(auditRows()).toHaveLength(50);
    expect(tab.$("audit-more").hidden).toBe(false);
    tab.$("audit-more").click();
    await tab.settle();
    expect(auditRows().length).toBeGreaterThan(60);
    expect(tab.$("audit-more").hidden).toBe(true);
    // The file: a plain link to the CSV of what the card shows.
    const opened: string[] = [];
    tab.doc.body.addEventListener("click", (ev) => {
      const a = ev.target as unknown as { tagName: string; href: string };
      if (a.tagName === "a") opened.push(a.href);
    });
    tab.$("audit-export").click();
    await tab.settle();
    // The server plans the part first (csv_part), then the file is that part by its cursor (rework round 4, I1).
    expect(tab.fetched.some((f) => f.path === `/api/v1/admin/audit?kind=all&workspace=${member.workspaceId}&csv_part=1`)).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatch(new RegExp(`^/api/v1/admin/audit\\.csv\\?kind=all&workspace=${member.workspaceId}&part=[A-Za-z0-9_-]+$`));
    // Every row fits in one part: how many were asked for and their numbers in the record's own order, the part again,
    // and the next part still on offer for entries written later (I2; round 5, L1 to L3).
    expect(tab.$("audit-csv-range").textContent).toMatch(/^Part asked for: \d+ entries, numbered \d+ to \d+ in the record's own order\. Entries written later can be downloaded as a next part\.$/);
    expect([tab.$("audit-csv-more").hidden, tab.$("audit-csv-again").hidden, tab.$("audit-csv-next").hidden]).toEqual([false, false, false]);
    // No control on either card changes or deletes an entry: the only requests they make are reads.
    expect(tab.fetched.filter((f) => f.path.startsWith("/api/v1/admin/audit")).every((f) => f.method === "GET")).toBe(true);
  });

  it("the CSV file in parts from the page: what was asked for, the part again, the next part asked once from the part's own end whatever Show older entries does; rows written meanwhile are in a later part; every row once (rework round 4, I1 and I2; round 2 D11)", { timeout: 600_000 }, async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    withBilling(deps);
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const member = await seedAccount(deps, { username: "realmember" });
    const cookie = await sessionOf(deps, admin.userId);
    const real = browser(deps, cookie);
    let made = 0;
    const add = async (count: number, at: (k: number) => number) => {
      for (let i = 0; i < count; i += 500) {
        await deps.db.batch(
          Array.from({ length: Math.min(500, count - i) }, (_, k) => {
            const n = made++;
            return { sql: "INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'signin', NULL, ?, NULL, ?)", params: [`aud_${n.toString(16).padStart(24, "0")}`, at(i + k), member.workspaceId, JSON.stringify({ n })] };
          }),
        );
      }
    };
    const base = Date.UTC(2026, 0, 5, 9, 30);
    const n = AUDIT_PART_ROWS + 10;
    await add(n, (k) => base + k * 1000);
    const tab = openAdmin(async (req) => {
      const answer = await real.respond(req);
      return req.path === "/api/v1/session" && answer !== "network" ? { ...answer, json: { ...(answer.json as Record<string, unknown>), billing: false } } : answer;
    });
    await tab.settle();
    tab.$("site-audit-filter").value = "all";
    tab.$("site-audit-filter").dispatch("change");
    await tab.settle();
    const opened: string[] = [];
    tab.doc.body.addEventListener("click", (ev) => {
      const a = ev.target as unknown as { tagName: string; href: string };
      if (a.tagName === "a") opened.push(a.href);
    });
    const plans = () => tab.fetched.filter((f) => f.path.includes("csv_part=1")).map((f) => f.path);
    tab.$("site-audit-export").click();
    tab.$("site-audit-export").click();
    await tab.settle();
    // Asked once while the first answer was out; the page says what it asked for, never that a file arrived.
    expect(plans()).toEqual(["/api/v1/admin/audit?kind=all&csv_part=1"]);
    expect(opened).toHaveLength(1);
    expect(tab.$("site-audit-csv-range").textContent).toBe("Part asked for: 5000 entries, numbered 1 to 5000 in the record's own order.");
    expect([tab.$("site-audit-csv-again").hidden, tab.$("site-audit-csv-next").hidden]).toEqual([false, false]);
    // The same part again (a save cancelled): the same file.
    tab.$("site-audit-csv-again").click();
    expect(opened).toHaveLength(2);
    expect(opened[1]).toBe(opened[0]);
    // Written meanwhile, with an older time: after the part, by the record's own order.
    await add(7, (k) => base - 100_000 + k);
    // Show older entries meanwhile changes nothing of the part on offer.
    tab.$("site-audit-more").click();
    await tab.settle();
    tab.$("site-audit-csv-next").click();
    tab.$("site-audit-csv-next").click();
    await tab.settle();
    const firstPart = new URLSearchParams(opened[0]!.split("?")[1]).get("part");
    expect(plans()).toEqual(["/api/v1/admin/audit?kind=all&csv_part=1", `/api/v1/admin/audit?kind=all&csv_part=1&after=${firstPart}`]);
    expect(opened).toHaveLength(3);
    // The filter carried over; the page never says a part is the last: the next part stays on offer (round 5, L2).
    expect(opened[2]).toMatch(/^\/api\/v1\/admin\/audit\.csv\?kind=all&part=/);
    expect(tab.$("site-audit-csv-range").textContent).toMatch(/^Part asked for: [0-9]+ entries, numbered 5001 to \d+ in the record's own order\. Entries written later can be downloaded as a next part\.$/);
    expect(tab.$("site-audit-csv-next").hidden).toBe(false);
    // Asked again with nothing newer: no file, and the page says so, the next part still on offer.
    tab.$("site-audit-csv-next").click();
    await tab.settle();
    expect(opened).toHaveLength(3);
    expect(tab.$("site-audit-csv-range").textContent).toBe("No newer entries yet.");
    expect([tab.$("site-audit-csv-again").hidden, tab.$("site-audit-csv-next").hidden]).toEqual([false, false]);
    // The files: every row once.
    const got: number[] = [];
    for (const path of [opened[0]!, opened[2]!]) {
      const r = await send(deps, "GET", path, { origin: APP, headers: { cookie, "user-agent": FIREFOX } });
      expect(r.status).toBe(200);
      for (const line of r.text.split("\r\n")) {
        const m = /""n"":(\d+)/.exec(line);
        if (m !== null) got.push(Number(m[1]));
      }
    }
    expect(new Set(got).size).toBe(got.length);
    expect(got.sort((a, b) => a - b)).toEqual(Array.from({ length: n + 7 }, (_, k) => k));
  });

  it("an old name the record altered is marked beside its Before value: cleaned of hidden characters, or withheld as reading like a secret (rework round 2, D6)", async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    withBilling(deps);
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const member = await seedAccount(deps, { username: "realmember" });
    const real = browser(deps, await sessionOf(deps, admin.userId));
    const tab = openAdmin(async (req) => {
      const answer = await real.respond(req);
      return req.path === "/api/v1/session" && answer !== "network" ? { ...answer, json: { ...(answer.json as Record<string, unknown>), billing: false } } : answer;
    });
    await tab.settle();
    const rename = async (stored: string, name: string) => {
      await deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", [stored, member.workspaceId]);
      // As the admin's route does it.
      expect(await renameWorkspace(deps, member.workspaceId, name, { id: admin.userId, username: "realadmin" })).toMatchObject({ ok: true, changed: true });
    };
    await rename("Old\u200bName", "Harbor");
    await rename("Studio dps_0123abcd", "Wharf");
    await rename("Wharf", "Pier");
    tab.$("site-audit-filter").dispatch("change");
    await tab.settle();
    const rowsNow = tab.$("site-audit-rows").children.filter((c): c is FakeElement => c instanceof FakeElement);
    const byAfter = new Map(rowsNow.map((r) => {
      const cells = r.children.filter((c): c is FakeElement => c instanceof FakeElement);
      return [cells[4]!.textContent, cells[3]!.children.filter((c): c is FakeElement => c instanceof FakeElement).map((c) => c.textContent)] as const;
    }));
    expect(byAfter.get("Harbor")).toEqual(["OldName", "(cleaned)"]);
    expect(byAfter.get("Wharf")).toEqual(["", "(withheld)"]);
    expect(byAfter.get("Pier")).toEqual(["Wharf"]);
  });

  it("the page's own name check refuses exactly the server's hidden characters (rework round 3, F7)", async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    await seedAccount(deps, { username: "realmember" });
    const real = browser(deps, await sessionOf(deps, admin.userId));
    const tab = openAdmin(real.respond);
    await tab.settle();
    choose(rows(tab).find((r) => rowOf(r).name === "realmember")!, "Edit workspace");
    await tab.settle();
    const ch = (cp: number) => String.fromCodePoint(cp);
    const samples: string[] = [];
    for (const [lo, hi] of HIDDEN_CODE_POINTS) {
      for (const cp of [lo, hi, Math.floor((lo + hi) / 2)]) {
        // A surrogate code point is a lone half: written as one code unit.
        samples.push(cp >= 0xd800 && cp <= 0xdfff ? String.fromCharCode(cp) : ch(cp));
      }
    }
    for (const fine of ["\u00e9", "\u2764\ufe0f", "\u2122\ufe0f", "\u845b\udb40\udd00", "\ud83d\udea2", "\u00ac", "\u0350", "\u2065", "\ue000", "\ud83c\udff4\udb40\udc67\udb40\udc62\udb40\udc65\udb40\udc6e\udb40\udc67\udb40\udc7f", "\udb40\udc00"]) samples.push(fine);
    for (const c of samples) {
      tab.$("edit-name").click();
      tab.$("ws-name").value = `Har${c}bor`;
      tab.$("ed-go").click();
      const pageRefuses = tab.$("ed-title").textContent !== "Rename the workspace?";
      expect(pageRefuses, `U+${c.codePointAt(0)!.toString(16)}`).toBe(hasHidden(`Har${c}bor`));
      tab.$("ed-cancel").click();
      if (!pageRefuses) tab.$("ed-cancel").click();
    }
  });

  it("a member's browser never receives admin data and never renders the table, even when it asks the admin routes itself", async () => {
    const { deps } = await makeDeps({ hosts: { tours: "tours.example.com", app: "app.example.com" } });
    const admin = await seedAccount(deps, { admin: true, username: "realadmin" });
    const member = await seedAccount(deps, { username: "realmember" });
    const cookie = await sessionOf(deps, member.userId);
    const real = browser(deps, cookie);
    const tab = openAdmin(real.respond);
    await tab.settle();
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`)).toEqual(["GET /api/v1/session"]);
    expect(tab.shows()).toEqual(["Mythicshot", "realmember", "Page not found", "Back to Tours"]);
    expect(tab.doc.root.all().some((e) => e.tagName === "table")).toBe(false);
    // Nothing the browser received names the admin or the other account.
    for (const text of real.seenAnswers) for (const n of [admin.email, admin.userId, admin.workspaceId, "realadmin"]) expect(text).not.toContain(n);
    // And the admin routes themselves answer the member's session only the one 404.
    for (const path of ["/api/v1/admin/accounts", "/api/v1/admin/summary"]) {
      const r = await send(deps, "GET", path, { origin: APP, headers: { cookie, "user-agent": FIREFOX } });
      expect([r.status, r.text], path).toEqual([404, '{"error":"not_found"}']);
    }
  });
});
