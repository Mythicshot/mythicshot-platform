// Plan 14 step 3, rework rounds 3 and 4, on both targets: a flag that needs a person or a retry (stuck, attached) or that
// the card says (dropped) survives every later write of the record and the weekly clearing, unless that writer is the
// one meant to end it. Table-driven: for each record (a state with one flag) and each writer, the expected end. The
// operator's clear is in test/node-plan-change-down-flags.test.ts (Node only). Fake Stripe only.
import { describe, expect, it } from "vitest";
import { record } from "./plan-change-world.ts";
import { ENDS, FLAG, WRITERS, base, write, type Base } from "./plan-change-down-flags-world.ts";

describe("a flag that needs a person or a retry, or that the card says, survives every later write unless that writer ends it", () => {
  for (const b of Object.keys(FLAG) as Base[]) {
    for (const w of WRITERS) {
      const ends = ENDS[b]?.includes(w) === true;
      it(`${b} × ${w}: ${FLAG[b]} ${ends ? "ended" : "kept"}`, async () => {
        const s = await base(b);
        await write(s, w);
        const r = await record(s, s.a.workspaceId);
        if (ends) expect(r === null || r[FLAG[b]] === undefined, JSON.stringify(r)).toBe(true);
        else expect(r?.[FLAG[b]], JSON.stringify(r)).toBe(1);
      });
    }
  }
});
