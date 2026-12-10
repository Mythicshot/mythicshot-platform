// The order walk's eight files together walk every path the one file did (0.1.119): each state in exactly one group, and
// the paths of all groups, counted from the sequences the walk makes, are 15,960 at depth 2 with the three gaps.
import { describe, expect, it } from "vitest";
import { DEPTH, STATES, STATE_GROUPS, pathsOfState } from "./order-walk.ts";

describe("the order walk's split", () => {
  it("names every state exactly once across its eight groups", () => {
    const all = STATE_GROUPS.flat();
    expect(STATE_GROUPS).toHaveLength(8);
    expect([...all].sort()).toEqual([...STATES].sort());
    expect(new Set(all).size).toBe(all.length);
  });

  it("walks 15,960 paths in all at depth 2 (840 a state: 210 lanes, then 210 again for each of the three gaps)", () => {
    expect(pathsOfState(2)).toBe(840);
    const total = STATE_GROUPS.reduce((n, g) => n + g.length * pathsOfState(2), 0);
    expect(total).toBe(15_960);
    if (DEPTH === 2) expect(STATES.length * pathsOfState(DEPTH)).toBe(15_960);
  });
});
