import { describe, expect, it } from "vitest";
import { CTA_CARD_GAP, EMBED_CHROME, EMBED_CHROME_CSS, EMBED_CHROME_PX, embedChromePx, STAMP_GAP, ctaBox, ctaCorner, embeddedPicture, hotspotBox, ownStampBox, stampBox, stampBoxAt, stampCorner, stampOrder, type Rect } from "../src/player/layout.ts";
import { PLAYER_CSS } from "../src/player/assets.ts";
import { OWN_STAMP, OWN_STAMP_RECT, STAMP_CORNERS, STAMP_CSS, STAMP_NARROW_PX, type StampCorner } from "../src/stamp.ts";
import TourCoreModule from "../src/player/vendor/tour-core.js";
import { SHARED_CSS } from "../src/view-page.ts";

// The bundler and Vitest hand over the rules file's CommonJS export as the default export.
const TourCore = TourCoreModule as unknown as {
  placeCard(imgW: number, imgH: number, cardW: number, cardH: number, avoid: Rect | null, placement: string): { x: number; y: number; side: string };
};

const overlap = (a: Rect, b: Rect, gap = 0) => b.x0 < a.x1 + gap && b.x1 > a.x0 - gap && b.y0 < a.y1 + gap && b.y1 > a.y0 - gap;

describe("the always-on button's corner", () => {
  it("stays top right when nothing is there, and moves left for the spotlight as before", () => {
    expect(ctaCorner(1280, 720, 130, 30, 12, null, [])).toEqual({ left: false, bottom: false });
    expect(ctaCorner(1280, 720, 130, 30, 12, null, [null, { x0: 1100, y0: 0, x1: 1280, y1: 100 }])).toEqual({ left: true, bottom: false });
  });

  it("at 400 px wide a guide card placed at the top pushes the button to a bottom corner", () => {
    // A 400 x 225 picture; the card is 320 wide at the top, over both top corners.
    const card = { x0: 40, y0: 8, x1: 360, y1: 128 };
    const corner = ctaCorner(400, 225, 118, 26, 9, card, [])!;
    expect(corner).toEqual({ left: false, bottom: true });
    expect(overlap(card, ctaBox(400, 225, 118, 26, 9, corner))).toBe(false);
  });

  it("answers null when every corner would meet the card, so the card docks instead", () => {
    expect(ctaCorner(400, 225, 118, 26, 9, { x0: 8, y0: 8, x1: 392, y1: 217 }, [])).toBeNull();
  });

  it("prefers a corner clear of the spotlight, but never gives up the card for it", () => {
    const card = { x0: 200, y0: 8, x1: 392, y1: 120 }; // over the top right
    const spot = { x0: 0, y0: 0, x1: 150, y1: 60 }; // over the top left
    expect(ctaCorner(400, 300, 118, 26, 9, card, [null, spot])).toEqual({ left: false, bottom: true });
    // Only the left corners are clear of the card and the spotlight covers both: the first is
    // taken even though the spotlight is there.
    const wide = { x0: 140, y0: 8, x1: 392, y1: 292 };
    expect(ctaCorner(400, 300, 118, 26, 9, wide, [null, { x0: 0, y0: 0, x1: 150, y1: 300 }])).toEqual({ left: true, bottom: false });
  });

  it("at every width, with cards placed by the shared rules, the button and the card never overlap", () => {
    let checked = 0;
    for (let W = 240; W <= 1600; W += 40) {
      for (const ratio of [16 / 9, 4 / 3, 1, 3 / 4]) {
        const H = Math.round(W / ratio);
        const inset = W <= 640 ? 9 : 12;
        const [bw, bh] = W <= 640 ? [118, 26] : [140, 30];
        const w = Math.min(320, W - 16);
        for (const h of [90, 140, 200]) {
          if (h > H - 16) continue; // such a card docks under the picture
          for (const placement of ["auto", "top", "bottom", "left", "right"]) {
            for (const [sx, sy] of [[0.1, 0.1], [0.5, 0.1], [0.9, 0.1], [0.5, 0.5], [0.1, 0.9], [0.9, 0.9]]) {
              const spot = { x0: sx * W - 40, y0: sy * H - 20, x1: sx * W + 40, y1: sy * H + 20 };
              const p = TourCore.placeCard(W, H, w, h, spot, placement);
              if (p.side === "docked") continue;
              const card = { x0: p.x, y0: p.y, x1: p.x + w, y1: p.y + h };
              const corner = ctaCorner(W, H, bw, bh, inset, card, [null, spot]);
              checked++;
              if (corner === null) continue; // the player docks the card: nothing left to overlap
              expect(overlap(card, ctaBox(W, H, bw, bh, inset, corner), CTA_CARD_GAP), `${W}x${H} ${placement} ${sx},${sy}`).toBe(false);
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it("on a step with no spotlight, the button keeps clear of the click hotspot in every corner at every width", () => {
    let checked = 0;
    for (let W = 240; W <= 1600; W += 20) {
      for (const ratio of [16 / 9, 4 / 3, 1, 3 / 4]) {
        const H = Math.round(W / ratio);
        const inset = W <= 640 ? 9 : 12;
        const [bw, bh] = W <= 640 ? [118, 26] : [140, 30];
        // A hotspot near each corner, and one in each corner's button area.
        for (const [hx, hy] of [[0.97, 0.04], [0.03, 0.04], [0.97, 0.96], [0.03, 0.96], [0.9, 0.08], [0.1, 0.08], [0.9, 0.92], [0.1, 0.92]]) {
          const hot = hotspotBox(hx * W, hy * H);
          for (const card of [null, { x0: 8, y0: H / 2, x1: W - 8, y1: H / 2 + 40 }]) {
            const corner = ctaCorner(W, H, bw, bh, inset, card, [hot, null])!;
            expect(corner, `${W}x${H} ${hx},${hy}`).not.toBeNull();
            checked++;
            expect(overlap(hot, ctaBox(W, H, bw, bh, inset, corner)), `${W}x${H} hotspot ${hx},${hy}`).toBe(false);
            if (card) expect(overlap(card, ctaBox(W, H, bw, bh, inset, corner), CTA_CARD_GAP)).toBe(false);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(3000);
  });

  it("keeps clear of the hotspot before the spotlight, and of the card before both", () => {
    const hot = hotspotBox(380, 20); // top right
    const spot = { x0: 0, y0: 0, x1: 150, y1: 60 }; // top left
    expect(ctaCorner(400, 300, 118, 26, 9, null, [hot, spot])).toEqual({ left: false, bottom: true });
    // Only the top corners are clear of the card: the spotlight's corner beats the hotspot's.
    const card = { x0: 8, y0: 120, x1: 392, y1: 292 };
    expect(ctaCorner(400, 300, 118, 26, 9, card, [hot, spot])).toEqual({ left: true, bottom: false });
  });
});

describe("the trial stamp's corner", () => {
  // A 640 x 400 picture; the stamp in the bottom right corner is 120 x 20, 8 px from the edges.
  const W = 640;
  const right: Rect = { x0: 512, y0: 372, x1: 632, y1: 392 };
  const left: Rect = { x0: 8, y0: 372, x1: 128, y1: 392 };

  const H = 400;
  const side = (box: Rect, keep: (Rect | null)[]) => stampCorner(W, H, box, "br", keep);

  it("stays bottom right when nothing it must keep clear is there", () => {
    expect(side(right, [])).toBe("br");
    expect(side(right, [null, null])).toBe("br");
    expect(side(right, [hotspotBox(320, 200), { x0: 520, y0: 12, x1: 628, y1: 38 }])).toBe("br");
  });

  it("takes the bottom left corner when the hotspot's click target or the always-on button is under it, then the top edge; never over any of them", () => {
    const hot = hotspotBox(600, 380);
    expect(overlap(hot, right)).toBe(true);
    expect(side(right, [hot])).toBe("bl");
    // The always-on button moved to the bottom right corner.
    const cta = { x0: 500, y0: 362, x1: 628, y1: 388 };
    expect(side(right, [null, cta])).toBe("bl");
    // Both bottom corners taken: the opposite edge, its right end first.
    expect(side(right, [hotspotBox(60, 380), cta])).toBe("tr");
    // Whatever it answers, the stamp's box there meets none of them, with STAMP_GAP to spare.
    for (const keep of [[hot], [null, cta], [hotspotBox(60, 380)], [hotspotBox(320, 380), cta], [hotspotBox(60, 380), cta]]) {
      const c = side(right, keep);
      if (c === null) continue;
      for (const k of keep) if (k !== null) expect(overlap(k, stampBoxAt(W, H, right, "br", c), STAMP_GAP), JSON.stringify({ keep, c })).toBe(false);
    }
    expect(stampBoxAt(W, H, right, "br", "bl")).toEqual(left);
  });

  it("keeps a gap: a hotspot just clear of the stamp by less than STAMP_GAP moves it", () => {
    const near = { x0: right.x0 - STAMP_GAP + 1 - 10, y0: 380, x1: right.x0 - STAMP_GAP + 1, y1: 390 };
    expect(side(right, [near])).toBe("bl");
    const clear = { x0: right.x0 - STAMP_GAP - 10, y0: 380, x1: right.x0 - STAMP_GAP, y1: 390 };
    expect(side(right, [clear])).toBe("br");
  });
});

describe("a stamp in any of the four corners (pure geometry)", () => {
  it("moves along its edge to the other end first, then to the opposite edge, its own side first", () => {
    expect(stampOrder("br")).toEqual(["br", "bl", "tr", "tl"]);
    expect(stampOrder("bl")).toEqual(["bl", "br", "tl", "tr"]);
    expect(stampOrder("tl")).toEqual(["tl", "tr", "bl", "br"]);
    expect(stampOrder("tr")).toEqual(["tr", "tl", "br", "bl"]);
    // A box moved to another corner keeps its size and its distance from the edges.
    const b: Rect = { x0: 10, y0: 12, x1: 110, y1: 40 };
    expect(stampBoxAt(640, 400, b, "tl", "tr")).toEqual({ x0: 530, y0: 12, x1: 630, y1: 40 });
    expect(stampBoxAt(640, 400, b, "tl", "bl")).toEqual({ x0: 10, y0: 360, x1: 110, y1: 388 });
    expect(stampBoxAt(640, 400, b, "tl", "br")).toEqual({ x0: 530, y0: 360, x1: 630, y1: 388 });
    for (const c of STAMP_CORNERS) expect(stampBoxAt(640, 400, b, "tl", c)).toEqual(stampBoxAt(640, 400, stampBoxAt(640, 400, b, "tl", c), c, c));
  });

  // The frames the embedded tour is tested at, each with a 16:10 picture as the embedded look shows it.
  const SIZES: [number, number][] = [
    [880, 550],
    [375, 500],
    [320, 240],
  ];
  const LOGO = { width: 400, height: 80 };
  // What sits in a corner of the picture: the hotspot's ring, the highlighted area, the always-on button.
  const things = (w: number, h: number, inset: number) => ({
    ring: (c: StampCorner) => hotspotBox(c.endsWith("l") ? 20 : w - 20, c.startsWith("t") ? 20 : h - 20),
    highlight: (c: StampCorner) => ({ x0: c.endsWith("l") ? 0 : w * 0.6, y0: c.startsWith("t") ? 0 : h * 0.6, x1: c.endsWith("l") ? w * 0.4 : w, y1: c.startsWith("t") ? h * 0.4 : h }),
    button: (c: StampCorner) => ctaBox(w, h, Math.min(118, w - 2 * inset), 26, inset, { left: c.endsWith("l"), bottom: c.startsWith("b") }),
  });

  it("at 880 x 550, 375 x 500 and 320 x 240, for each home corner and the ring, the highlight and the button in each corner: home when it is free, else the next free corner of its order, never over any of them", () => {
    const results: string[] = [];
    for (const [fw, fh] of SIZES) {
      const { w, h } = embeddedPicture(fw, fh, 1280, 800);
      const inset = fw <= 640 ? 9 : 12;
      const t = things(w, h, inset);
      for (const home of STAMP_CORNERS) {
        const boxes = [ownStampBox(w, h, LOGO, home), stampBoxAt(w, h, stampBox(w, h, STAMP_NARROW_PX), "br", home)];
        for (const [kind, box] of [["own", boxes[0]], ["trial chip", boxes[1]]] as const) {
          if (box === null) {
            results.push(`${fw}x${fh} ${home} ${kind}: left out`);
            continue;
          }
          const seen: string[] = [];
          for (const what of ["ring", "highlight", "button"] as const)
            for (const at of STAMP_CORNERS) {
              const keep = [t[what](at)];
              const got = stampCorner(w, h, box, home, keep);
              // Something in another corner never moves it; something in its home moves it along the edge.
              const want = at === home ? stampOrder(home)[1] : home;
              expect(got, JSON.stringify({ fw, fh, home, kind, what, at })).toBe(want);
              for (const k of keep) expect(overlap(k, stampBoxAt(w, h, box, home, got!), STAMP_GAP)).toBe(false);
              seen.push(`${what}@${at}->${got}`);
            }
          // Both ends of its edge taken: the opposite edge, its own side first, then the other end.
          const across = stampOrder(home)[1];
          const opposite = stampOrder(home)[2];
          expect(stampCorner(w, h, box, home, [t.ring(home), t.button(across)])).toBe(opposite);
          expect(stampCorner(w, h, box, home, [t.ring(home), t.button(across), t.highlight(opposite)])).toBe(stampOrder(home)[3]);
          // No corner free: not shown for that step.
          expect(stampCorner(w, h, box, home, [t.ring(home), t.button(across), t.highlight(opposite), t.ring(stampOrder(home)[3])]), JSON.stringify({ fw, fh, home, kind })).toBeNull();
          results.push(`${fw}x${fh} ${home} ${kind}: ${seen.filter((s) => !s.endsWith(`->${home}`)).length} moved of 12`);
        }
      }
    }
    // The own stamp is left out under 200 px wide: the 320 x 240 frame's picture is 198.4 px wide.
    expect(results.filter((r) => r.endsWith("left out"))).toEqual(STAMP_CORNERS.map((c) => `320x240 ${c} own: left out`));
    expect(results.filter((r) => r.endsWith("moved of 12")).every((r) => r.endsWith(": 3 moved of 12"))).toBe(true);
  });

  it("keeps clear of the step's card too: a stamp moved to a top corner never sits under a card placed there", () => {
    for (const [fw, fh] of SIZES) {
      const { w, h } = embeddedPicture(fw, fh, 1280, 800);
      const box = stampBoxAt(w, h, stampBox(w, h, STAMP_NARROW_PX), "br", "br");
      // The hotspot and a button take the bottom edge; a card placed at the top right leaves only the top left.
      const keep = [hotspotBox(w - 20, h - 20), ctaBox(w, h, Math.min(118, w - 18), 26, 9, { left: true, bottom: true })];
      expect(stampCorner(w, h, box, "br", keep), `${fw}x${fh}`).toBe("tr");
      const card: Rect = { x0: w * 0.55, y0: 8, x1: w - 8, y1: h * 0.45 };
      expect(stampCorner(w, h, box, "br", [...keep, card]), `${fw}x${fh}`).toBe("tl");
      expect(overlap(card, stampBoxAt(w, h, box, "br", "tl"), STAMP_GAP)).toBe(false);
      // A card across the whole top: no corner is free.
      expect(stampCorner(w, h, box, "br", [...keep, { x0: 8, y0: 8, x1: w - 8, y1: h * 0.45 }])).toBeNull();
    }
  });

  it("the own stamp is at most 28 px of logo and a third of the picture, shape kept, inside the picture", () => {
    for (const W of [200, 240, 375, 640, 880, 1280, 2000])
      for (const logo of [{ width: 400, height: 80 }, { width: 2048, height: 64 }, { width: 64, height: 64 }, { width: 20, height: 10 }, { width: 300, height: 1024 }])
        for (const c of STAMP_CORNERS) {
          const H = W * 0.625;
          const b = ownStampBox(W, H, logo, c)!;
          const what = JSON.stringify({ W, logo, c, b });
          const chip = Math.min(24, Math.max(16, 14 + 0.0078 * W));
          expect(b.x1 - b.x0, what).toBeLessThanOrEqual(W / OWN_STAMP.widthShare + 1e-9);
          expect(b.y1 - b.y0 - chip * 0.44, what).toBeLessThanOrEqual(OWN_STAMP.logoMaxPx + 1e-9);
          expect(b.x0, what).toBeGreaterThanOrEqual(0);
          expect(b.y0, what).toBeGreaterThanOrEqual(0);
          expect(b.x1, what).toBeLessThanOrEqual(W);
          expect(b.y1, what).toBeLessThanOrEqual(H);
          // Shape kept: the logo's part of the box has the logo's ratio.
          expect(Math.abs((b.x1 - b.x0 - chip * 0.6) / (b.y1 - b.y0 - chip * 0.44) - logo.width / logo.height), what).toBeLessThan(1e-6);
        }
    // Narrower pictures get a smaller logo, and under 200 px none.
    const tall = (W: number) => {
      const b = ownStampBox(W, W, { width: 100, height: 100 }, "br")!;
      return b.y1 - b.y0;
    };
    expect(tall(1000)).toBeGreaterThan(tall(375));
    expect(ownStampBox(199.9, 120, LOGO, "br")).toBeNull();
    expect(ownStampBox(200, 120, LOGO, "br")).not.toBeNull();
    // The stylesheet's rules, which ownStampBox follows.
    expect(STAMP_CSS).toContain("max-width: calc(100cqw / 3); padding: 4px 9px; padding: calc(var(--ms-h) * 0.22) calc(var(--ms-h) * 0.45);");
    expect(STAMP_CSS).toContain("max-height: clamp(12px, calc(8px + 2cqw), 28px); max-width: calc(100cqw / 3 - 22px);");
    expect(STAMP_CSS).toContain("@container ms-pic (max-width: 199.98px) { .ms-trial .ms-stamp.ms-own { display: none; } }");
  });

  it("a rectangle: the side padding and the logo's width budget of before 0.1.92, so it is never narrower than it needs to be; a pill's box as before; both inside a third of the picture", () => {
    for (const W of [200, 240, 375, 640, 880, 1280, 2000])
      for (const logo of [{ width: 400, height: 80 }, { width: 2048, height: 64 }, { width: 64, height: 64 }])
        for (const c of STAMP_CORNERS) {
          const H = W * 0.625;
          const pill = ownStampBox(W, H, logo, c)!;
          expect(ownStampBox(W, H, logo, c, "pill"), JSON.stringify({ W, logo, c })).toEqual(pill);
          const rect = ownStampBox(W, H, logo, c, "rectangle")!;
          const what = JSON.stringify({ W, logo, c, rect });
          const chip = Math.min(24, Math.max(16, 14 + 0.0078 * W));
          expect(rect.x1 - rect.x0, what).toBeLessThanOrEqual(W / OWN_STAMP.widthShare + 1e-9);
          // The logo's part: at most a third of the picture less OWN_STAMP_RECT.paddingPx, shape kept.
          const logoW = rect.x1 - rect.x0 - chip * 0.6;
          expect(logoW, what).toBeLessThanOrEqual(W / OWN_STAMP.widthShare - OWN_STAMP_RECT.paddingPx + 1e-9);
          expect(Math.abs(logoW / (rect.y1 - rect.y0 - chip * 0.44) - logo.width / logo.height), what).toBeLessThan(1e-6);
          // Never a smaller logo than the pill's.
          expect(logoW, what).toBeGreaterThanOrEqual(pill.x1 - pill.x0 - chip * 0.6 - 1e-9);
        }
    // Where the width budget binds (a wide logo), the rectangle's logo is 7 px wider than the pill's.
    const W = 880;
    const wide = { width: 2048, height: 64 };
    const chip = Math.min(24, Math.max(16, 14 + 0.0078 * W));
    const logoWidth = (shape: "pill" | "rectangle") => {
      const b = ownStampBox(W, W * 0.625, wide, "br", shape)!;
      return b.x1 - b.x0 - chip * 0.6;
    };
    expect(logoWidth("rectangle") - logoWidth("pill")).toBeCloseTo(OWN_STAMP.paddingPx - OWN_STAMP_RECT.paddingPx, 9);
    expect(ownStampBox(199.9, 120, LOGO, "br", "rectangle")).toBeNull();
    // The stylesheet's rules, which ownStampBox follows for a rectangle.
    expect(STAMP_CSS).toContain(".ms-trial .ms-stamp.ms-own.ms-rect { border-radius: var(--radius-md); padding: 4px 6px; padding: calc(var(--ms-h) * 0.22) calc(var(--ms-h) * 0.3); }");
    expect(STAMP_CSS).toContain(".ms-stamp.ms-own.ms-rect .ms-logo { max-width: 120px; max-width: calc(100cqw / 3 - 15px); }");
  });
});

describe("the trial stamp and the spotlight", () => {
  it("moves off a spotlight in the bottom right corner, as the always-on button does, with the hotspot elsewhere", () => {
    const W = 640;
    const right: Rect = { x0: 512, y0: 372, x1: 632, y1: 392 };
    const hot = hotspotBox(120, 80);
    const spot: Rect = { x0: 480, y0: 300, x1: 640, y1: 400 };
    // The keep-clear set the player passes: the hotspot, the spotlight (layout's avoid), then the button.
    expect(stampCorner(W, 400, right, "br", [hot, null])).toBe("br");
    expect(stampCorner(W, 400, right, "br", [hot, spot])).toBe("bl");
    // A spotlight across the whole bottom: the top edge, its right end first.
    expect(stampCorner(W, 400, right, "br", [hot, { x0: 0, y0: 340, x1: 640, y1: 400 }])).toBe("tr");
    // The whole picture highlighted: no corner is clear, so it is not shown.
    expect(stampCorner(W, 400, right, "br", [hot, { x0: 0, y0: 0, x1: 640, y1: 400 }])).toBeNull();
  });
});

describe("the embedded look at small sizes (pure geometry)", () => {
  // The frames of the approved mockup's sizes and the smallest the Plan names.
  const FRAMES: [number, number][] = [
    [880, 550],
    [375, 500],
    [320, 240],
  ];
  const PICTURES: [number, number][] = [
    [1280, 800],
    [1920, 1080],
    [800, 1280],
    [64, 64],
  ];

  it("the chrome's heights are set once, and the header, body, footer and credit line add up to what the picture is not given", () => {
    expect(EMBED_CHROME).toEqual({ head: 40, pad: 8, foot: 34, credit: 26 });
    expect(EMBED_CHROME_PX).toBe(116);
    // The custom properties come from EMBED_CHROME, once, after the player's rules and before the stamp's.
    expect(PLAYER_CSS.split(EMBED_CHROME_CSS)).toHaveLength(2);
    expect(PLAYER_CSS.endsWith(EMBED_CHROME_CSS + STAMP_CSS)).toBe(true);
    // Read the declarations from the stylesheet itself, as a browser would: each row's stated height, the box
    // it is measured in, its border, and the padding around the picture.
    const rule = (selector: string) => {
      const m = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{ ([^}]*) \\}`).exec(PLAYER_CSS);
      if (m === null) throw new Error(`no rule ${selector}`);
      return Object.fromEntries(m[1].split(/;\s*/).filter(Boolean).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]));
    };
    const vars = rule("html.dp-embed");
    const px = (v: string) => {
      const m = /^(\d+)px$/.exec(v);
      if (m === null) throw new Error(`not px: ${v}`);
      return Number(m[1]);
    };
    expect(vars["--dp-chrome"]).toBe("calc(var(--dp-head-h) + 2 * var(--dp-pad) + var(--dp-foot-h) + var(--dp-credit-h))");
    const head = rule("html.dp-embed .dp-head");
    const foot = rule("html.dp-embed .dp-foot");
    const made = rule("html.dp-embed .dp-made");
    const body = rule("html.dp-embed .dp-body");
    // Each row is exactly its stated height: border and padding inside it, no min-height that could grow it.
    for (const [what, r, h] of [["header", head, "var(--dp-head-h)"], ["footer", foot, "var(--dp-foot-h)"], ["credit line", made, "var(--dp-credit-h)"]] as const) {
      expect([r["box-sizing"], r.height, r["min-height"] ?? "0", r.overflow], what).toEqual(["border-box", h, "0", "hidden"]);
    }
    expect(body.padding).toBe("var(--dp-pad)");
    // The borders the base rules give the header and the footer are inside those heights (border-box), 1 px each.
    expect(rule(".dp-head")["border-bottom"]).toBe("1px solid var(--line)");
    expect(rule(".dp-foot")["border-top"]).toBe("1px solid var(--line)");
    // The credit line's own content fits its height: 2 + 16 + 8.
    const [pt, , pb] = made.padding.split(" ").map((v: string) => px(v));
    expect(pt + px(made["line-height"]) + pb).toBe(px(vars["--dp-credit-h"]));
    // The sum the picture rule subtracts is the constant the layout code uses.
    expect(px(vars["--dp-head-h"]) + 2 * px(vars["--dp-pad"]) + px(vars["--dp-foot-h"]) + px(vars["--dp-credit-h"])).toBe(EMBED_CHROME_PX);
    expect(rule("html.dp-embed .dp-shot")["max-height"]).toBe("calc(100vh - var(--dp-chrome))");
    expect(rule("html.dp-embed .dp-shot")["max-width"]).toBe("calc(100vw - 2 * var(--dp-pad))");
    // An empty footer, and a page without the credit line, give their room to the picture.
    expect(rule("html.dp-embed.dp-nofoot")["--dp-foot-h"]).toBe("0px");
    expect(rule("html.dp-embed.dp-nocredit")["--dp-credit-h"]).toBe("0px");
    expect(rule("html.dp-embed.dp-nofoot .dp-foot").display).toBe("none");
    expect([embedChromePx({ foot: true, credit: true }), embedChromePx({ foot: false, credit: true }), embedChromePx({ foot: true, credit: false }), embedChromePx({ foot: false, credit: false })]).toEqual([116, 82, 90, 56]);
    // No other embedded rule sets a height of the rows in pixels.
    expect(PLAYER_CSS).not.toMatch(/html\.dp-embed \.dp-(?:head|foot|made|body) \{[^}]*(?<![-\w])(?:min-)?height: [1-9]/);
    // The stamp's own rule, which stampBox follows.
    expect(STAMP_CSS).toContain("--ms-h: clamp(16px, calc(14px + 0.78cqw), 24px); --ms-in: calc(var(--ms-h) * 0.42);");
    expect(STAMP_CSS).toContain("max-width: 25cqw;");
  });

  it("the workspace's logo in the 40 px bar gives way before the title and the buttons, and at 300 px wide everything stays inside the bar", () => {
    const rule = (selector: string) => {
      const m = new RegExp(`(?:^|\\n\\s*)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{ ([^}]*) \\}`).exec(PLAYER_CSS);
      if (m === null) throw new Error(`no rule ${selector}`);
      return Object.fromEntries(m[1].split(/;\s*/).filter(Boolean).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]));
    };
    const px = (v: string) => Number(/^(\d+)px$/.exec(v)![1]);
    const brand = rule("html.dp-embed .dp-brand");
    const img = rule("html.dp-embed .dp-brand img");
    expect([brand.flex, brand["min-width"], brand["max-width"], img["max-width"], img.height]).toEqual(["0 1 auto", "0", "120px", "100%", "18px"]);
    expect(PLAYER_CSS).toContain("@media (max-width: 480px) { html.dp-embed .dp-brand { max-width: 64px; } }");
    // The 18 px picture fits the bar, which is EMBED_CHROME.head high with its border inside it.
    expect(px(img.height)).toBeLessThan(EMBED_CHROME.head - 1);
    // At 300 px wide: the bar's padding, the logo at most 64 px with its margin, its own padding and line,
    // the Chapters button at its widest ("Chapters" at 12 px, about 0.62 em a letter, its padding and border),
    // the two 32 px icon buttons, and the gaps between the five, leave the title room to show.
    const head = rule("html.dp-embed .dp-head");
    expect(head.padding).toBe("0 4px 0 12px");
    const chapters = rule("html.dp-embed .dp-chapters");
    expect([chapters.padding, chapters["font-size"]]).toEqual(["4px 10px", "12px"]);
    const chaptersWide = Math.ceil("Chapters".length * 12 * 0.62) + 2 * 10 + 2;
    const icon = px(rule(".dp .dp-icon").width);
    const used = 12 + 4 + Math.min(64, 64) + px(brand["margin-right"]) + 2 * icon + chaptersWide + 4 * px(head.gap);
    expect(used).toBeLessThanOrEqual(300 - 40);
    // The title's box may shrink to nothing without pushing the buttons out; the bar clips what is left.
    expect(rule(".dp-head-text")["min-width"]).toBe("0");
    expect(head.overflow).toBe("hidden");
  });

  it("at 880 x 550, 375 x 500 and 320 x 240, with and without the footer and the credit line, the rows and the picture fill the frame exactly or less", () => {
    const sums: string[] = [];
    for (const [fw, fh] of FRAMES)
      for (const foot of [true, false])
        for (const credit of [true, false]) {
          const rows = { foot, credit };
          const chrome = EMBED_CHROME.head + 2 * EMBED_CHROME.pad + (foot ? EMBED_CHROME.foot : 0) + (credit ? EMBED_CHROME.credit : 0);
          expect(embedChromePx(rows)).toBe(chrome);
          // A picture taller than the frame is held to the room exactly: no pixel over, so no scrollbar.
          const p = embeddedPicture(fw, fh, 1000, 4000, rows);
          expect(p.h + chrome, JSON.stringify({ fw, fh, rows })).toBe(fh);
          for (const [pw, ph] of PICTURES) expect(embeddedPicture(fw, fh, pw, ph, rows).h + chrome).toBeLessThanOrEqual(fh + 1e-9);
          sums.push(`${fw}x${fh} ${foot ? "foot" : "nofoot"} ${credit ? "credit" : "nocredit"}: ${EMBED_CHROME.head} + ${2 * EMBED_CHROME.pad} + ${foot ? EMBED_CHROME.foot : 0} + ${credit ? EMBED_CHROME.credit : 0} + ${fh - chrome} = ${fh}`);
        }
    expect(sums).toEqual([
      "880x550 foot credit: 40 + 16 + 34 + 26 + 434 = 550",
      "880x550 foot nocredit: 40 + 16 + 34 + 0 + 460 = 550",
      "880x550 nofoot credit: 40 + 16 + 0 + 26 + 468 = 550",
      "880x550 nofoot nocredit: 40 + 16 + 0 + 0 + 494 = 550",
      "375x500 foot credit: 40 + 16 + 34 + 26 + 384 = 500",
      "375x500 foot nocredit: 40 + 16 + 34 + 0 + 410 = 500",
      "375x500 nofoot credit: 40 + 16 + 0 + 26 + 418 = 500",
      "375x500 nofoot nocredit: 40 + 16 + 0 + 0 + 444 = 500",
      "320x240 foot credit: 40 + 16 + 34 + 26 + 124 = 240",
      "320x240 foot nocredit: 40 + 16 + 34 + 0 + 150 = 240",
      "320x240 nofoot credit: 40 + 16 + 0 + 26 + 158 = 240",
      "320x240 nofoot nocredit: 40 + 16 + 0 + 0 + 184 = 240",
    ]);
  });

  it("the picture always fits the frame with the chrome, shape kept, never larger than itself", () => {
    for (const [fw, fh] of FRAMES)
      for (const [pw, ph] of PICTURES) {
        const p = embeddedPicture(fw, fh, pw, ph);
        const what = JSON.stringify({ fw, fh, pw, ph, p });
        expect(p.w, what).toBeLessThanOrEqual(fw - 16 + 1e-9);
        expect(p.h + EMBED_CHROME_PX, what).toBeLessThanOrEqual(fh + 1e-9);
        expect(p.w, what).toBeLessThanOrEqual(pw);
        expect(Math.abs(p.w / p.h - pw / ph), what).toBeLessThan(1e-9);
        expect(p.w, what).toBeGreaterThan(0);
      }
    // 320 x 240 still leaves a picture to look at: 124 px tall for 16:10, 198 px wide.
    expect(embeddedPicture(320, 240, 1280, 800)).toEqual({ w: 198.4, h: 124 });
  });

  it("the stamp stays inside the picture, at most a quarter of its width, the mark alone below the narrow width", () => {
    for (const [fw, fh] of FRAMES)
      for (const [pw, ph] of PICTURES) {
        const { w, h } = embeddedPicture(fw, fh, pw, ph);
        const s = stampBox(w, h, STAMP_NARROW_PX);
        const what = JSON.stringify({ fw, fh, pw, ph, s });
        expect(s.x0, what).toBeGreaterThanOrEqual(0);
        expect(s.y0, what).toBeGreaterThanOrEqual(0);
        expect(s.x1 - s.x0, what).toBeLessThanOrEqual(w / 4 + 1e-9);
      }
    // Only the widest frame gives a picture wider than STAMP_NARROW_PX, which shows the name; the smaller ones show the mark alone.
    const wide = embeddedPicture(880, 550, 1280, 800);
    expect(wide.w).toBeGreaterThan(STAMP_NARROW_PX);
    expect(embeddedPicture(375, 500, 1280, 800).w).toBeLessThanOrEqual(STAMP_NARROW_PX);
  });

  it("wherever the hotspot and the always-on button are, the stamp never covers either, with STAMP_GAP to spare", () => {
    let shown = 0;
    let hidden = 0;
    for (const [fw, fh] of FRAMES)
      for (const [pw, ph] of PICTURES) {
        const { w, h } = embeddedPicture(fw, fh, pw, ph);
        const right = stampBox(w, h, STAMP_NARROW_PX);
        // The button in each corner it can take, at the inset of the frame's width.
        const inset = fw <= 640 ? 9 : 12;
        const buttons = [null, ...[false, true].flatMap((l) => [false, true].map((b) => ctaBox(w, h, Math.min(118, w - 2 * inset), 26, inset, { left: l, bottom: b })))];
        for (let x = 0; x <= 100; x += 5)
          for (let y = 0; y <= 100; y += 5)
            for (const cta of buttons) {
              const keep = [hotspotBox((x / 100) * w, (y / 100) * h), null, cta];
              const side = stampCorner(w, h, right, "br", keep);
              if (side === null) {
                hidden++;
                continue;
              }
              shown++;
              const box = stampBoxAt(w, h, right, "br", side);
              for (const k of keep) if (k !== null) expect(overlap(k, box, STAMP_GAP), JSON.stringify({ fw, fh, pw, ph, x, y, cta, side })).toBe(false);
            }
      }
    // Most places leave a corner free; some (on a narrow picture, a button as wide as half of it on
    // one edge and a hotspot on the other) hide it.
    expect(shown).toBeGreaterThan(hidden);
    expect(hidden).toBeGreaterThan(0);
  });
});

describe("the tour page's height, with or without chapters (card P1)", () => {
  const rule = (selector: string) => {
    const m = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{ ([^}]*) \\}`).exec(PLAYER_CSS);
    if (m === null) throw new Error(`no rule ${selector}`);
    return Object.fromEntries(m[1].split(/;\s*/).filter(Boolean).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]));
  };
  const px = (v: string) => {
    const m = /^(\d+(?:\.\d+)?)px$/.exec(v);
    if (m === null) throw new Error(`not px: ${v}`);
    return Number(m[1]);
  };

  it("the header is as tall without the chapter's name as with it: on its own page its least height holds both lines and the Chapters button, embedded it is a fixed height with the name left out", () => {
    const head = rule(".dp-head");
    const tour = rule(".dp-tour");
    const chapter = rule(".dp-chapter");
    const button = rule(".dp-chapters, .dp-play");
    const lineH = Number(rule(".dp-head-text")["line-height"]);
    const [padY] = head.padding.split(" ").map(px);
    const twoLines = 2 * padY + px(tour["font-size"]) * lineH + px(chapter.margin.split(" ")[0]) + px(chapter["font-size"]) * lineH;
    const withButton = 2 * padY + px(button["min-height"]);
    expect(head["min-height"]).toBe("56px");
    // Both lines (51 px) and the button (52 px) fit in the 56 px the header always takes, so the second line's going changes nothing.
    expect(twoLines).toBeLessThanOrEqual(56);
    expect(withButton).toBeLessThanOrEqual(56);
    // Embedded: the header is EMBED_CHROME.head tall, and the chapter's name was never shown there.
    expect(rule("html.dp-embed .dp-head").height).toBe("var(--dp-head-h)");
    expect(rule("html.dp-embed .dp-chapter").display).toBe("none");
    expect(EMBED_CHROME.head).toBe(40);
  });

  it("the page fills the window with the lines outside the player (the credit line, Back to dashboard, the restricted page's line) inside that height: the player grows into what they leave, never a whole window tall beside them", () => {
    // The page is a column: the player's element and the player grow into the room the other lines leave.
    expect(rule("body")).toMatchObject({ display: "flex", "flex-direction": "column" });
    expect(rule("#player")).toMatchObject({ flex: "1 0 auto", display: "flex", "flex-direction": "column" });
    const shell = rule(".dp");
    expect(shell.flex).toBe("1 0 auto");
    // No least height of a whole window, which put the credit line's 46 px below the window's edge.
    expect(shell["min-height"]).toBeUndefined();
    expect(PLAYER_CSS).not.toMatch(/\n\.dp \{[^}]*min-height: 100d?vh/);
    // The embedded look keeps its own rules, which may shrink (1 1 auto) to the frame exactly.
    expect(rule("html.dp-embed #player")).toMatchObject({ flex: "1 1 auto", "min-height": "0" });
    expect(rule("html.dp-embed .dp")).toMatchObject({ flex: "1 1 auto", "min-height": "0" });
  });

  /** A line's height from its own rule: its top and bottom padding and its line height. */
  const lineOf = (r: Record<string, string>) => {
    const [top, , bottom] = r.padding.split(" ").map(px);
    const lh = /\/(\d+)px/.exec(r.font);
    if (lh === null) throw new Error(`no line height in ${r.font}`);
    return top + Number(lh[1]) + bottom;
  };
  const sharedRule = () => {
    const m = /\.dp-shared \{ ([^}]*) \}/.exec(SHARED_CSS);
    if (m === null) throw new Error("no .dp-shared rule");
    return Object.fromEntries(m[1].split(/;\s*/).filter(Boolean).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]));
  };
  /** --dp-outside as the stylesheet sets it, for the lines a page has. */
  const outsideVar = (lines: { back?: boolean; shared?: boolean; made?: boolean }) => {
    const v = (sel: string, name: string) => px(rule(sel)[name]);
    expect(PLAYER_CSS).toContain("\nbody { --dp-back-h: 0px; --dp-shared-h: 0px; --dp-made-h: 0px; --dp-outside: calc(var(--dp-back-h) + var(--dp-shared-h) + var(--dp-made-h)); }\n");
    const made = lines.made ? (lines.shared ? v("body:has(> .dp-shared + .dp-made)", "--dp-made-h") : v("body:has(> .dp-made)", "--dp-made-h")) : 0;
    return (lines.back ? v("body:has(> .dp-back)", "--dp-back-h") : 0) + (lines.shared ? v("body:has(> .dp-shared)", "--dp-shared-h") : 0) + made;
  };

  it("the heights the stylesheet gives the lines outside the player are those lines' own heights, from their own rules", () => {
    expect(outsideVar({ back: true })).toBe(lineOf(rule(".dp-back")));
    expect(outsideVar({ made: true })).toBe(lineOf(rule(".dp-made")));
    expect(outsideVar({ shared: true })).toBe(lineOf(sharedRule()));
    // Under the shared line the credit line has no top padding.
    expect(rule(".dp-shared + .dp-made")["padding-top"]).toBe("0");
    expect(outsideVar({ shared: true, made: true })).toBe(lineOf(sharedRule()) + lineOf(rule(".dp-made")) - px(rule(".dp-made").padding.split(" ")[0]));
    expect([outsideVar({}), outsideVar({ back: true }), outsideVar({ made: true }), outsideVar({ shared: true, made: true }), outsideVar({ back: true, shared: true, made: true })]).toEqual([0, 34, 46, 82, 116]);
  });

  it("a tour page never scrolls, whatever limits its picture, with or without each line outside the player; without any such line the picture is exactly as large as before", () => {
    const shot = rule(".dp-shot");
    expect(shot["max-height"]).toBe("calc(100dvh - max(168px, 136px + var(--dp-outside, 0px)))");
    expect(shot["max-width"]).toBe("calc(100vw - 32px)");
    // The player's own chrome the 136 stands for: the header's least height, the body's padding, the footer's least height.
    const bodyPad = px(rule(".dp-body").padding);
    expect(px(rule(".dp-head")["min-height"]) + 2 * bodyPad + px(rule(".dp-foot")["min-height"])).toBe(136);
    // On a phone the body's padding is 12 and the picture's width 24 less than the window.
    expect(PLAYER_CSS).toContain("  .dp-body { align-items: flex-start; padding: 12px; }");
    expect(PLAYER_CSS).toContain("  .dp-shot { max-width: calc(100vw - 24px); }");
    const VIEWPORTS: [number, number][] = [[1440, 900], [1280, 720], [390, 844]];
    const PICTURES: [number, number][] = [[1920, 1200], [1280, 800], [1920, 1080], [1280, 720]];
    const LINES = [{}, { made: true }, { back: true }, { back: true, made: true }, { shared: true, made: true }, { back: true, shared: true, made: true }];
    const shrunk: string[] = [];
    for (const [W, H] of VIEWPORTS)
      for (const [pw, ph] of PICTURES)
        for (const lines of LINES) {
          const phone = W <= 640;
          const pad = phone ? 12 : bodyPad;
          const outside = outsideVar(lines);
          const maxW = W - (phone ? 24 : 32);
          const maxH = H - Math.max(168, 136 + outside);
          const k = Math.min(1, maxW / pw, maxH / ph);
          const h = ph * k;
          const page = outside + 56 + 2 * pad + h + 48;
          const at = JSON.stringify({ W, H, pw, ph, lines });
          expect(page, at).toBeLessThanOrEqual(H + 1e-9);
          // Never larger than its own size, nor than the room beside it.
          expect(pw * k, at).toBeLessThanOrEqual(Math.min(pw, maxW) + 1e-9);
          // Before: the window less 168, whatever was outside.
          const before = ph * Math.min(1, maxW / pw, (H - 168) / ph);
          if (outside === 0) expect(h, at).toBe(before);
          else expect(h, at).toBeLessThanOrEqual(before);
          if (before - h > 1e-9) shrunk.push(`${W}x${H} ${pw}x${ph} ${JSON.stringify(lines)}: ${Math.round((before - h) * 10) / 10} px`);
        }
    // Only pictures limited by the window's height shrink, by what the lines need beyond the 32 px the 168 always kept spare.
    expect(shrunk.some((s) => s.startsWith('1440x900 1920x1200 {"made":true}: 14 px'))).toBe(true);
    expect(shrunk.every((s) => !s.startsWith("390x844"))).toBe(true);
  });
});
