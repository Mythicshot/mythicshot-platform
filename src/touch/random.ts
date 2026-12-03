// The touch-up engine's random generator: a 32-bit counter hashed into an output (the
// "mulberry32" construction), integer only, so the Rust port gives the same numbers. See
// src/touch/SPEC.md, "The generator".
import { DRAW_CENTRE, RNG_INCREMENT, SEED_W, SEED_X, SEED_Y } from "./constants.ts";

/** A generator; `state` is an unsigned 32-bit integer. */
export interface Random {
  state: number;
}

/** A generator seeded from a patch's left edge, top edge, width and height (all non-negative integers). */
export function seeded(x: number, y: number, w: number, h: number): Random {
  return { state: (Math.imul(x, SEED_X) ^ Math.imul(y, SEED_Y) ^ Math.imul(w, SEED_W) ^ h) >>> 0 };
}

/** The next output, an unsigned 32-bit integer. */
export function nextU32(r: Random): number {
  r.state = (r.state + RNG_INCREMENT) >>> 0;
  let t = r.state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
  return (t ^ (t >>> 14)) >>> 0;
}

/** One near-normal draw: the four bytes of the next output summed, minus DRAW_CENTRE (-510..510). */
export function nextDraw(r: Random): number {
  const u = nextU32(r);
  return (u & 255) + ((u >>> 8) & 255) + ((u >>> 16) & 255) + (u >>> 24) - DRAW_CENTRE;
}
