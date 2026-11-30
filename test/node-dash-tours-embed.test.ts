// The Embed box on the Tours page (Plan 11, its approved mockup): "Embed…" in a published tour's
// More after Sharing…, the box's words, the code (one iframe line with the tour's public address,
// its title escaped for an attribute and the shape worked out from its first picture), the
// preview frame that takes no input, Copy the code and Done, and the sentence for a tour that is
// not "Anyone with the link". The page's scripts run under Node against a stand-in document
// (test/node-tours-page.ts). Also the Tours page's one widened directive, frame-src, with the
// tours origin and nothing else. Node only: the Workers runtime runs no code from a string.
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { EMBED_FALLBACK, EMBED_JS, EMBED_REFERENCE_WIDTH, EMBED_WIDTH_MAX, EMBED_WIDTH_MIN, embedFixedHeight, embedFixedSnippet, embedShape, embedSnippet, embedWidthOf } from "../src/embed.ts";
import { TOURS_HTML, TOURS_JS, toursCsp } from "../src/dash/tours.ts";
import type { Hosts } from "../src/hosts.ts";
import { ACCOUNT_PAGE_HEADERS } from "../src/pages.ts";
import { EMBED_CHROME_PX } from "../src/player/layout.ts";
import { send } from "./bundle.ts";
import { FakeDocument, FakeElement } from "./pages-dom.ts";
import { APP, T1, T2, T3, type Tab, answers, checkTabs, ME_ONE, meTwo, menuItems, openTours, rows, session, tour, toursAnswer, usage, USED } from "./node-tours-page.ts";

afterEach(checkTabs);

const HOSTILE = `Raid "night" <b>loot</b> & 'more'`;
const PICTURE = { width: 1280, height: 800 };
const TOURS = [
  tour(T1, { title: HOSTILE, slug: "k3f9abcdef", url: "/t/k3f9abcdef", picture: PICTURE }),
  tour(T2, { title: "Loot master setup", slug: "p71cabcdef", url: "/t/p71cabcdef", access: "people", viewers: 4, picture: null }),
  tour(T3, { title: "Note send rehearsal", status: "draft", slug: "q2zzabcdef", url: null, published_at: null, picture: null }),
];

function page(opts: { me?: Parameters<typeof answers>[0][string]; tours?: unknown[]; clipboard?: "ok" | "refuse" | "throw" | "none" } = {}): Tab {
  return openTours(answers({ "GET /api/v1/session": session(), "GET /api/v1/me": opts.me ?? ME_ONE, "GET /api/v1/tours": toursAnswer(opts.tours ?? TOURS), "GET /api/v1/usage": usage(USED) }), { clipboard: opts.clipboard });
}

const entry = (row: FakeElement, text: string) => {
  const found = menuItems(row).find((m) => m.textContent === text);
  if (!found) throw new Error(`no "${text}" in More`);
  return found;
};
const more = (row: FakeElement) => row.all().find((e) => e.tagName === "button" && e.textContent === "More")!;

async function openEmbed(tab: Tab, i: number): Promise<void> {
  await tab.settle();
  more(rows(tab)[i]).click();
  entry(rows(tab)[i], "Embed…").click();
  await tab.settle();
}

describe("the Embed box", () => {
  it("is offered in a published tour's More right after Sharing…, and not for a draft", async () => {
    const tab = page();
    await tab.settle();
    expect(rows(tab).map((r) => menuItems(r).map((m) => m.textContent))).toEqual([
      ["Sharing…", "Embed…", "Chapters…", "Unpublish", "Delete"],
      ["Sharing…", "Embed…", "Chapters…", "Unpublish", "Delete"],
      ["Chapters…", "Delete"],
    ]);
  });

  it("for a public tour: the approved words, the code, the preview, then Copy the code and Copied.", async () => {
    const tab = page();
    await openEmbed(tab, 0);
    expect(tab.$("embed-dialog").hidden).toBe(false);
    expect(tab.$("embed-title").textContent).toBe("Embed this tour");
    const shows = tab.shows();
    for (const words of [
      "Embed this tour",
      "Paste this code where the tour should appear on your website.",
      "Code",
      "The tour takes the width of the column you put it in. Anyone who can see your page can view the tour.",
      "How it looks",
      "Done",
      "Copy the code",
    ])
      expect(shows, words).toContain(words);
    expect(tab.$("embed-no").shown).toBe(false);
    // The code: one line, the tour's address, its title escaped for an attribute, the shape of its first picture with the compact chrome.
    const link = `${APP}/t/k3f9abcdef`;
    const shape = embedShape(PICTURE);
    expect(shape).toEqual({ w: 55, h: 41 });
    const code = tab.$("embed-code");
    expect(code.value).toBe(`<iframe src="${link}" title="Raid &quot;night&quot; &lt;b&gt;loot&lt;/b&gt; &amp; &#39;more&#39;" width="100%" height="656" style="width:100%;height:auto;aspect-ratio:55/41;border:0" loading="lazy" allowfullscreen></iframe>`);
    expect(code.value).toBe(embedSnippet(link, HOSTILE, shape));
    expect(code.value).not.toContain("\n");
    // Through value only: the field holds no element and no text node of the snippet.
    expect(code.children).toEqual([]);
    expect(code.getAttribute("readonly")).toBe("");
    // The preview: a frame of the tour's own address that takes no input, its shape through the CSSOM.
    const pv = tab.$("embed-preview");
    expect(pv.getAttribute("inert")).toBe("");
    const frames = pv.all().filter((e) => e.tagName === "iframe");
    expect(frames).toHaveLength(1);
    expect([frames[0].getAttribute("src"), frames[0].getAttribute("title"), frames[0].getAttribute("tabindex"), frames[0].style.aspectRatio]).toEqual([link, "How it looks", "-1", "55 / 41"]);
    // Sandboxed: scripts run, in an opaque origin, so the tour cannot reach this signed-in page (no allow-same-origin).
    expect(frames[0].getAttribute("sandbox")).toBe("allow-scripts");
    // The focus starts on Copy the code.
    expect(tab.doc.activeElement).toBe(tab.$("embed-copy"));

    tab.$("embed-copy").click();
    await tab.settle();
    expect(tab.clipboard.writes).toEqual([code.value]);
    expect(tab.$("embed-message").shown).toBe(true);
    expect(tab.$("embed-message").textContent).toBe("Copied.");

    // Done closes it, the preview goes with it, and the focus is back on the tour's More.
    tab.$("embed-done").click();
    await tab.settle();
    expect(tab.$("embed-dialog").hidden).toBe(true);
    expect(tab.$("embed-preview").all().filter((e) => e.tagName === "iframe")).toEqual([]);
    expect(tab.$("embed-code").value).toBe("");
    expect(tab.doc.activeElement).toBe(more(rows(tab)[0]));
    // Nothing was asked of the server for the box.
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`).sort()).toEqual(["GET /api/v1/me", "GET /api/v1/session", "GET /api/v1/tours", "GET /api/v1/usage"]);
  });

  it("when the browser refuses the clipboard, the code is selected in its field and nothing says Copied.", async () => {
    for (const clipboard of ["refuse", "throw", "none"] as const) {
      const tab = page({ clipboard });
      await openEmbed(tab, 0);
      tab.$("embed-copy").click();
      await tab.settle();
      expect(tab.doc.activeElement, clipboard).toBe(tab.$("embed-code"));
      expect(tab.$("embed-message").shown, clipboard).toBe(false);
      tab.$("embed-done").click();
    }
  });

  it("for a tour that is not public: the sentence only, no code, no preview, no copy button", async () => {
    const tab = page();
    await openEmbed(tab, 1);
    expect(tab.$("embed-no").shown).toBe(true);
    expect(tab.$("embed-no").textContent).toBe('Only people you chose can view this tour, so it cannot be embedded. To embed it, open Sharing and choose "Anyone with the link".');
    expect(tab.$("embed-ok").shown).toBe(false);
    expect(tab.$("embed-copy").shown).toBe(false);
    expect(tab.$("embed-code").value).toBe("");
    expect(tab.$("embed-preview").all().filter((e) => e.tagName === "iframe")).toEqual([]);
    expect(tab.shows()).not.toContain("Copy the code");
    expect(tab.doc.activeElement).toBe(tab.$("embed-done"));
    tab.$("embed-done").click();
    expect(tab.$("embed-dialog").hidden).toBe(true);
  });

  it("in two-address mode the code and the preview name the tours address; without a picture size the shape is 16/10", async () => {
    const tab = page({ me: meTwo("tours.example.com"), tours: [tour(T1, { title: "A tour", picture: null })] });
    await openEmbed(tab, 0);
    expect(tab.$("embed-code").value).toBe('<iframe src="https://tours.example.com/t/k3f9abcdef" title="A tour" width="100%" height="550" style="width:100%;height:auto;aspect-ratio:16/10;border:0" loading="lazy" allowfullscreen></iframe>');
    expect(tab.$("embed-preview").all().find((e) => e.tagName === "iframe")!.getAttribute("src")).toBe("https://tours.example.com/t/k3f9abcdef");
    // A list from an older server, with no picture field at all, also gets 16/10.
    const old = page({ tours: [tour(T1, { title: "A tour" })] });
    await openEmbed(old, 0);
    expect(old.$("embed-code").value).toContain("aspect-ratio:16/10;");
  });
});

describe("the Embed box as a box", () => {
  const key = (el: FakeElement, k: string, shiftKey = false) => el.dispatch("keydown", { key: k, shiftKey });

  it("Escape closes it and gives the focus back to More; so does a click on the dimmed area, but not one inside the box", async () => {
    const tab = page();
    await openEmbed(tab, 0);
    key(tab.$("embed-copy"), "Escape");
    expect(tab.$("embed-dialog").hidden).toBe(true);
    expect(tab.$("embed-preview").all().filter((e) => e.tagName === "iframe")).toEqual([]);
    expect(tab.doc.activeElement).toBe(more(rows(tab)[0]));

    await openEmbed(tab, 0);
    tab.$("embed-box").click();
    expect(tab.$("embed-dialog").hidden).toBe(false);
    tab.$("embed-dialog").click();
    expect(tab.$("embed-dialog").hidden).toBe(true);
    expect(tab.doc.activeElement).toBe(more(rows(tab)[0]));
  });

  it("Tab goes round the size choice, the code, Done and Copy the code; for a tour that is not public round Done alone", async () => {
    const tab = page();
    await openEmbed(tab, 0);
    const order: string[] = [];
    for (let i = 0; i < 5; i++) {
      key(tab.doc.activeElement as FakeElement, "Tab");
      order.push((tab.doc.activeElement as FakeElement).id);
    }
    // As a browser does with a radio group: the checked option alone takes a stop.
    expect(order).toEqual(["embed-size-fit", "embed-code", "embed-done", "embed-copy", "embed-size-fit"]);
    key(tab.doc.activeElement as FakeElement, "Tab", true);
    expect((tab.doc.activeElement as FakeElement).id).toBe("embed-copy");
    // With "Fixed size" the width field comes after the choice.
    tab.$("embed-size-fixed").click();
    tab.$("embed-size-fixed").focus();
    const fixed: string[] = [];
    for (let i = 0; i < 6; i++) {
      key(tab.doc.activeElement as FakeElement, "Tab");
      fixed.push((tab.doc.activeElement as FakeElement).id);
    }
    expect(fixed).toEqual(["embed-width", "embed-code", "embed-done", "embed-copy", "embed-size-fixed", "embed-width"]);
    key(tab.$("embed-copy"), "Escape");

    await openEmbed(tab, 1);
    expect(tab.doc.activeElement).toBe(tab.$("embed-done"));
    for (const shift of [false, true, false]) {
      key(tab.doc.activeElement as FakeElement, "Tab", shift);
      expect(tab.doc.activeElement).toBe(tab.$("embed-done"));
    }
  });

  it('"Copied." is gone when the box opens again', async () => {
    const tab = page();
    await openEmbed(tab, 0);
    tab.$("embed-copy").click();
    await tab.settle();
    expect(tab.$("embed-message").shown).toBe(true);
    tab.$("embed-done").click();
    await openEmbed(tab, 0);
    expect(tab.$("embed-message").shown).toBe(false);
    expect(tab.$("embed-message").textContent).toBe("");
  });
});

describe("the Embed box's size choice", () => {
  const LINK = `${APP}/t/k3f9abcdef`;
  const ESCAPED = "Raid &quot;night&quot; &lt;b&gt;loot&lt;/b&gt; &amp; &#39;more&#39;";
  const FIT = `<iframe src="${LINK}" title="${ESCAPED}" width="100%" height="656" style="width:100%;height:auto;aspect-ratio:55/41;border:0" loading="lazy" allowfullscreen></iframe>`;
  const AT_880 = `<iframe src="${LINK}" title="${ESCAPED}" width="880" height="656" style="width:880px;max-width:100%;height:auto;aspect-ratio:55/41;border:0" loading="lazy" allowfullscreen></iframe>`;
  const AT_600 = `<iframe src="${LINK}" title="${ESCAPED}" width="600" height="447" style="width:600px;max-width:100%;height:auto;aspect-ratio:55/41;border:0" loading="lazy" allowfullscreen></iframe>`;
  // Proposed for the owner's approval: the line under a width the box cannot use.
  const BAD = "Enter a width from 240 to 2400.";
  const frameOf = (tab: Tab) => tab.$("embed-preview").all().find((e) => e.tagName === "iframe")!;
  const type = (tab: Tab, text: string) => {
    tab.$("embed-width").value = text;
    tab.$("embed-width").dispatch("input");
  };
  const ASKED = ["GET /api/v1/me", "GET /api/v1/session", "GET /api/v1/tours", "GET /api/v1/usage"];

  it("is a fieldset with its legend and two radio buttons in the dashboard's two-way pattern, labels tied to the inputs, the error line polite", () => {
    const doc = new FakeDocument(TOURS_HTML);
    const box = doc.getElementById("embed-ok")!;
    const set = box.all().find((e) => e.tagName === "fieldset")!;
    expect(set.className).toBe("opts");
    const legend = set.all().find((e) => e.tagName === "legend")!;
    expect([legend.className, legend.textContent]).toEqual(["field-label", "Size"]);
    const grid = set.all().find((e) => e.className === "corners")!;
    expect(grid.id).toBe("embed-sizes");
    const radios = grid.all().filter((e) => e.tagName === "input");
    expect(radios.map((r) => [r.id, r.getAttribute("type"), r.getAttribute("name"), r.getAttribute("value"), r.hasAttribute("checked"), r.parent!.tagName, r.parent!.textContent])).toEqual([
      ["embed-size-fit", "radio", "embed-size", "fit", true, "label", "Fit the page's width"],
      ["embed-size-fixed", "radio", "embed-size", "fixed", false, "label", "Fixed size"],
    ]);
    // Above the code, and the width's part between the choice and the code.
    const order = box.all().map((e) => e.id).filter((id) => ["embed-sizes", "embed-fixed", "embed-code"].includes(id));
    expect(order).toEqual(["embed-sizes", "embed-fixed", "embed-code"]);
    const fixed = doc.getElementById("embed-fixed")!;
    expect(fixed.hidden).toBe(true);
    const label = fixed.all().find((e) => e.tagName === "label")!;
    expect([label.getAttribute("for"), label.textContent]).toEqual(["embed-width", "Width in pixels"]);
    const width = doc.getElementById("embed-width")!;
    expect([width.tagName, width.getAttribute("type"), width.getAttribute("inputmode"), width.getAttribute("value"), width.getAttribute("aria-describedby")]).toEqual(["input", "text", "numeric", "880", "embed-dims embed-width-message"]);
    const line = doc.getElementById("embed-width-message")!;
    expect([line.tagName, line.className, line.getAttribute("role"), line.getAttribute("aria-live"), line.hidden, line.textContent]).toEqual(["p", "message", "status", "polite", true, ""]);
    expect(doc.getElementById("embed-dims")!.textContent).toBe("");
  });

  it('opens on "Fit the page\'s width" with today\'s code, byte for byte', async () => {
    const tab = page();
    await openEmbed(tab, 0);
    expect(tab.$("embed-size-fit").checked).toBe(true);
    expect(tab.$("embed-size-fixed").checked).toBe(false);
    expect(tab.$("embed-fixed").shown).toBe(false);
    expect(tab.$("embed-code").value).toBe(FIT);
    expect(tab.$("embed-hint-fit").shown).toBe(true);
    expect(tab.$("embed-hint-fit").textContent).toBe("The tour takes the width of the column you put it in. ");
    expect(frameOf(tab).style.width ?? "").toBe("");
    const shows = tab.shows();
    for (const words of ["Fit the page's width", "Fixed size"]) expect(shows).toContain(words);
    expect(shows).not.toContain("Width in pixels");
  });

  it('"Fixed size" shows the width at 880 and the height it gives, and the code and the preview follow the width as it is typed', async () => {
    const tab = page();
    await openEmbed(tab, 0);
    tab.$("embed-size-fixed").click();
    expect(tab.$("embed-fixed").shown).toBe(true);
    expect(tab.shows()).toContain("Width in pixels");
    // The hint no longer says the tour takes the column's width; its second sentence stays.
    expect(tab.$("embed-hint-fit").shown).toBe(false);
    expect(tab.$("embed-hint").shown).toBe(true);
    expect(tab.$("embed-hint").textContent).toContain("Anyone who can see your page can view the tour.");
    expect(tab.$("embed-width").value).toBe("880");
    expect(tab.$("embed-dims").textContent).toBe("880 × 656");
    expect(tab.$("embed-code").value).toBe(AT_880);
    expect(frameOf(tab).style.width).toBe("880px");
    expect(frameOf(tab).style.aspectRatio).toBe("55 / 41");

    type(tab, "600");
    expect(tab.$("embed-code").value).toBe(AT_600);
    expect(tab.$("embed-dims").textContent).toBe("600 × 447");
    expect(frameOf(tab).style.width).toBe("600px");
    expect(tab.$("embed-width-message").shown).toBe(false);
    // The same frame, not a new one: the preview is not loaded again.
    expect(tab.$("embed-preview").all().filter((e) => e.tagName === "iframe")).toHaveLength(1);

    // Copy the code copies what the field shows.
    tab.$("embed-copy").click();
    await tab.settle();
    expect(tab.clipboard.writes).toEqual([AT_600]);

    // Back to "Fit the page's width": today's code again, the width's part hidden, the preview the column's width.
    tab.$("embed-size-fit").click();
    expect(tab.$("embed-code").value).toBe(FIT);
    expect(tab.$("embed-fixed").shown).toBe(false);
    expect(tab.$("embed-hint-fit").shown).toBe(true);
    expect(frameOf(tab).style.width).toBe("");
    // And to "Fixed size" again: the width typed is kept while the box is open.
    tab.$("embed-size-fixed").click();
    expect(tab.$("embed-code").value).toBe(AT_600);
    // Nothing was asked of the server.
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`).sort()).toEqual(ASKED);
  });

  it("a width that is empty, not a whole number or outside 240 to 2400 says so under the field and leaves the last good code", async () => {
    const tab = page();
    await openEmbed(tab, 0);
    tab.$("embed-size-fixed").click();
    type(tab, "600");
    for (const bad of ["", "   ", "abc", "239", "2401", "600.5", "6e2", "-600", "0", "60 0", "99999"]) {
      type(tab, bad);
      expect(tab.$("embed-width-message").shown, JSON.stringify(bad)).toBe(true);
      expect(tab.$("embed-width-message").textContent, JSON.stringify(bad)).toBe(BAD);
      expect(tab.$("embed-width").getAttribute("aria-invalid"), JSON.stringify(bad)).toBe("true");
      expect(tab.$("embed-code").value, JSON.stringify(bad)).toBe(AT_600);
      expect(tab.$("embed-dims").textContent, JSON.stringify(bad)).toBe("600 × 447");
      expect(frameOf(tab).style.width, JSON.stringify(bad)).toBe("600px");
    }
    // Copy the code still copies what the field shows.
    tab.$("embed-copy").click();
    await tab.settle();
    expect(tab.clipboard.writes).toEqual([AT_600]);
    // The limits themselves are good, and the line goes.
    type(tab, "240");
    expect(tab.$("embed-width-message").shown).toBe(false);
    expect(tab.$("embed-width-message").textContent).toBe("");
    expect(tab.$("embed-width").hasAttribute("aria-invalid")).toBe(false);
    expect(tab.$("embed-dims").textContent).toBe(`240 × ${Math.round((240 * 41) / 55)}`);
    type(tab, "2400");
    expect(tab.$("embed-code").value).toBe(embedFixedSnippet(LINK, HOSTILE, { w: 55, h: 41 }, 2400));
    // A bad width, then "Fit the page's width": the line goes with the field; back to "Fixed size", it is there again.
    type(tab, "12");
    tab.$("embed-size-fit").click();
    expect(tab.$("embed-width-message").shown).toBe(false);
    expect(tab.$("embed-code").value).toBe(FIT);
    tab.$("embed-size-fixed").click();
    expect(tab.$("embed-width-message").shown).toBe(true);
    expect(tab.$("embed-code").value).toBe(embedFixedSnippet(LINK, HOSTILE, { w: 55, h: 41 }, 2400));
  });

  it('is not kept: each time the box opens it is on "Fit the page\'s width", at 880, with no line', async () => {
    const tab = page();
    await openEmbed(tab, 0);
    tab.$("embed-size-fixed").click();
    type(tab, "abc");
    tab.$("embed-done").click();
    await openEmbed(tab, 0);
    expect(tab.$("embed-size-fit").checked).toBe(true);
    expect(tab.$("embed-fixed").shown).toBe(false);
    expect(tab.$("embed-hint-fit").shown).toBe(true);
    expect(tab.$("embed-width").value).toBe("880");
    expect(tab.$("embed-width-message").textContent).toBe("");
    expect(tab.$("embed-width").hasAttribute("aria-invalid")).toBe(false);
    expect(tab.$("embed-code").value).toBe(FIT);
    tab.$("embed-size-fixed").click();
    expect(tab.$("embed-code").value).toBe(AT_880);
    tab.$("embed-done").click();
    // The script keeps nothing in the browser (the stand-in page throws on any storage) and asks nothing of the server.
    expect(TOURS_JS).not.toMatch(/localStorage|sessionStorage|indexedDB|cookie/i);
    expect(tab.fetched.map((f) => `${f.method} ${f.path}`).sort()).toEqual(ASKED);
  });

  it("in two-address mode and without a picture size the fixed code names the tours address and the 16/10 shape", async () => {
    const tab = page({ me: meTwo("tours.example.com"), tours: [tour(T1, { title: "A tour", picture: null })] });
    await openEmbed(tab, 0);
    tab.$("embed-size-fixed").click();
    type(tab, "640");
    expect(tab.$("embed-code").value).toBe('<iframe src="https://tours.example.com/t/k3f9abcdef" title="A tour" width="640" height="400" style="width:640px;max-width:100%;height:auto;aspect-ratio:16/10;border:0" loading="lazy" allowfullscreen></iframe>');
    expect(tab.$("embed-dims").textContent).toBe("640 × 400");
  });
});

describe("the snippet's shape and text", () => {
  it("is worked out at the reference width from the picture plus the compact chrome", () => {
    expect(EMBED_REFERENCE_WIDTH).toBe(880);
    expect(EMBED_CHROME_PX).toBe(116);
    // 1280 x 800: 864 px wide pictures are 540 tall, 656 with the chrome; 880/656 is 55/41.
    expect(embedShape({ width: 1280, height: 800 })).toEqual({ w: 55, h: 41 });
    // 1920 x 1080: 486 + 116 = 602; 880/602 is 440/301.
    expect(embedShape({ width: 1920, height: 1080 })).toEqual({ w: 440, h: 301 });
    for (const bad of [null, { width: 0, height: 800 }, { width: 1280, height: -1 }, { width: 1.5, height: 2 }, { width: "1280", height: 800 }, { width: 1e9, height: 800 }])
      expect(embedShape(bad as never), JSON.stringify(bad)).toEqual(EMBED_FALLBACK);
  });

  it("the fixed size: a whole number from 240 to 2400, the height from the shape, the frame that size where there is room", () => {
    expect([EMBED_WIDTH_MIN, EMBED_WIDTH_MAX]).toEqual([240, 2400]);
    expect([embedWidthOf("880"), embedWidthOf(" 600 "), embedWidthOf("240"), embedWidthOf("2400")]).toEqual([880, 600, 240, 2400]);
    for (const bad of ["", "abc", "239", "2401", "600.5", "6e2", "-600", "0x300", "60 0", "１２００"]) expect(embedWidthOf(bad), bad).toBeNull();
    expect([embedFixedHeight({ w: 55, h: 41 }, 880), embedFixedHeight({ w: 55, h: 41 }, 600), embedFixedHeight({ w: 16, h: 10 }, 880)]).toEqual([656, 447, 550]);
    expect(embedFixedSnippet("https://t.example/t/abc", "A", { w: 55, h: 41 }, 600)).toBe('<iframe src="https://t.example/t/abc" title="A" width="600" height="447" style="width:600px;max-width:100%;height:auto;aspect-ratio:55/41;border:0" loading="lazy" allowfullscreen></iframe>');
  });

  it("the Tours page's copy of the functions answers exactly as src/embed.ts", () => {
    const ctx = vm.createContext({});
    vm.runInContext(`${EMBED_JS}\nthis.embedShape = embedShape; this.embedSnippet = embedSnippet;`, ctx);
    const js = ctx as unknown as { embedShape: typeof embedShape; embedSnippet: typeof embedSnippet };
    for (const p of [null, { width: 1280, height: 800 }, { width: 800, height: 1280 }, { width: 64, height: 64 }, { width: 3, height: 7 }, { width: 0, height: 1 }, { width: 2.5, height: 1 }])
      expect(js.embedShape(p), JSON.stringify(p)).toEqual(embedShape(p));
    for (const title of [HOSTILE, "", "a&amp;b", "‮ evil", '"><script>alert(1)</script>'])
      expect(js.embedSnippet("https://t.example/t/abc", title, { w: 16, h: 10 })).toBe(embedSnippet("https://t.example/t/abc", title, { w: 16, h: 10 }));
    // The fixed size's two functions too, at every width that matters, and for hostile titles.
    vm.runInContext("this.embedWidthOf = embedWidthOf; this.embedFixedSnippet = embedFixedSnippet;", ctx);
    const fjs = ctx as unknown as { embedWidthOf: typeof embedWidthOf; embedFixedSnippet: typeof embedFixedSnippet };
    for (const raw of ["880", " 600 ", "240", "2400", "239", "2401", "", " ", "abc", "6e2", "600.5", "-600", "0", "0880", "60 0", "99999", "１２００", null, undefined, 880, {}])
      expect(fjs.embedWidthOf(raw as never), JSON.stringify(raw)).toBe(embedWidthOf(raw as never));
    for (const title of [HOSTILE, "", "a&amp;b", "‮ evil", '"><script>alert(1)</script>'])
      for (const shape of [{ w: 16, h: 10 }, { w: 55, h: 41 }, { w: 440, h: 301 }, { w: 9, h: 16 }])
        for (const width of [240, 600, 880, 1234, 2400])
          expect(fjs.embedFixedSnippet("https://t.example/t/abc", title, shape, width), `${title} ${JSON.stringify(shape)} ${width}`).toBe(embedFixedSnippet("https://t.example/t/abc", title, shape, width));
    // Both refuse a width the box would never pass.
    for (const width of [239, 2401, 600.5, Number.NaN]) {
      expect(() => embedFixedSnippet("https://t.example/t/abc", "A", { w: 16, h: 10 }, width), String(width)).toThrow(RangeError);
      expect(() => fjs.embedFixedSnippet("https://t.example/t/abc", "A", { w: 16, h: 10 }, width), String(width)).toThrow();
    }
    const f = embedFixedSnippet("https://t.example/t/abc", '"><script>alert(1)</script>', { w: 16, h: 10 }, 600);
    expect(f.match(/</g)).toHaveLength(2);
    expect(f.match(/"/g)).toHaveLength(12);
    // The title can never end the attribute or open a tag.
    const s = embedSnippet("https://t.example/t/abc", '"><script>alert(1)</script>', { w: 16, h: 10 });
    expect(s.match(/</g)).toHaveLength(2);
    expect(s.match(/"/g)).toHaveLength(12);
  });
});

describe("the Tours page's policy", () => {
  const POLICY = ACCOUNT_PAGE_HEADERS["content-security-policy"];
  const TWO: Hosts = { tours: "tours.example.com", app: "app.example.com" };

  it("adds frame-src with exactly the tours origin, and nothing else", () => {
    expect(toursCsp(POLICY, null)).toBe(POLICY.replace("; base-uri ", "; frame-src 'self'; base-uri "));
    expect(toursCsp(POLICY, TWO)).toBe("default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; frame-src https://tours.example.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    expect(toursCsp(POLICY, { tours: "localhost:8787", app: "app.localhost:8787" })).toContain("; frame-src http://localhost:8787; ");
  });

  it("is served on /tours alone; every other page keeps its own, and the Tours page still refuses to be framed", async () => {
    const one = await makeDeps();
    const two = await makeDeps({ hosts: TWO });
    const tours1 = await send(one.deps, "GET", "/tours", { origin: APP });
    const tours2 = await send(two.deps, "GET", "/tours", { origin: APP });
    expect(tours1.headers.get("content-security-policy")).toBe(toursCsp(POLICY, null));
    expect(tours2.headers.get("content-security-policy")).toBe(toursCsp(POLICY, TWO));
    for (const r of [tours1, tours2]) {
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect(r.headers.get("cache-control")).toBe("no-store");
    }
    for (const path of ["/images", "/gifs", "/storage", "/account", "/dash/tours.js"]) expect((await send(two.deps, "GET", path, { origin: APP })).headers.get("content-security-policy"), path).toBe(POLICY);
  });
});
