// A tour of one chapter shows and offers nothing about chapters (card P1, the owner on 2026-12-03:
// "don't list the chapters, just remove that option"): no chapter name under the title, no
// "Watch a chapter again" on the end card, no chapter menu, counter or dots, nothing a keyboard
// can reach and nothing a screen reader is told. Replay stays, and a link to
// #chapter-1-step-N still opens that step. A tour of two chapters is as before. The player's own
// bundled script runs against a stand-in document (test/player-vm.ts), on a page of its own and
// in a frame, and in the offline copy of the zip export, which loads the same player. Node only.
import { describe, expect, it } from "vitest";
import { pageHtml, type PageTour } from "../src/page.ts";
import { offlinePageHtml } from "../src/export.ts";
import { runPlayer, says, type Made, type Run } from "./player-vm.ts";

const step = (i: number) => ({ id: `st_${String(i).padStart(24, "0")}`, image: `p/${"a".repeat(32)}.png`, width: 1280, height: 800, click: { x: 50, y: 50, size: 30 }, caption: null, spotlight: null, notes: [], card: null, advance: "hotspot" as const, zoom: null });
const BASE: Omit<PageTour, "chapters"> = {
  title: "Invite a raid group",
  spotlight_dim: null,
  theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true },
  zoom: { enabled: false, percent: 118 },
  cover: null,
  cta: null,
  end: { text: "Thanks for watching.", primary: null, secondary: null, replay: true },
  autoplay: { enabled: false, seconds: 5 },
};
const ONE: PageTour = { ...BASE, chapters: [{ title: "Getting started", description: "The basics.", steps: [step(1), step(2), step(3)] }] };
const TWO: PageTour = { ...BASE, chapters: [{ title: "Getting started", description: null, steps: [step(1), step(2)] }, { title: "Second part", description: null, steps: [step(3)] }] };

const CHAPTERISH = /chapter/i;
const byClass = (r: Run, cls: string) => r.made.filter((m) => m.props.className === cls);
/** Everything the page shows says, the screen-reader status included. */
const shownWords = (r: Run) => r.shown().flatMap(says);
/** The controls a keyboard can reach: buttons and links shown, not disabled, not taken out of the tab order. */
const reachable = (r: Run) => r.shown().filter((m) => (m.tag === "button" || m.tag === "a") && m.props.disabled !== true && m.props.tabIndex !== -1);
/** The step card's Next button, as the card shows it now. */
const nextButton = (r: Run): Made => {
  const card = byClass(r, "dp-card")[0] ?? r.made.find((m) => String(m.props.className ?? "").startsWith("dp-card"));
  const found = r.shown().find((m) => m.props.className === "dp-c-next");
  if (!found) throw new Error(`no Next button shown (card: ${JSON.stringify(card?.props.className)})`);
  return found;
};
/** Presses Next until the end card shows. */
function toTheEnd(r: Run): void {
  for (let i = 0; i < 20 && !endShown(r); i++) {
    const panel = r.shown().find((m) => m.tag === "button" && m.props.className === "dp-btn");
    if (panel) r.click(panel);
    else r.click(nextButton(r));
  }
  expect(endShown(r)).toBe(true);
}
const endCard = (r: Run) => byClass(r, "dp-endcard")[0];
/** The end card's buttons and links, by their text, in order. */
const endActions = (r: Run) => endCard(r).children.map((k) => r.of(k)).find((m) => m?.props.className === "dp-actions")!.children.map((k) => String(r.of(k)!.props.textContent));
const endShown = (r: Run) => endCard(r).props.hidden === false;
const menuShown = (r: Run) => byClass(r, "dp-menu")[0].props.hidden === false;

describe("a tour of one chapter: nothing about chapters", () => {
  it("on a step, the header shows the tour's title alone: no chapter name under it, no Chapters button, no counter or dots, and nothing it says or announces names a chapter", () => {
    for (const framed of [false, true]) {
      const r = runPlayer(pageHtml(ONE, "", {}, { line: true, stamp: false }), { framed, hash: "#chapter-1-step-2" });
      const head = r.made.find((m) => m.tag === "header")!;
      const text = r.made.find((m) => m.props.className === "dp-head-text")!;
      // The title's block holds the title alone; no element for a second line exists at all.
      expect(text.children.map((k) => r.of(k)?.props.className), String(framed)).toEqual(["dp-tour"]);
      expect(byClass(r, "dp-chapter"), String(framed)).toEqual([]);
      // No Chapters button in the header, shown or hidden.
      expect(head.children.map((k) => r.of(k)?.props.className).filter((c) => c === "dp-chapters"), String(framed)).toEqual([]);
      expect(r.made.filter((m) => m.attrs["aria-label"] === "Chapters menu"), String(framed)).toEqual([]);
      const words = shownWords(r);
      expect(words.filter((w) => CHAPTERISH.test(w)), String(framed)).toEqual([]);
      // Still the step itself: its counter and the screen reader's words, without a chapter.
      expect(words).toContain("2 of 3");
      expect(words).toContain("Step 2 of 3");
      expect(reachable(r).flatMap(says).filter((w) => CHAPTERISH.test(w))).toEqual([]);
    }
  });

  it("the end card offers Replay and the tour's own links, and never Watch a chapter again; nothing on it is about chapters", () => {
    const withLinks: PageTour = { ...ONE, end: { text: "Thanks.", primary: { label: "Sign up", url: "https://example.com/a" }, secondary: { label: "Docs", url: "https://example.com/b" }, replay: true } };
    for (const framed of [false, true]) {
      const r = runPlayer(pageHtml(withLinks, "", {}, { line: true, stamp: false }), { framed, hash: "#chapter-1-step-1" });
      toTheEnd(r);
      const actions = endCard(r).children.map((k) => r.of(k)).find((m) => m?.props.className === "dp-actions")!;
      expect(actions.children.map((k) => r.of(k)!.props.textContent)).toEqual(["Sign up", "Docs", "Replay"]);
      expect(r.made.filter((m) => m.props.textContent === "Watch a chapter again")).toEqual([]);
      expect(shownWords(r).filter((w) => CHAPTERISH.test(w))).toEqual([]);
      expect(reachable(r).flatMap(says).filter((w) => CHAPTERISH.test(w))).toEqual([]);
    }
  });

  it("Replay starts the tour again at its first step, and the address shows #chapter-1-step-1 as before", () => {
    const r = runPlayer(pageHtml(ONE, ""), { hash: "#chapter-1-step-3" });
    toTheEnd(r);
    const replay = r.shown().find((m) => m.tag === "button" && m.props.textContent === "Replay")!;
    expect(replay.attrs["aria-label"]).toBe("Replay the tour");
    r.click(replay);
    expect(endShown(r)).toBe(false);
    expect(r.replaced.at(-1)).toBe("#chapter-1-step-1");
    expect(shownWords(r)).toContain("1 of 3");
  });

  it("an end card that would have no button at all still offers Replay (the only way back once Watch a chapter again is gone); one with links and Replay off stays as the author set it", () => {
    const sign = { label: "Sign up", url: "https://example.com/a" };
    const docs = { label: "Docs", url: "https://example.com/b" };
    const cases: [string, PageTour["end"], string[]][] = [
      ["no end card set up", null, ["Replay"]],
      ["Replay off, no links", { text: "Bye.", primary: null, secondary: null, replay: false }, ["Replay"]],
      ["Replay on, no links", { text: "", primary: null, secondary: null, replay: true }, ["Replay"]],
      ["Replay off, a primary link", { text: "", primary: sign, secondary: null, replay: false }, ["Sign up"]],
      ["Replay off, a secondary link", { text: "", primary: null, secondary: docs, replay: false }, ["Docs"]],
      ["Replay off, both links", { text: "", primary: sign, secondary: docs, replay: false }, ["Sign up", "Docs"]],
      ["Replay on, both links", { text: "", primary: sign, secondary: docs, replay: true }, ["Sign up", "Docs", "Replay"]],
    ];
    for (const [what, end, want] of cases) {
      const tour: PageTour = { ...ONE, end };
      for (const [where, html, framed] of [["own page", pageHtml(tour, "", {}, { line: true, stamp: false }), false], ["embedded", pageHtml(tour, "", {}, { line: true, stamp: false }), true]] as const) {
        const r = runPlayer(html, { framed, hash: "#chapter-1-step-3" });
        toTheEnd(r);
        expect(endActions(r), `${what}, ${where}`).toEqual(want);
        expect(reachable(r).flatMap(says).filter((w) => CHAPTERISH.test(w)), `${what}, ${where}`).toEqual([]);
      }
    }
  });

  it("the fallback Replay is the usual one: same label and name, and it starts the tour again", () => {
    const r = runPlayer(pageHtml({ ...ONE, end: null }, ""), { hash: "#chapter-1-step-3" });
    toTheEnd(r);
    const replay = r.shown().find((m) => m.tag === "button" && m.props.textContent === "Replay")!;
    expect([replay.props.className, replay.attrs["aria-label"]]).toEqual(["dp-ghost", "Replay the tour"]);
    r.click(replay);
    expect(endShown(r)).toBe(false);
    expect(r.replaced.at(-1)).toBe("#chapter-1-step-1");
  });

  it("the offline copy of the zip export offers the fallback Replay too", async () => {
    for (const end of [null, { text: "", primary: null, secondary: null, replay: false }] as PageTour["end"][]) {
      const r = runPlayer(await offlinePageHtml({ ...ONE, end }), { hash: "#chapter-1-step-3" });
      toTheEnd(r);
      expect(endActions(r)).toEqual(["Replay"]);
    }
  });

  it("no way leads to the chapter menu: Escape on a step and on the end card does nothing, and the menu never shows", () => {
    const r = runPlayer(pageHtml(ONE, ""), { hash: "#chapter-1-step-1" });
    r.key("Escape");
    expect(menuShown(r)).toBe(false);
    toTheEnd(r);
    r.key("Escape");
    expect(menuShown(r)).toBe(false);
    expect(endShown(r)).toBe(true);
  });

  it("old links keep working: #chapter-1-step-N opens step N, #chapter-1 the first step, and the address keeps the same form", () => {
    for (const [hash, counter, address] of [["#chapter-1-step-1", "1 of 3", "#chapter-1-step-1"], ["#chapter-1-step-3", "3 of 3", "#chapter-1-step-3"], ["#chapter-1", "1 of 3", "#chapter-1-step-1"]] as const) {
      const r = runPlayer(pageHtml(ONE, ""), { hash });
      expect(shownWords(r), hash).toContain(counter);
      expect(r.replaced.at(-1) ?? hash, hash).toBe(address);
      // Next moves on and the address follows, in the same form.
      if (counter !== "3 of 3") {
        r.click(nextButton(r));
        expect(String(r.replaced.at(-1)), hash).toMatch(/^#chapter-1-step-[23]$/);
      }
    }
  });

  it("a cover leads straight to the first step, with no chapter on the way", () => {
    const r = runPlayer(pageHtml({ ...ONE, cover: { title: "Welcome", body: "", button: "Start", logo: null } }, ""));
    const start = r.shown().find((m) => m.tag === "button" && m.props.textContent === "Start")!;
    r.click(start);
    expect(menuShown(r)).toBe(false);
    expect(shownWords(r)).toContain("1 of 3");
    expect(shownWords(r).filter((w) => CHAPTERISH.test(w))).toEqual([]);
  });

  it("the offline copy of the zip export, which loads the same player, shows nothing about chapters either", async () => {
    const r = runPlayer(await offlinePageHtml(ONE), { hash: "#chapter-1-step-1" });
    expect(byClass(r, "dp-chapter")).toEqual([]);
    toTheEnd(r);
    expect(r.made.filter((m) => m.props.textContent === "Watch a chapter again")).toEqual([]);
    expect(shownWords(r).filter((w) => CHAPTERISH.test(w))).toEqual([]);
  });
});

describe("a tour of two chapters: as before", () => {
  it("on a step, the chapter's name stands under the title, with the Chapters button and the counter", () => {
    const r = runPlayer(pageHtml(TWO, ""), { hash: "#chapter-1-step-2" });
    const text = r.made.find((m) => m.props.className === "dp-head-text")!;
    expect(text.children.map((k) => r.of(k)?.props.className)).toEqual(["dp-tour", "dp-chapter"]);
    expect(byClass(r, "dp-chapter")[0].props.textContent).toBe("Getting started");
    const words = shownWords(r);
    expect(words).toContain("Chapter 1 of 2");
    expect(words.some((w) => w.startsWith("Getting started, step 2 of 2"))).toBe(true);
    expect(reachable(r).map((m) => m.attrs["aria-label"] ?? m.props.textContent)).toContain("Chapters menu");
  });

  it("the end card offers Replay and Watch a chapter again, which opens the chapter menu", () => {
    const r = runPlayer(pageHtml(TWO, ""), { hash: "#chapter-1-step-1" });
    toTheEnd(r);
    const actions = endCard(r).children.map((k) => r.of(k)).find((m) => m?.props.className === "dp-actions")!;
    expect(actions.children.map((k) => r.of(k)!.props.textContent)).toEqual(["Replay", "Watch a chapter again"]);
    r.click(r.of(actions.children[1])!);
    expect(menuShown(r)).toBe(true);
    expect(shownWords(r)).toContain("Chapter 1: Getting started, seen");
  });

  it("with no end card, or Replay off and no links, the end card offers Watch a chapter again alone, as before", () => {
    for (const end of [null, { text: "", primary: null, secondary: null, replay: false }] as PageTour["end"][]) {
      const r = runPlayer(pageHtml({ ...TWO, end }, ""), { hash: "#chapter-1-step-1" });
      toTheEnd(r);
      expect(endActions(r)).toEqual(["Watch a chapter again"]);
    }
  });

  it("Escape opens the chapter menu from a step", () => {
    const r = runPlayer(pageHtml(TWO, ""), { hash: "#chapter-2-step-1" });
    r.key("Escape");
    expect(menuShown(r)).toBe(true);
  });
});
