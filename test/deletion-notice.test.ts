// The notice to an account when a lot is deleted from it (src/deletion-notice.ts): counted per item a
// member's session or a connected computer's token deletes, mailed to the workspace's owner once the
// deletions of an hour reach max(20, half its items), at most once a day; never with mail off, never
// across workspaces, never for the operator's removal or a clean-up. Both runtimes.
import { describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { readTarget, work } from "../src/account-removal.ts";
import { NOTICE_AT_LEAST, NOTICE_CALLS, noticeDue, pruneItemDeletions, supportContactFrom } from "../src/deletion-notice.ts";
import { scheduledParts } from "../src/scheduled.ts";
import { deletionNoticeMail } from "../src/mail.ts";
import type { Deps } from "../src/ports.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { IMAGE, deleteItem, startItem } from "./media-direct-kit.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2027-01-15T10:00:00Z");

async function setup(opts: { mail?: boolean } = {}) {
  const made = await makeDeps({}, { mail: opts.mail });
  let t = T0;
  const deps: Deps = { ...made.deps, now: () => t };
  return { ...made, deps, at: (ms: number) => void (t = ms), tick: (ms: number) => void (t += ms), now: () => t };
}

let tours = 0;
/** `n` bare tours of a workspace, made straight in the database. */
async function makeTours(deps: Deps, ws: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `tour_${(++tours).toString(16).padStart(24, "0")}`;
    await deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'T', ?, 'draft', ?, ?)", [id, ws, `t-${id.slice(5)}`, T0, T0]);
    ids.push(id);
  }
  return ids;
}

const delTour = (deps: Deps, id: string, auth: { token?: string; headers?: Record<string, string> }) => send(deps, "DELETE", `/api/v1/tours/${id}`, auth);
const rows = async (deps: Deps, ws: string) => (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM item_deletion WHERE workspace_id = ?", [ws]))?.n ?? 0;

describe("the deletion notice", () => {
  it("the threshold is the larger of 20 and half of the items before the deletions", () => {
    expect(NOTICE_AT_LEAST).toBe(20);
    expect(noticeDue(19, 0)).toBe(false);
    expect(noticeDue(20, 0)).toBe(true);
    expect(noticeDue(20, 20)).toBe(true);
    expect(noticeDue(20, 21)).toBe(false);
    expect(noticeDue(50, 50)).toBe(true);
    expect(noticeDue(49, 51)).toBe(false);
  });

  it("20 tours deleted by a connected computer within an hour: one notice to the owner, with its words, and no more that day", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const name = (await m.deps.db.first<{ name: string }>("SELECT name FROM api_token WHERE workspace_id = ?", [a.workspaceId]))!.name;
    const ids = await makeTours(m.deps, a.workspaceId, 30);
    for (const id of ids.slice(0, 19)) {
      expect((await delTour(m.deps, id, { token: a.token })).status).toBe(200);
      m.tick(60_000);
    }
    expect(m.mail.sent).toEqual([]);
    await delTour(m.deps, ids[19], { token: a.token });
    expect(m.mail.sent).toHaveLength(1);
    const mail = m.mail.sent[0];
    expect(mail.to).toBe(a.email);
    expect(mail.subject).toBe("Many items were deleted from your Mythicshot account");
    expect(mail.text).toBe(
      [
        `20 items were deleted from your account between 15 Jan 2027 at 10:00 UTC and 15 Jan 2027 at 10:19 UTC, from the connected computer "${name}".`,
        "",
        "If that was you, nothing needs to be done.",
        "",
        "If it was not: sign in, open Connections and disconnect any computer you do not know.",
        "",
      ].join("\n"),
    );
    // More deletions the same day: no second notice.
    for (const id of ids.slice(20, 30)) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent).toHaveLength(1);
  });

  it("once a day: a second run of deletions a day later is a second notice", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const ids = await makeTours(m.deps, a.workspaceId, 40);
    for (const id of ids.slice(0, 20)) await delTour(m.deps, id, { token: a.token });
    m.tick(23 * HOUR);
    for (const id of ids.slice(20, 40)) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent).toHaveLength(1);
    const more = await makeTours(m.deps, a.workspaceId, 20);
    m.tick(2 * HOUR);
    for (const id of more) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent).toHaveLength(2);
  });

  it("a dashboard sign-in is named as such; images count as items like tours; a large workspace needs half its items", async () => {
    const m = await setup();
    // A session needs a site with an admin (src/sessions.ts).
    await seedAccount(m.deps, { admin: true });
    const a = await seedAccount(m.deps);
    const s = await sessionOf(m.deps, a.userId);
    const ids = await makeTours(m.deps, a.workspaceId, 15);
    const items: string[] = [];
    for (let i = 0; i < 5; i++) items.push((await startItem(m.deps, a.token, IMAGE)).id);
    // Online items, as a finished upload leaves them (the cancel of one still uploading is not counted).
    await m.deps.db.run("UPDATE media SET state = 'online' WHERE workspace_id = ?", [a.workspaceId]);
    for (const id of ids) expect((await delTour(m.deps, id, { headers: s.headers })).status).toBe(200);
    for (const id of items) expect((await deleteItem(m.deps, a.token, id)).status).toBe(204);
    expect(m.mail.sent).toHaveLength(1);
    expect(m.mail.sent[0].text).toContain("from a dashboard sign-in and the connected computer");
    // Another workspace with 100 tours: 20 deleted is not half.
    const b = await seedAccount(m.deps);
    const big = await makeTours(m.deps, b.workspaceId, 100);
    for (const id of big.slice(0, 30)) await delTour(m.deps, id, { token: b.token });
    expect(m.mail.sent).toHaveLength(1);
    // Deleting an item again (cleanup_pending, a retry) never counts it twice.
    expect(await rows(m.deps, a.workspaceId)).toBe(20);
  });

  it("isolation: one workspace's deletions are never counted for, nor mailed to, another", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const b = await seedAccount(m.deps);
    const aIds = await makeTours(m.deps, a.workspaceId, 15);
    const bIds = await makeTours(m.deps, b.workspaceId, 15);
    for (let i = 0; i < 15; i++) {
      await delTour(m.deps, aIds[i], { token: a.token });
      await delTour(m.deps, bIds[i], { token: b.token });
    }
    // 15 each: neither reaches 20, though together they would.
    expect(m.mail.sent).toEqual([]);
    // Another workspace's token cannot delete a tour, and nothing is counted for it.
    const more = await makeTours(m.deps, a.workspaceId, 1);
    expect((await delTour(m.deps, more[0], { token: b.token })).status).toBe(404);
    expect(await rows(m.deps, a.workspaceId)).toBe(15);
    expect(await rows(m.deps, b.workspaceId)).toBe(15);
  });

  it("with mail off nothing is recorded and nothing is sent", async () => {
    const m = await setup({ mail: false });
    const a = await seedAccount(m.deps);
    const ids = await makeTours(m.deps, a.workspaceId, 25);
    for (const id of ids) await delTour(m.deps, id, { token: a.token });
    expect(await rows(m.deps, a.workspaceId)).toBe(0);
    expect(m.mail.sent).toEqual([]);
  });

  it("a mail that fails is one audit row with a fixed word and no address, and is not tried again that day", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const ids = await makeTours(m.deps, a.workspaceId, 25);
    const sendMail = vi.spyOn(m.mail, "send").mockRejectedValue(Object.assign(new Error(`refused ${a.email}`), { reason: "refused" }));
    for (const id of ids) await delTour(m.deps, id, { token: a.token });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const audit = await m.deps.db.all<{ workspace_id: string; detail: string }>("SELECT workspace_id, detail FROM audit WHERE event = 'deletion_notice_not_sent'");
    expect(audit).toEqual([{ workspace_id: a.workspaceId, detail: JSON.stringify({ reason: "refused", count: 20 }) }]);
    expect(JSON.stringify(audit)).not.toContain(a.email);
  });

  it("the operator's removal of the account counts nothing and takes the workspace's rows with it", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const admin = await seedAccount(m.deps, { admin: true });
    const ids = await makeTours(m.deps, a.workspaceId, 10);
    for (const id of ids.slice(0, 3)) await delTour(m.deps, id, { token: a.token });
    expect(await rows(m.deps, a.workspaceId)).toBe(3);
    await m.deps.db.run("INSERT INTO deletion_notice (workspace_id, sent_at) VALUES (?, ?) ON CONFLICT (workspace_id) DO NOTHING", [a.workspaceId, T0]);
    await m.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [a.userId, a.workspaceId, admin.userId, T0]);
    let out = "more";
    for (let i = 0; i < 20 && out !== "deleted"; i++) {
      const t = await readTarget(m.deps, a.userId);
      if (t === null) break;
      out = await work(m.deps, () => 0, t, admin.userId);
    }
    expect(out).toBe("deleted");
    expect(await rows(m.deps, a.workspaceId)).toBe(0);
    expect(await m.deps.db.first("SELECT 1 FROM deletion_notice WHERE workspace_id = ?", [a.workspaceId])).toBeNull();
    expect(m.mail.sent).toEqual([]);
  });

  it("only the two delete routes count an item: no sweep, removal or clean-up calls it", async () => {
    const files = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default" });
    const callers: string[] = [];
    for (const [path, read] of Object.entries(files)) if (path !== "../src/deletion-notice.ts" &&/\bitemDeleted\(deps/.test((await read()) as string)) callers.push(path);
    expect(callers.sort()).toEqual(["../src/media.ts", "../src/tours.ts"]);
    expect(NOTICE_CALLS).toBe(8);
  });

  it("names several computers by their count, the address of Connections when the site has one, and SUPPORT_CONTACT when it is set", () => {
    const mail = deletionNoticeMail("o@example.test", { count: 31, from: T0, until: T0 + 40 * 60_000, sessions: false, computers: ["a", "b"] }, "https://app.example.test");
    expect(mail.text).toContain("31 items were deleted from your account between 15 Jan 2027 at 10:00 UTC and 15 Jan 2027 at 10:40 UTC, from 2 connected computers.");
    expect(mail.text.endsWith("If it was not: sign in, open Connections (https://app.example.test/connections) and disconnect any computer you do not know.\n")).toBe(true);
    const withSupport = deletionNoticeMail("o@example.test", { count: 20, from: T0, until: T0, sessions: true, computers: [] }, null, supportContactFrom(" support@example.com "));
    // The contact last, with no full stop after it, so a URL is never followed by one.
    expect(withSupport.text.endsWith("If it was not: sign in, open Connections and disconnect any computer you do not know, then write to us: support@example.com\n")).toBe(true);
    expect(supportContactFrom("https://help.example.com/x")).toBe("https://help.example.com/x");
    for (const bad of ["", "not an address", "http://help.example.com", "a@b c", "javascript:alert(1)"]) expect(supportContactFrom(bad), bad).toBeNull();
  });

  it("the site's SUPPORT_CONTACT ends the notice with who to write to", async () => {
    const m = await setup();
    m.deps.config = { ...m.deps.config, supportContact: "support@example.com" };
    const a = await seedAccount(m.deps);
    for (const id of await makeTours(m.deps, a.workspaceId, 20)) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent[0].text).toContain(", then write to us: support@example.com\n");
  });

  it("a notice that cannot go is claimed for the day first: 500 deletes past the site's cap are one audit row, not hundreds", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    // The site's cap of notices this hour is used up.
    await m.deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES ('deletion_mail_site', 'site', ?, 30)", [T0 - (T0 % HOUR)]);
    for (const id of await makeTours(m.deps, a.workspaceId, 500)) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent).toEqual([]);
    const audit = await m.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'deletion_notice_not_sent'");
    expect(audit.map((x) => JSON.parse(x.detail).reason)).toEqual(["limit_site"]);
  }, 300_000);

  it("a full site cap never burns a workspace's notice: the claim is given back, one audit row in the cap's window, and the notice goes once the cap has room", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    await m.deps.db.run("INSERT INTO rate_counter (bucket, key, window_start, count) VALUES ('deletion_mail_site', 'site', ?, 30)", [T0 - (T0 % HOUR)]);
    const ids = await makeTours(m.deps, a.workspaceId, 60);
    // 60 items: due at the 30th (half of them).
    for (const id of ids.slice(0, 32)) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent).toEqual([]);
    expect(await m.deps.db.first("SELECT 1 FROM deletion_notice WHERE workspace_id = ?", [a.workspaceId])).toBeNull();
    expect((await m.deps.db.all("SELECT 1 FROM audit WHERE event = 'deletion_notice_not_sent'")).length).toBe(1);
    // The next hour the cap has room: the next delete (the hour's deletions still past the threshold) sends it.
    m.at(T0 - (T0 % HOUR) + HOUR + 60_000);
    for (const id of ids.slice(32, 53)) await delTour(m.deps, id, { token: a.token });
    expect(m.mail.sent).toHaveLength(1);
    expect((await m.deps.db.all("SELECT 1 FROM audit WHERE event = 'deletion_notice_not_sent'")).length).toBe(1);
  });

  it("the prune says how many rows it removed", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    await m.deps.db.run("INSERT INTO item_deletion (workspace_id, at, kind, item_id, by_token) VALUES (?, ?, 'tour', 'tour_x', NULL), (?, ?, 'tour', 'tour_y', NULL)", [a.workspaceId, T0 - 2 * 24 * HOUR, a.workspaceId, T0 - 3 * 24 * HOUR]);
    expect(await pruneItemDeletions(m.deps)).toBe(2);
    expect(await pruneItemDeletions(m.deps)).toBe(0);
  });

  it("an item is counted once: two DELETEs of it at the same moment, and a cancelled upload not at all", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const online = (await startItem(m.deps, a.token, IMAGE)).id;
    await m.deps.db.run("UPDATE media SET state = 'online' WHERE id = ?", [online]);
    await Promise.all([deleteItem(m.deps, a.token, online), deleteItem(m.deps, a.token, online)]);
    expect(await rows(m.deps, a.workspaceId)).toBe(1);
    const uploading = (await startItem(m.deps, a.token, IMAGE)).id;
    expect((await deleteItem(m.deps, a.token, uploading)).status).toBe(204);
    expect(await rows(m.deps, a.workspaceId)).toBe(1);
  });

  it("the scheduled storage step removes the rows older than a day, of every workspace", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const b = await seedAccount(m.deps);
    await m.deps.db.run("INSERT INTO item_deletion (workspace_id, at, kind, item_id, by_token) VALUES (?, ?, 'tour', 'tour_a', NULL), (?, ?, 'tour', 'tour_b', NULL), (?, ?, 'tour', 'tour_c', NULL)", [a.workspaceId, T0 - 2 * 24 * HOUR, b.workspaceId, T0 - 25 * HOUR, b.workspaceId, T0 - HOUR]);
    await scheduledParts(m.deps, { removalSetting: undefined, operatorTo: null, billingSweep: false }, () => {}, () => {}).storage();
    expect(await m.deps.db.all("SELECT item_id FROM item_deletion ORDER BY item_id")).toEqual([{ item_id: "tour_c" }]);
  });
});
