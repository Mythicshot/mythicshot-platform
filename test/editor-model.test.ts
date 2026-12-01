// The web editor's model (src/editor/model.ts): the draft is taken only when every field is of the
// API's shape, and each edit becomes a whole value the server takes (checked here against the
// manifest's own rules, parseStepFields and parseTourSettings).
import { describe, expect, it } from "vitest";
import { applyWrite, cardWith, codePoints, colourOf, ctaFrom, draftOf, dropIndex, endWith, fits, moveBox, moveNote, moved, multiLine, newCard, newCover, newNote, newSpotlight, oneLine, pulseChoice, resizeBox, snapshotOf, stepNumber, type Step } from "../src/editor/model.ts";
import { conflictText, controlOf, refusedText } from "../src/editor/words.ts";
import { parseStepFields, parseTourSettings } from "../src/manifest.ts";

const TOUR = "tour_" + "a".repeat(24);
const S1 = "st_" + "1".repeat(24);
const S2 = "st_" + "2".repeat(24);
const CH = "ch_" + "c".repeat(24);

const settings = {
  spotlight_dim: 60,
  theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true },
  zoom: { enabled: true, percent: 118 },
  cover: null,
  cta: null,
  end: null,
  autoplay: { enabled: false, seconds: 5 },
};
const stepAnswer = (over: Record<string, unknown> = {}) => ({
  id: S1,
  width: 1280,
  height: 720,
  image: `/api/v1/tours/${TOUR}/steps/${S1}/image`,
  click: { x: 40, y: 50 },
  spotlight: null,
  notes: [],
  card: { title: "<img src=x onerror=alert(1)>", body: "**b**", next_label: "Next", anchor: "hotspot", point: null, placement: "auto" },
  advance: "hotspot",
  zoom: null,
  recorded_click: { x: 40, y: 50 },
  ...over,
});
const answer = (step: Record<string, unknown> = stepAnswer()) => ({ revision: 3, title: "</title><script>x</script>", logo: null, settings, chapters: [{ id: CH, title: "Chapter <b>", steps: [step] }] });

describe("editor model: reading the draft", () => {
  it("takes a draft of the API's shape, hostile text kept as text", () => {
    const d = draftOf(TOUR, answer());
    expect(d).not.toBeNull();
    expect(d!.title).toBe("</title><script>x</script>");
    expect(d!.chapters[0].steps[0].card?.title).toBe("<img src=x onerror=alert(1)>");
    expect(d!.chapters[0].steps[0].recorded_click).toEqual({ x: 40, y: 50 });
    expect(pulseChoice(d!.chapters[0].steps[0])).toBe("recorded");
  });

  it("refuses a picture address that is not the app's own route for that very step, and any field of the wrong shape", () => {
    for (const image of ["https://bucket.example.com/x.png", `/api/v1/tours/${TOUR}/steps/st_${"9".repeat(24)}/image`, "javascript:alert(1)", `//evil.example/api/v1/tours/${TOUR}/steps/${S1}/image`]) {
      expect(draftOf(TOUR, answer(stepAnswer({ image }))), image).toBeNull();
    }
    expect(draftOf(TOUR, answer(stepAnswer({ id: "st_x" })))).toBeNull();
    expect(draftOf(TOUR, answer(stepAnswer({ click: { x: 140, y: 0 } })))).toBeNull();
    expect(draftOf(TOUR, answer(stepAnswer({ notes: [{ kind: "text", x: 1, y: 1, text: "a", size: 3, color: "red" }] })))).toBeNull();
    expect(draftOf(TOUR, { ...answer(), settings: { ...settings, cta: { label: "Go", url: "javascript:alert(1)" } } })).toBeNull();
    expect(draftOf("tour_bad", answer())).toBeNull();
    // The logo's address too: exactly the app's own route for this tour, or none.
    expect(draftOf(TOUR, { ...answer(), logo: "logo.png", logo_image: `/api/v1/tours/${TOUR}/logo` })!.logo_image).toBe(`/api/v1/tours/${TOUR}/logo`);
    expect(draftOf(TOUR, answer())!.logo_image).toBeNull();
    for (const logo_image of ["https://bucket.example.com/logo.png", `/api/v1/tours/tour_${"b".repeat(24)}/logo`, "javascript:x"]) expect(draftOf(TOUR, { ...answer(), logo: "logo.png", logo_image }), logo_image).toBeNull();
  });

  it("takes the recording's own click as the server gives it, and an absent one as not known", () => {
    const d = draftOf(TOUR, answer(stepAnswer({ recorded_click: { x: 10, y: 20 } })))!;
    const st = d.chapters[0].steps[0];
    expect(st.recorded_click).toEqual({ x: 10, y: 20 });
    expect(pulseChoice(st)).toBe("picked");
    expect(pulseChoice({ ...st, click: { x: 10, y: 20 } })).toBe("recorded");
    expect(pulseChoice({ ...st, recorded_click: undefined })).toBe("picked");
  });
});

describe("editor model: each edit is a whole value the server takes", () => {
  const base: Step = draftOf(TOUR, answer())!.chapters[0].steps[0];
  const fields = (s: Step) => ({ click: s.click, spotlight: s.spotlight, notes: s.notes, card: s.card, advance: s.advance, zoom: s.zoom });
  const valid = (s: Step) => {
    const r = parseStepFields(fields(s));
    expect(r.ok, r.ok ? "" : r.error).toBe(true);
  };

  it("a card is cleaned and capped, needs a title or a body, and points only where the step can", () => {
    expect(cardWith(null, null, { title: "Hi" })).toEqual({ ...newCard(null), title: "Hi", anchor: "none" });
    expect(cardWith(base.card, base.click, { title: "", body: "" })).toBeNull();
    const long = cardWith(base.card, base.click, { title: "x".repeat(200), body: "y\u200b\n".repeat(400), next_label: "" })!;
    expect(Array.from(long.title)).toHaveLength(80);
    expect(Array.from(long.body).length).toBeLessThanOrEqual(300);
    expect(long.body).not.toContain("\u200b");
    expect(long.next_label).toBe("Next");
    valid({ ...base, card: long });
    const pointed = cardWith(base.card, base.click, { anchor: "point" })!;
    expect(pointed.point).toEqual(base.click);
    valid({ ...base, card: pointed });
    expect(cardWith(pointed, base.click, { anchor: "none" })!.point).toBeNull();
    // A card on the hotspot of a step with no click points at nothing.
    expect(cardWith(base.card, null, {})!.anchor).toBe("none");
    expect(oneLine("a\nb\u0007c", 10)).toBe("a bc");
    expect(multiLine("a\r\nb", 10)).toBe("a\nb");
  });

  it("spotlights, notes and points stay on the picture", () => {
    const box = newSpotlight({ x: 99, y: 1 });
    expect(box.x + box.w).toBeLessThanOrEqual(100);
    expect(moveBox(box, 50, 50)).toEqual({ ...box, x: 70, y: 50 });
    expect(resizeBox({ x: 90, y: 90, w: 5, h: 5 }, 50, -50)).toEqual({ x: 90, y: 90, w: 10, h: 2 });
    const bubble = newNote("bubble", "Hi");
    const m = moveNote(bubble, 10, 0);
    expect(m.kind === "bubble" && m.tail.x).toBe(60);
    valid({ ...base, spotlight: box, notes: [newNote("text", "<b>x</b>"), m] });
  });

  it("the tour's settings: the always-on button only with a good link, colours as codes, a cover and an end card the server takes", () => {
    expect(ctaFrom("", "https://")).toBeNull();
    expect(ctaFrom("Get it", "https://example.com/a")).toEqual({ label: "Get it", url: "https://example.com/a" });
    expect(ctaFrom("Get it", "javascript:alert(1)")).toBeUndefined();
    expect(ctaFrom("", "https://example.com")).toBeUndefined();
    expect(colourOf(" #ABCDEF ")).toBe("#abcdef");
    expect(colourOf("red")).toBeNull();
    const next = { ...settings, cover: newCover("A tour title", null), end: endWith(null, { replay: true }), cta: ctaFrom("Go", "https://example.com") };
    const r = parseTourSettings(next);
    expect(r.ok, r.ok ? "" : r.error).toBe(true);
  });

  it("reorders a list and finds where a dragged item lands", () => {
    expect(moved(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moved(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moved(["a", "b"], 0, 5)).toEqual(["a", "b"]);
    expect(dropIndex([10, 30, 50], 35, 0)).toBe(1);
    expect(dropIndex([10, 30, 50], 5, 2)).toBe(0);
    expect(dropIndex([10, 30, 50], 60, 0)).toBe(2);
  });
});

describe("editor model: the draft as the queue sees it, and what the page says", () => {
  const two = () => ({ revision: 4, title: "t", logo: null, settings, chapters: [{ id: CH, title: "c", steps: [stepAnswer(), stepAnswer({ id: S2, image: `/api/v1/tours/${TOUR}/steps/${S2}/image` })] }] });

  it("a snapshot holds every field by key, the steps and the chapters", () => {
    const snap = snapshotOf(draftOf(TOUR, two())!);
    expect(snap.revision).toBe(4);
    expect(snap.values.get(`step:${S1}.advance`)).toBe("hotspot");
    expect(snap.values.get("settings.theme")).toEqual(settings.theme);
    expect(snap.values.get(`steps:${CH}`)).toEqual([S1, S2]);
    expect([...snap.steps]).toEqual([S1, S2]);
  });

  it("a snapshot is a copy: the page changing its draft in place never changes what the server was last seen to have", () => {
    const d = draftOf(TOUR, two())!;
    const snap = snapshotOf(d);
    d.chapters[0].steps[0].notes.push({ kind: "text", x: 1, y: 1, text: "mine", size: 3, color: "#ffffff" });
    d.settings.theme.accent = "#000000";
    expect(snap.values.get(`step:${S1}.notes`)).toEqual([]);
    expect((snap.values.get("settings.theme") as { accent: string }).accent).toBe(settings.theme.accent);
  });

  it("a kept write goes back on a draft read again as the server applies it: the card and the look one level, the rest whole, the order by ids", () => {
    const d = draftOf(TOUR, two())!;
    applyWrite(d, { target: { kind: "step", stepId: S2 }, body: { card: { title: "New" }, zoom: true } });
    applyWrite(d, { target: { kind: "settings" }, body: { theme: { accent: "#123456" }, cta: null } });
    applyWrite(d, { target: { kind: "steps", chapterId: CH }, body: { steps: [S2, S1] } });
    expect(d.chapters[0].steps.map((s) => s.id)).toEqual([S2, S1]);
    expect(d.chapters[0].steps[0].card).toMatchObject({ title: "New", body: "**b**", anchor: "hotspot" });
    expect(d.chapters[0].steps[0].zoom).toBe(true);
    expect(d.settings.theme).toEqual({ ...settings.theme, accent: "#123456" });
    expect(stepNumber(d, S1)).toBe(2);
  });

  it("limits are counted as the server counts them (code points), and what the server refuses is never sent, joiners included", () => {
    const smile = String.fromCodePoint(0x1f600);
    const zwj = String.fromCharCode(0x200d);
    const rlo = String.fromCharCode(0x202e);
    expect(codePoints(smile + smile)).toBe(2);
    expect(fits(smile.repeat(24), 24)).toBe(true);
    expect(fits(smile.repeat(25), 24)).toBe(false);
    // The server refuses format characters, the zero-width joiner among them, so the editor leaves them out.
    expect(parseStepFields({ click: null, spotlight: null, notes: [], card: { title: "a" + zwj + "b", body: "", next_label: "Next", anchor: "none", point: null, placement: "auto" }, advance: "hotspot", zoom: null }).ok).toBe(false);
    expect(oneLine("a" + zwj + "b" + rlo + "c", 10)).toBe("abc");
  });

  it("names what was dropped or refused plainly: by step, by the Tour tab, or by the mockup's control", () => {
    expect(conflictText([], [], false)).toBe("This tour was changed somewhere else, so it was loaded again. Your changes were kept.");
    expect(conflictText(["step 3"], [], true)).toBe("This tour was changed somewhere else, so it was loaded again. Your change to step 3 was not saved; your other changes were kept.");
    // Nothing else kept: no clause saying the rest was.
    expect(conflictText(["step 3"], [], false)).toBe("This tour was changed somewhere else, so it was loaded again. Your change to step 3 was not saved.");
    // Several: the plural.
    expect(conflictText(["step 2", "step 5", "the Tour tab", "step 2"], [], true)).toBe("This tour was changed somewhere else, so it was loaded again. Your changes to step 2, step 5 and the Tour tab were not saved; your other changes were kept.");
    expect(conflictText(["step 2", "step 5"], [], false)).toBe("This tour was changed somewhere else, so it was loaded again. Your changes to step 2 and step 5 were not saved.");
    // A change of the user's found neither as sent nor as before: the queue cannot tell "landed, then overwritten" from "never landed".
    expect(conflictText([], ["Text on step 3"], true)).toBe("This tour was changed somewhere else, so it was loaded again. Your change to Text on step 3 was replaced by a change made somewhere else; your other changes were kept.");
    expect(conflictText([], ["Text on step 3"], false)).toBe("This tour was changed somewhere else, so it was loaded again. Your change to Text on step 3 was replaced by a change made somewhere else.");
    expect(conflictText([], ["Text on step 3", "Card on step 3"], false)).toBe("This tour was changed somewhere else, so it was loaded again. Your changes to Text on step 3 and Card on step 3 were replaced by changes made somewhere else.");
    expect(conflictText(["Darken"], ["Card on step 2", "Card on step 2"], true)).toBe("This tour was changed somewhere else, so it was loaded again. Your change to Card on step 2 was replaced by a change made somewhere else. Your change to Darken was not saved; your other changes were kept.");
    expect(conflictText(["Darken"], ["Card on step 2"], false)).toBe("This tour was changed somewhere else, so it was loaded again. Your change to Card on step 2 was replaced by a change made somewhere else. Your change to Darken was not saved.");
    expect(controlOf("settings", "theme.accent: must be a colour like #rrggbb", ["theme"])).toBe("Accent colour");
    expect(controlOf("settings", "spotlight_dim: must be a whole number from 10 to 90", ["spotlight_dim"])).toBe("Darken");
    expect(controlOf("step", "card.title: must be at most 80 characters", ["card"])).toBe("Card");
    expect(controlOf("step", "notes[2].text: must not be empty", ["notes"])).toBe("Text");
    expect(controlOf("step", "<script>", ["click"])).toBe("Pulse");
    expect(refusedText("Darken", 0)).toBe("Your change to Darken was not saved.");
    expect(refusedText("Card", 3)).toBe("Your change to Card on step 3 was not saved.");
  });
});
