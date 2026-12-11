// Plan 14 step 3, rework round 4 item 11, Node only: each base of the flags table against the operator's
// `plan-change clear`. It removes the record (every flag with it) only when Stripe no longer holds the site's schedule;
// otherwise it refuses and the record and its flag stay. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { PLAN_CHANGE_SAID, planChangeCommand } from "../src/node/admin.ts";
import { record } from "./plan-change-world.ts";
import { FLAG, base, type Base } from "./plan-change-down-flags-world.ts";

/** What clear does on each base: "cleared", or the refusal while Stripe still holds the schedule. */
const EXPECTED: Record<Base, "cleared" | "held" | "attached"> = {
  scheduled_stuck_foreign: "held",
  done_stuck_foreign_attached: "attached",
  gone_stuck_foreign_attached: "held",
  scheduled_stuck_undo: "held",
  scheduled_stuck_release: "held",
  scheduling_stuck_unsure: "held",
  done_attached: "attached",
  done_attached_stuck: "attached",
  gone_dropped: "cleared",
  failed_stuck_foreign: "cleared",
  done_stuck_late: "cleared",
};

describe("each base × plan-change clear", () => {
  for (const b of Object.keys(EXPECTED) as Base[]) {
    it(`${b}: ${EXPECTED[b]}`, async () => {
      const s = await base(b);
      s.stripe.failing.clear();
      const lines: string[] = [];
      const code = await planChangeCommand({ kind: "plan-change", action: "clear", workspaceId: s.a.workspaceId }, s.deps, (l) => lines.push(l), { now: () => s.deps.now(), makeStripe: () => s.stripe });
      const r = await record(s, s.a.workspaceId);
      if (EXPECTED[b] === "cleared") {
        expect([code, r]).toEqual([0, null]);
      } else {
        expect(code).toBe(1);
        expect(lines).toEqual([EXPECTED[b] === "held" ? PLAN_CHANGE_SAID.scheduleHeld : PLAN_CHANGE_SAID.attachedHeld]);
        expect(r?.[FLAG[b]]).toBe(1);
      }
    });
  }
});
