// The Worker's scheduled jobs in one invocation (src/cloudflare/entry.ts calls it): the monitor,
// the billing sweep and the storage sweep, on ONE call meter, so the whole invocation stays within
// SUBREQUEST_BUDGET (src/budget.ts) and under the Free plan's 50 subrequests. The monitor runs
// first, so its share is always there: the sweeps take what is left, and a sweep cut off by the
// budget goes on at the next invocation, as before. Each job runs whatever the one before it did:
// one that throws is one fixed line, and the next still runs. With a mailer, every send of the run is
// recorded for the monitor's outgoing-mail check (src/mail-record.ts), the record's write counted on
// the same meter: the sweeps' mails as the site's mail, the monitor's own as proof that mail works
// when they go and never against it. A request's mail on the Worker is not recorded: its call
// budget stays as it was. No platform API.
import { billingSweep, sweepLines } from "./billing-sweep.ts";
import { metered } from "./budget.ts";
import { recordingMailer } from "./mail-record.ts";
import { monitorLines, runMonitor } from "./monitor.ts";
import type { Deps } from "./ports.ts";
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

/** Runs the three jobs on one meter; answers the calls the whole invocation made. Every line goes to `log`, a failure to `error`. */
export async function scheduledJobs(deps: Deps, opts: ScheduledOptions, log: (line: string) => void = (l) => console.log(l), error: (line: string) => void = (l) => console.error(l)): Promise<{ calls: number }> {
  const meter = metered(deps);
  const sent = meter.deps.mail;
  const now = () => meter.deps.now();
  const swept: Deps = sent === undefined ? meter.deps : { ...meter.deps, mail: recordingMailer(sent, meter.deps.db, now) };
  const watched: Deps = sent === undefined ? meter.deps : { ...meter.deps, mail: recordingMailer(sent, meter.deps.db, now, { failures: false }) };
  try {
    const s = await runMonitor(watched, { operatorTo: opts.operatorTo, store: "r2", interval: "learned", calls: meter.calls });
    for (const line of monitorLines(s)) log(line);
  } catch {
    error("monitor: the scheduled run stopped on an unexpected error");
  }
  if (opts.billingSweep) {
    try {
      for (const line of sweepLines(await billingSweep(swept, { removal: removalSwitchedOn(opts.removalSetting), calls: meter.calls }))) log(line);
    } catch {
      error("billing sweep: the scheduled run stopped on an unexpected error");
    }
  } else {
    error("billing sweep: a setting cannot be used; nothing was swept");
  }
  try {
    for (const line of storageSweepLines(await storageSweep(swept, { calls: meter.calls }))) log(line);
  } catch {
    error("storage sweep: the scheduled run stopped on an unexpected error");
  }
  return { calls: meter.calls() };
}
