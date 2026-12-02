// The scheduled continuation of work a client or an admin left unfinished (src/tours.ts,
// src/account-removal.ts, run by the storage step of src/scheduled.ts): a tour deletion whose files
// wait for a DELETE nobody sends again, and an account removal an admin started and left. Without it
// the kept-past-time check would mail about a state the code itself causes. Both runtimes.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { ABANDONED_REMOVAL_MS, removalHousekeeping } from "../src/account-removal.ts";
import { metered } from "../src/budget.ts";
import { ABANDONED_DELETION_MS, tourDeletionHousekeeping } from "../src/tours.ts";
import type { Deps } from "../src/ports.ts";

const T0 = Date.parse("2027-01-15T10:00:00Z");

async function setup() {
  const made = await makeDeps({});
  let t = T0;
  const deps: Deps = { ...made.deps, now: () => t };
  return { ...made, deps, tick: (ms: number) => void (t += ms) };
}

describe("the scheduled continuation of unfinished deletions", () => {
  it("a tour deletion left by its client is finished once it is older than an hour, within the room given", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const tour = "tour_" + "1".repeat(24);
    const keys = ["u/up_" + "2".repeat(24) + "/step-001.png", "u/up_" + "2".repeat(24) + "/step-002.png"];
    for (const k of keys) await m.deps.drafts.put(k, new Uint8Array([1]), { contentType: "image/png" });
    await m.deps.db.run("INSERT INTO tour_deletion (tour_id, workspace_id, total, created_at) VALUES (?, ?, 2, ?)", [tour, a.workspaceId, T0]);
    for (const k of keys) await m.deps.db.run("INSERT INTO deleted_object (tour_id, store, image_key) VALUES (?, 'drafts', ?)", [tour, k]);
    // Too young: left to its client.
    expect(await tourDeletionHousekeeping(m.deps, () => true)).toBe(0);
    m.tick(ABANDONED_DELETION_MS + 1);
    // No room: nothing.
    expect(await tourDeletionHousekeeping(m.deps, (cost) => cost <= 1)).toBe(0);
    const meter = metered(m.deps);
    expect(await tourDeletionHousekeeping(meter.deps, () => true)).toBe(1);
    expect(meter.calls()).toBeLessThanOrEqual(7);
    expect(await m.draftKeys()).toEqual([]);
    expect(await m.deps.db.first("SELECT 1 FROM tour_deletion WHERE tour_id = ?", [tour])).toBeNull();
  });

  it("an account removal an admin started and left is gone on with in the admin's name; the sweep's own and a stopped one are not", async () => {
    const m = await setup();
    const admin = await seedAccount(m.deps, { admin: true });
    const a = await seedAccount(m.deps);
    await m.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [a.userId, a.workspaceId, admin.userId, T0]);
    expect(await removalHousekeeping(m.deps, () => 0)).toBeNull();
    m.tick(ABANDONED_REMOVAL_MS + 1);
    let out: string | null = "more";
    for (let i = 0; i < 10 && out === "more"; i++) {
      const meter = metered(m.deps);
      out = await removalHousekeeping(meter.deps, meter.calls);
      expect(meter.calls()).toBeLessThanOrEqual(40);
    }
    expect(out).toBe("deleted");
    expect(await m.deps.db.first("SELECT 1 FROM workspace WHERE id = ?", [a.workspaceId])).toBeNull();
    // The billing sweep's removal goes on in the sweep; a stopped one waits for the admin.
    const b = await seedAccount(m.deps);
    await m.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [b.userId]);
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at, stopped_at) VALUES (?, ?, ?, 0, ?, ?)", [b.userId, b.workspaceId, admin.userId, T0, T0]);
    expect(await removalHousekeeping(m.deps, () => 0)).toBeNull();
    expect(await m.deps.db.first("SELECT 1 FROM workspace WHERE id = ?", [b.workspaceId])).not.toBeNull();
  });

  it("the scheduled storage step runs both", async () => {
    const files = import.meta.glob("../src/scheduled.ts", { query: "?raw", import: "default" });
    const text = (await files["../src/scheduled.ts"]()) as string;
    expect(text).toContain("await tourDeletionHousekeeping(meter.deps");
    expect(text).toContain("await removalHousekeeping(meter.deps");
  });
});
