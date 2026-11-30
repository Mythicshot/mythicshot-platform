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
import { billingSweep, sweepLines } from "./billing-sweep.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { directSweepLines, sweepDirectWithin, unreadableLine, unreadablePuts } from "./direct-record.ts";
import { noteJobEnded, noteJobRan } from "./job-runs.ts";
import { recordingMailer } from "./mail-record.ts";
import { monitorLines, runMonitor } from "./monitor.ts";
import { directObjectsOf, type Deps } from "./ports.ts";
import { removalSwitchedOn } from "./removal-rules.ts";
import { storageSweep, storageSweepLines } from "./storage-alert.ts";

export type ScheduledOptions = {
  /** BILLING_REMOVAL as the Worker's vars hold it (removalSwitchedOn). */
  removalSetting: unknown;
  /** OPERATOR_MAIL_TO, checked, or null. */
  operatorTo: string | null;
  /** False when billing's own address check refused the settings: the billing sweep is then left out, with its line. */
  billingSweep: boolean;
};

/** The jobs on one meter, each a step of its own that throws what it throws, and the calls made so far. */
export type ScheduledParts = { monitor(): Promise<void>; billing(): Promise<void>; storage(): Promise<void>; direct(): Promise<void>; calls(): number };

/**
 * The most rows of unused upload addresses one scheduled run cleans up, fewer when the budget left is
 * smaller: one removal (one call) per row, plus its read, its claim (and a read back when a row changed
 * meanwhile), its batch, the look for unreadable rows and the two notes of the timer job, so at most 17
 * calls, leaving the audit trim after it its share. Rows not reached wait for the next run.
 */
export const DIRECT_SWEEP_PER_RUN = 10;
/** The calls the clean-up keeps in hand under the budget, as the other sweeps do. */
const CALLS_KEPT = 2;

/**
 * The jobs on ONE call meter, as steps the Worker's scheduled handler runs one after the other
 * (runScheduledSteps, src/cloudflare/entry.ts), each failing on its own: the monitor first, so its
 * share is always there, then the billing sweep, the storage sweep and the upload clean-up with what is left. Every line
 * goes to `log`; a step's own failure is thrown, for the handler to count and say.
 */
export function scheduledParts(deps: Deps, opts: ScheduledOptions, log: (line: string) => void = (l) => console.log(l), error: (line: string) => void = (l) => console.error(l)): ScheduledParts {
  const meter = metered(deps);
  const sent = meter.deps.mail;
  const now = () => meter.deps.now();
  const swept: Deps = sent === undefined ? meter.deps : { ...meter.deps, mail: recordingMailer(sent, meter.deps.db, now) };
  const watched: Deps = sent === undefined ? meter.deps : { ...meter.deps, mail: recordingMailer(sent, meter.deps.db, now, { failures: false }) };
  return {
    async monitor() {
      const s = await runMonitor(watched, { operatorTo: opts.operatorTo, store: "r2", interval: "learned", calls: meter.calls });
      for (const line of monitorLines(s)) log(line);
    },
    async billing() {
      if (!opts.billingSweep) {
        error("billing sweep: a setting cannot be used; nothing was swept");
        return;
      }
      for (const line of sweepLines(await billingSweep(swept, { removal: removalSwitchedOn(opts.removalSetting), calls: meter.calls }))) log(line);
    },
    async storage() {
      for (const line of storageSweepLines(await storageSweep(swept, { calls: meter.calls }))) log(line);
    },
    // The clean-up of unused upload addresses, last, with what the others left: wherever the private
    // store is object storage (the Worker's binding, always), whether or not the Worker can sign, so a
    // signing setting broken later never stops it; on a site whose files are on disk, no call and no
    // line. Noted as the timer job "direct-sweep" (src/job-runs.ts).
    async direct() {
      const d = meter.deps;
      if (directObjectsOf(d) === undefined) return;
      const room = (cost: number) => meter.calls() + cost + CALLS_KEPT <= SUBREQUEST_BUDGET;
      // When it started, the read, the claim and its read back, one row, the batch, the look for
      // unreadable rows, and when it ended.
      if (!room(8)) {
        log("upload clean-up: no calls were left in this run; the next run goes on");
        return;
      }
      await noteJobRan(d, "direct-sweep");
      const s = await sweepDirectWithin(d, (cost) => room(cost + 2), DIRECT_SWEEP_PER_RUN);
      for (const line of directSweepLines(s)) log(line);
      if (s.stoppedEarly) log("upload clean-up: stopped at its share of the call budget; the next run goes on");
      if (room(2)) {
        const bad = unreadableLine(await unreadablePuts(d));
        if (bad !== null) error(bad);
      }
      if (room(1)) await noteJobEnded(d, "direct-sweep");
    },
    calls: () => meter.calls(),
  };
}

/** The jobs on one meter, each failure one fixed line; answers the calls the whole run made. */
export async function scheduledJobs(deps: Deps, opts: ScheduledOptions, log: (line: string) => void = (l) => console.log(l), error: (line: string) => void = (l) => console.error(l)): Promise<{ calls: number; failed: number }> {
  const parts = scheduledParts(deps, opts, log, error);
  let failed = 0;
  for (const [name, run] of [["monitor", parts.monitor], ["billing sweep", parts.billing], ["storage sweep", parts.storage], ["upload clean-up", parts.direct]] as const) {
    try {
      await run();
    } catch {
      failed += 1;
      error(`${name}: the scheduled run stopped on an unexpected error`);
    }
  }
  return { calls: parts.calls(), failed };
}
