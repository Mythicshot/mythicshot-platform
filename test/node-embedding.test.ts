// EMBEDDING on the Node target (src/node/config.ts, src/embed.ts): the setting as the settings
// file or the container hands it over, and the Tours page with embedding off run in the stand-in
// document (test/node-tours-page.ts): no Embed… in More, no Embed box, and the rest of the page
// (Sharing, Chapters) working as with it on. Node only: the Workers runtime runs no code from a
// string. The pages and headers on both runtimes are in test/embedding.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import { TOURS_HTML_NO_EMBED, TOURS_JS_NO_EMBED } from "../src/dash/tours.ts";
import { NODE_SETTINGS, configFromEnv } from "../src/node/config.ts";
import { FakeElement } from "./pages-dom.ts";
import { type Answer, type Tab, APP, CSRF, ME_ONE, T1, T2, T3, answers, byText, checkTabs, menuItems, openDash, rows, session, tour, toursAnswer, usage, USED } from "./node-tours-page.ts";

afterEach(checkTabs);

const BASE = { DATA_DIR: "/data", PUBLIC_IMAGE_BASE: "" };

describe("EMBEDDING in the Node target's settings", () => {
  it("is one of the settings the target reads", () => {
    expect(NODE_SETTINGS).toContain("EMBEDDING");
  });

  it("only EMBEDDING=on puts embedding in the config", () => {
    expect(configFromEnv({ ...BASE, EMBEDDING: "on" }).embedding).toBe(true);
  });

  it("unset, empty, off and anything else leave it out and never stop the start", () => {
    for (const v of [undefined, "", "off", "On", "ON", " on", "yes", "true", "1"]) {
      const config = configFromEnv({ ...BASE, ...(v === undefined ? {} : { EMBEDDING: v }) });
      expect("embedding" in config, JSON.stringify(v)).toBe(false);
    }
  });
});

const TOURS = [
  tour(T1, { title: "Raid night", slug: "k3f9abcdef", url: "/t/k3f9abcdef", picture: { width: 1280, height: 800 } }),
  tour(T2, { title: "Loot master setup", slug: "p71cabcdef", url: "/t/p71cabcdef", access: "people", viewers: 4, picture: null }),
  tour(T3, { title: "Note send rehearsal", status: "draft", slug: "q2zzabcdef", url: null, published_at: null, picture: null }),
];
const CH = "ch_" + "a".repeat(24);

function page(extra: Record<string, Answer | Answer[]> = {}): Tab {
  return openDash(
    { html: TOURS_HTML_NO_EMBED, js: TOURS_JS_NO_EMBED, file: "tours.js" },
    answers({ "GET /api/v1/session": session(), "GET /api/v1/me": ME_ONE, "GET /api/v1/tours": toursAnswer(TOURS), "GET /api/v1/usage": usage(USED), ...extra }),
  );
}

const entry = (row: FakeElement, text: string) => {
  const found = menuItems(row).find((m) => m.textContent === text);
  if (!found) throw new Error(`no "${text}" in More`);
  return found;
};

describe("the Tours page with embedding off", () => {
  it("has no Embed… in any row's More, and no Embed box in the document", async () => {
    const tab = page();
    await tab.settle();
    expect(rows(tab).map((r) => menuItems(r).map((m) => m.textContent))).toEqual([
      ["Sharing…", "Chapters…", "Unpublish", "Delete"],
      ["Sharing…", "Chapters…", "Unpublish", "Delete"],
      ["Chapters…", "Delete"],
    ]);
    expect(() => tab.$("embed-dialog")).toThrow();
    expect(tab.shows().join(" ")).not.toMatch(/embed/i);
    // Nor the box's size choice (5j): no radio button, field or line of it.
    for (const id of ["embed-sizes", "embed-size-fit", "embed-size-fixed", "embed-fixed", "embed-width", "embed-dims", "embed-width-message"]) expect(() => tab.$(id), id).toThrow();
    expect(tab.doc.root.all().filter((e) => e.tagName === "input" && e.getAttribute("name") === "embed-size")).toEqual([]);
  });

  it("opens Sharing… and Chapters… as with it on", async () => {
    const tab = page({
      [`GET /api/v1/tours/${T1}/access`]: { status: 200, json: { access: "public", viewers: [], limit: 200, can_restrict: true, switching: null } },
      [`GET /api/v1/tours/${T1}/chapters`]: { status: 200, json: { revision: 3, chapters: [{ id: CH, title: "Getting started", position: 0, steps: 5, pictures: 5, uploaded_at: null }] } },
    });
    await tab.settle();
    byText(rows(tab)[0], "More").click();
    entry(rows(tab)[0], "Sharing…").click();
    await tab.settle();
    expect(tab.$("share-dialog").hidden).toBe(false);
    tab.$("share-dialog").click();
    await tab.settle();
    expect(tab.$("share-dialog").hidden).toBe(true);
    byText(rows(tab)[0], "More").click();
    entry(rows(tab)[0], "Chapters…").click();
    await tab.settle();
    expect(tab.$("chapters-dialog").hidden).toBe(false);
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`)).toContain(`GET /api/v1/tours/${T1}/chapters`);
    expect(tab.$("chapters-list").all().some((e) => e.textContent === "Getting started")).toBe(true);
  });

  it("Copy link, Publish and Delete work as with it on", async () => {
    const published = { ...TOURS[2], status: "published", url: "/t/q2zzabcdef", published_at: TOURS[0].published_at };
    const tab = page({
      [`POST /api/v1/tours/${T3}/publish`]: { status: 200, json: { slug: "q2zzabcdef", url: "/t/q2zzabcdef", steps: 6 } },
      [`DELETE /api/v1/tours/${T2}`]: { status: 200, json: { deleted: true } },
      "GET /api/v1/tours": [toursAnswer(TOURS), toursAnswer([TOURS[0], TOURS[1], published]), toursAnswer([TOURS[0], published])],
    });
    await tab.settle();
    // Copy link: the link, written in the click.
    byText(rows(tab)[0], "Copy link").click();
    expect(tab.clipboard.writes).toEqual([`${APP}/t/k3f9abcdef`]);
    await tab.settle();
    // Publish the draft: the request, then the list read again, the row now with Copy link.
    byText(rows(tab)[2], "Publish").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "POST").map((f) => [f.path, f.headers["X-Csrf-Token"]])).toEqual([[`/api/v1/tours/${T3}/publish`, CSRF]]);
    expect(rows(tab)[2].all().some((e) => e.tagName === "button" && e.textContent === "Copy link")).toBe(true);
    // Delete the second tour: More › Delete, the question, then the list without it.
    byText(rows(tab)[1], "More").click();
    entry(rows(tab)[1], "Delete").click();
    expect(tab.$("delete-dialog").hidden).toBe(false);
    tab.$("delete-go").click();
    await tab.settle();
    expect(tab.fetched.filter((f) => f.method === "DELETE").map((f) => f.path)).toEqual([`/api/v1/tours/${T2}`]);
    expect(tab.$("delete-dialog").hidden).toBe(true);
    expect(rows(tab)).toHaveLength(2);
  });
});
