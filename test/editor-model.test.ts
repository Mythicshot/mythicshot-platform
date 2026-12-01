// The web editor's model (src/editor/model.ts): the draft is taken only when every field is of the
// API's shape, and each edit becomes a whole value the server takes (checked here against the
// manifest's own rules, parseStepFields and parseTourSettings).
import { describe, expect, it } from "vitest";
import { cardForClick, cardWith, colourOf, ctaFrom, draftOf, dropIndex, endWith, moveBox, moveNote, moved, multiLine, newCard, newCover, newNote, newSpotlight, oneLine, pulseChoice, resizeBox, type Step } from "../src/editor/model.ts";
import { parseStepFields, parseTourSettings } from "../src/manifest.ts";

const TOUR = "tour_" + "a".repeat(24);
const S1 = "st_" + "1".repeat(24);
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
  ...over,
});
const answer = (step: Record<string, unknown> = stepAnswer()) => ({ revision: 3, title: "</title><script>x</script>", logo: null, settings, chapters: [{ id: CH, title: "Chapter <b>", steps: [step] }] });

describe("editor model: reading the draft", () => {
  it("takes a draft of the API's shape, hostile text kept as text", () => {
    const d = draftOf(TOUR, answer());
    expect(d).not.toBeNull();
    expect(d!.title).toBe("</title><script>x</script>");
    expect(d!.chapters[0].steps[0].card?.title).toBe("<img src=x onerror=alert(1)>");
    expect(d!.chapters[0].steps[0].recorded_click).toBeUndefined();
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
  });

  it("takes the recording's own click when the server gives one, and an absent one as not known", () => {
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
    expect(cardForClick(base.card, null)!.anchor).toBe("none");
    valid({ ...base, click: null, card: cardForClick(base.card, null) });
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
