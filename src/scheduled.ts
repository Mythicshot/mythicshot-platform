// The Worker's scheduled jobs in one invocation (src/cloudflare/entry.ts calls it): the monitor,
// the billing sweep, the storage sweep and the clean-up of unused upload addresses
// (src/direct-record.ts, Plan 7a), on ONE call meter, so the whole invocation stays within
// SUBREQUEST_BUDGET (src/budget.ts) and under the Free plan's 50 subrequests. The monitor runs
// first, so its share is always there: the sweeps take what is left, and a sweep cut off by the
// budget goes on at the next invocation, as before. Each job runs whatever the one before it did:
// one that throws is one fixed line, and the next still runs. With a mailer, every send of the run is
// recorded for the monitor's outgoing-mail check (src/mail-record.ts), the record's write counted on
// the same meter: the sweeps' mails as the site's mail, the monitor's own as proof that mail works
// when they go and never against it. A request's mail on the Worker is not recorded: its call
// budget stays as it was. No platform API.
//
// The tick (src/tick.ts, Plan 7c) runs these parts one job at a time on the Worker: each part takes a
// dry run for a trial run, answers its summary for the run's record, and with `spent` counts the
// tick's own calls before it against the same budget.
import { billingSweep, sweepLines, type SweepSummary } from "./billing-sweep.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { directSweepLines, dueDirect, resolveUnreadable, sweepDirectWithin, unreadableLine, type DirectSweep } from "./direct-record.ts";
import { noteJobEnded, noteJobRan } from "./job-runs.ts";
import { recordingMailer } from "./mail-record.ts";
import { monitorLines, runMonitor, type MonitorSummary } from "./monitor.ts";
import { directObjectsOf, type Deps } from "./ports.ts";
import { removalSwitchedOn } from "./removal-rules.ts";
import { storageSweep, storageSweepLines, type StorageSweepSummary } from "./storage-alert.ts";
import { mediaHousekeeping } from "./media.ts";
import { replacedHousekeeping } from "./replace.ts";
import { publishedHousekeeping } from "./go-back.ts";
import { tourDeletionHousekeeping } from "./tours.ts";
import { pruneItemDeletions } from "./deletion-notice.ts";

export type ScheduledOptions = {
  /** BILLING_REMOVAL as the Worker's vars hold it (removalSwitchedOn). */
  removalSetting: unknown;
  /** OPERATOR_MAIL_TO, checked, or null. */
  operatorTo: string | null;
  /** False when billing's own address check refused the settings: the billing sweep is then left out, with its line. */
  billingSweep: boolean;
  /** The calls the invocation made before these parts (the tick's own), counted against the same budget. Absent: none. */
  spent?: () => number;
};

/** What the upload clean-up did: its counts, whether it stopped at its budget, and in a dry run what is due. */
export type DirectRun = DirectSweep & { stoppedEarly: boolean; due: { firstPass: number; secondPass: number; landed: number } | null };

/** A part's own option: a dry run (a trial run of the tick) changes nothing and counts what it would do. */
export type PartOptions = { dryRun?: boolean };

/**
 * The jobs on one meter, each a step of its own that throws what it throws and answers its summary
 * (null for a billing sweep left out, or an upload clean-up with nothing to do on this site), and the
 * calls made so far.
 */
export type ScheduledParts = {
  monitor(): Promise<MonitorSummary>;
  billing(o?: PartOptions): Promise<SweepSummary | null>;
  storage(o?: PartOptions): Promise<StorageSweepSummary>;
  direct(o?: PartOptions): Promise<DirectRun | null>;
  calls(): number;
};

/**
 * The most rows of unused upload addresses one scheduled run cleans up, fewer when the budget left is
 * smaller: one removal (one call) per row, plus its read, its claim, its batch, the look for unreadable
 * rows and their one batch, and the two notes of the timer job, so at most 17
 * calls, leaving the audit trim after it its share. Rows not reached wait for the next run.
 */
export const DIRECT_SWEEP_PER_RUN = 10;
/** The calls the clean-up keeps in hand under the budget, as the other sweeps do. */
const CALLS_KEPT = 2;
/**
 * The calls the shared items' clean-up in the storage step leaves for the upload clean-up that runs
 * after it on a site with object storage: its whole share (DIRECT_SWEEP_PER_RUN rows and its 7 other
 * calls), so that one always runs as before.
 */
const DIRECT_RESERVE = DIRECT_SWEEP_PER_RUN + 7;
/** The call the storage step keeps for the prune of the deletion notice's rows (src/deletion-notice.ts). */
const PRUNE_CALLS = 1;

/**
 * The jobs on ONE call meter, as steps the Worker's scheduled handler runs one after the other
 * (runScheduledSteps, src/cloudflare/entry.ts), each failing on its own: the monitor first, so its
 * share is always there, then the billing sweep, the storage sweep and the upload clean-up with what is left. Every line
 * goes to `log`; a step's own failure is thrown, for the handler to count and say.
 */
export function scheduledParts(deps: Deps, opts: ScheduledOptions, log: (line: string) => void = (l) => console.log(l), error: (line: string) => void = (l) => console.error(l)): ScheduledParts {
  const meter = metered(deps);
  // Every budget check sees the invocation's calls before these parts too.
  const used = () => meter.calls() + (opts.spent?.() ?? 0);
  const sent = meter.deps.mail;
  const now = () => meter.deps.now();
  const swept: Deps = sent === undefined ? meter.deps : { ...meter.deps, mail: recordingMailer(sent, meter.deps.db, now) };
  const watched: Deps = sent === undefined ? meter.deps : { ...meter.deps, mail: recordingMailer(sent, meter.deps.db, now, { failures: false }) };
  return {
    async monitor() {
      const s = await runMonitor(watched, { operatorTo: opts.operatorTo, store: "r2", interval: "learned", billingRemoval: removalSwitchedOn(opts.removalSetting), calls: used });
      for (const line of monitorLines(s)) log(line);
      return s;
    },
    async billing(o = {}) {
      if (!opts.billingSweep) {
        error("billing sweep: a setting cannot be used; nothing was swept");
        return null;
      }
      const s = await billingSweep(swept, { removal: removalSwitchedOn(opts.removalSetting), calls: used, ...(o.dryRun === true ? { dryRun: true } : {}) });
      for (const line of sweepLines(s)) log(line);
      return s;
    },
    async storage(o = {}) {
      const s = await storageSweep(swept, { calls: used, ...(o.dryRun === true ? { dryRun: true } : {}) });
      for (const line of storageSweepLines(s)) log(line);
      // The shared items' share of the pass (src/media.ts): abandoned replaces and the files a replace
      // swapped out, with what the budget leaves, on every site whether or not it can mail. Never a dry
      // run's, never a line of its own, and a failure never fails the storage sweep.
      // The upload clean-up runs after it in the same invocation: its calls are kept in hand here.
      if (o.dryRun !== true) {
        // The upload clean-up's share, and the prune of the deletion notice's rows (one call of its own, last).
        const reserved = (directObjectsOf(meter.deps) === undefined ? 0 : DIRECT_RESERVE) + PRUNE_CALLS;
        try {
          await mediaHousekeeping(meter.deps, (cost) => used() + cost + CALLS_KEPT + reserved <= SUBREQUEST_BUDGET);
        } catch {
          error("storage sweep: the shared items' clean-up could not run; the next run tries again");
        }
        // And the tours' replaced pictures of every workspace (src/replace.ts), a few workspaces a pass: among
        // them the files the web editor was storing when its request was cut off. It never throws.
        await replacedHousekeeping(meter.deps, (cost) => used() + cost + CALLS_KEPT + reserved <= SUBREQUEST_BUDGET);
        // The published files' share (src/kept.ts): kept previous versions past their 30 days and retired
        // files past their grace, of workspaces that make no request; with what the budget leaves.
        try {
          await publishedHousekeeping(meter.deps, (cost) => used() + cost + CALLS_KEPT + reserved <= SUBREQUEST_BUDGET);
        } catch {
          error("storage sweep: the published files' clean-up could not run; the next run tries again");
        }
        // Tour deletions their client left unfinished: only files whose rows the member's own delete
        // already removed, so nothing of a decision is taken here; it never throws. An account removal
        // an admin started and left is never gone on with by a timer (its route's guards, Stripe's step
        // and its undo are the admin's): the kept-past-time check reports it instead.
        await tourDeletionHousekeeping(meter.deps, (cost) => used() + cost + CALLS_KEPT + reserved <= SUBREQUEST_BUDGET);
        // The deletion notice's rows older than a day, of every workspace, a page a run (src/deletion-notice.ts).
        if (used() + PRUNE_CALLS + CALLS_KEPT + reserved - PRUNE_CALLS <= SUBREQUEST_BUDGET) await pruneItemDeletions(meter.deps);
      }
      return s;
    },
    // The clean-up of unused upload addresses, last, with what the others left: wherever the private
    // store is object storage (the Worker's binding, always), whether or not the Worker can sign, so a
    // signing setting broken later never stops it; on a site whose files are on disk, no call and no
    // line. Noted as the timer job "direct-sweep" (src/job-runs.ts).
    async direct(o = {}) {
      const d = meter.deps;
      if (directObjectsOf(d) === undefined) return null;
      // A dry run: what is due, counted in one call; nothing is claimed, removed or noted.
      if (o.dryRun === true) {
        const due = await dueDirect(d);
        for (const line of directSweepLines({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0, more: false }, due)) log(line);
        return { looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0, more: false, stoppedEarly: false, due };
      }
      const room = (cost: number) => used() + cost + CALLS_KEPT <= SUBREQUEST_BUDGET;
      // When it started, the read, the claim, one row, the batch, the look for unreadable rows and
      // their batch, and when it ended.
      if (!room(8)) {
        log("upload clean-up: no calls were left in this run; the next run goes on");
        return { looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0, more: true, stoppedEarly: true, due: null };
      }
      await noteJobRan(d, "direct-sweep");
      const s = await sweepDirectWithin(d, (cost) => room(cost + 2), DIRECT_SWEEP_PER_RUN);
      for (const line of directSweepLines(s)) log(line);
      if (s.stoppedEarly) log("upload clean-up: stopped at its share of the call budget; the next run goes on");
      if (room(2)) {
        const bad = unreadableLine(await resolveUnreadable(d));
        if (bad !== null) error(bad);
      }
      if (room(1)) await noteJobEnded(d, "direct-sweep");
      return { ...s, due: null };
    },
    calls: () => meter.calls(),
  };
}
