// The Admin page's "Scheduled jobs" card (Plan 7c), as in its approved mockup: the jobs the service
// runs by the clock (GET /api/v1/admin/jobs), each with what it does, how often it runs, its last run
// and what that run did (counts only), and its next run; a tag in the title and a one-sentence note
// for a job that is late, failed or paused; the Change dialog (On or Off, How often, At, and Trial run,
// Run now and Past runs); and a job's past runs in a row under it.
//
// Times are stored in UTC and shown in the viewer's own time zone, which the intro names as the
// browser reports it. "At" offers the 96 quarter hours of the viewer's day and sends the UTC minute
// of the day each one is now (so a daily job moves by an hour when the clocks change, as Plan 7c
// decided). The Monitor has no switch (the server refuses it off too) and no Trial run; a job
// without a time of day has no At.
//
// Run now and Trial run are queued by the server for the next tick (src/jobs-api.ts): the page says
// so, and the list is read again. Nothing is asked of the routes before the session says admin, and
// on a site whose database does not have the schedule yet the card stays hidden. Every text is set
// with textContent; a job's name goes into a path only when it is one of the five, and escaped.
//
// This module gives the card's markup, its dialog's markup, its words (lines of the page script's
// one TEXT object) and its functions, which src/dash/admin.ts puts into the Admin page and its script.

/** The card, inside the Admin page's admin section. */
export const JOBS_CARD_HTML = `    <div class="card" id="jobs" hidden>
      <h2 class="card-title" id="h-jobs" tabindex="-1">Scheduled jobs<span id="jobs-tags"></span></h2>
      <p class="sub"><span>What the service does by itself, and when. Times are in your time zone.</span> <span class="zone" id="jobs-zone"></span></p>
      <div id="jobs-start" hidden>
        <p class="sub">The scheduled jobs are not started yet. Until you start them, your existing cron lines keep running each job.</p>
        <button type="button" class="btn sm" id="jobs-start-go">Start scheduled jobs</button>
      </div>
      <div id="jobs-notes"></div>
      <p class="message" id="jobs-message" role="status" aria-live="polite" hidden></p>
      <table class="jobs" id="jobs-table">
        <thead><tr><th scope="col">Job</th><th scope="col">Runs</th><th scope="col">Last run</th><th scope="col">Next run</th><th scope="col"><span class="vh">Actions</span></th></tr></thead>
        <tbody id="jobs-rows"></tbody>
      </table>
      <p class="hint">Every change made here is written to the audit record, with who made it.</p>
    </div>
`;

/** The Change dialog, beside the page's other questions. */
export const JOBS_DIALOG_HTML = `  <div class="backdrop" id="job-dialog" hidden>
    <div class="dialog" id="job-box" role="dialog" aria-modal="true" aria-labelledby="job-title" aria-describedby="job-what">
      <h2 id="job-title" tabindex="-1"></h2>
      <p class="sub" id="job-what"></p>
      <div id="job-switch">
        <label class="sw" for="job-on"><input type="checkbox" role="switch" id="job-on"><i></i><span id="job-on-word"></span></label>
        <p class="hint" id="job-off-hint"></p>
      </div>
      <div class="row2">
        <div><label for="job-often">How often</label><select class="field" id="job-often"></select></div>
        <div id="job-at-box"><label for="job-at">At</label><select class="field" id="job-at"></select></div>
      </div>
      <p class="hint" id="job-at-hint">Jobs start on the quarter hour, so a time is one of :00, :15, :30 or :45.</p>
      <hr class="sep">
      <p class="field-label">Try it</p>
      <div class="two left"><button type="button" class="btn sm quiet" id="job-trial">Trial run</button><button type="button" class="btn sm quiet" id="job-run">Run now</button><button type="button" class="btn sm quiet" id="job-past">Past runs</button></div>
      <p class="hint" id="job-trial-hint">A trial run shows what the job would do and changes nothing.</p>
      <p class="message" id="job-message" role="status" aria-live="polite" hidden></p>
      <div class="two">
        <button type="button" class="btn quiet" id="job-cancel">Cancel</button>
        <button type="button" class="btn" id="job-save">Save</button>
      </div>
    </div>
  </div>
`;

/**
 * The card's words, as lines of the page script's TEXT object. The mockup's own, and (marked in
 * test/dash-admin.test.ts) the sentences the mockup has no example of, which are proposed wording.
 */
export const JOBS_TEXT = `    jobMonitor: "Monitor",
    jobBilling: "Billing sweep",
    jobStorage: "Storage sweep",
    jobTrim: "Audit trim",
    jobDirect: "Upload clean-up",
    theMonitor: "The monitor",
    theBilling: "The billing sweep",
    theStorage: "The storage sweep",
    theTrim: "The audit trim",
    theDirect: "The upload clean-up",
    whatMonitor: "Checks the service and mails you when something is wrong",
    whatBilling: "Warnings and removals after a subscription ends",
    whatStorage: "Mails a workspace when its storage is nearly full",
    whatTrim: "Removes audit records past their keeping time",
    whatDirect: "Removes parts of uploads that were never finished",
    offBilling: "While it is off, no warnings go out and nothing is removed.",
    offStorage: "While it is off, no low storage mails go out.",
    offTrim: "While it is off, old audit records are not removed.",
    offDirect: "While it is off, unfinished parts of uploads are not removed.",
    pausedBilling: ", so no warnings go out and nothing is removed.",
    pausedStorage: ", so no low storage mails go out.",
    pausedTrim: ", so old audit records are not being removed.",
    pausedDirect: ", so unfinished parts of uploads are not being removed.",
    allRunning: "All running",
    late: " late",
    failed: " failed",
    paused: " paused",
    lateMiddle: " should have run at ",
    lateEnd: " and has not. It is tried again every 15 minutes. If it stays late, the next monitor mail says so.",
    failedMiddle: " stopped with an error at ",
    failedAgain: ". It runs again ",
    failedEnd: ", or you can run it now.",
    tomorrowWord: "tomorrow",
    atWord: "at ",
    isPaused: " is paused",
    pausedEnd: " The monitor mail reminds you once a week while a job is paused.",
    everyFifteen: "Every 15 minutes",
    everyThirty: "Every 30 minutes",
    everyHour: "Every hour",
    everyThree: "Every 3 hours",
    everySix: "Every 6 hours",
    everyTwelve: "Every 12 hours",
    everyDay: "Every day",
    dayAt: " at ",
    fromTime: " from ",
    pausedTag: "Paused",
    sinceBefore: "Since ",
    byMiddle: ", by ",
    failedTag: "Failed",
    lateBy: "Late by ",
    runningTag: "Running",
    trialTag: "Trial run",
    minuteAgo: "1 minute ago",
    minutesAgo: " minutes ago",
    inMinute: "In 1 minute",
    inBefore: "In ",
    inAfter: " minutes",
    spanOneMinute: "1 minute",
    minutesWord: " minutes",
    oneHour: "1 hour",
    hoursWord: " hours",
    today: "Today, ",
    yesterday: "Yesterday, ",
    tomorrow: "Tomorrow, ",
    comma: ", ",
    tryingAgainIn: "Trying again in ",
    notWhilePaused: "Not while paused",
    runningNow: "Running now",
    change: "Change",
    turnOn: "Turn on",
    runNow: "Run now",
    hidePast: "Hide past runs",
    noRuns: "No runs yet.",
    on: "On",
    off: "Off",
    asking: "Asking…",
    queuedRunBefore: "Run now is queued: it starts at the next tick, ",
    queuedTrialBefore: "The trial run is queued: it runs at the next tick, ",
    queuedEnd: ", within 15 minutes. Its result shows under Past runs.",
    allChecksPassed: "All checks passed",
    checkFailed: "1 check failed",
    checksFailed: " checks failed",
    checkWarns: "1 check needs a look",
    checksWarn: " checks need a look",
    alreadyRunning: "Already running",
    nothingToDo: "Nothing to do",
    warningSent: "1 warning sent",
    warningsSent: " warnings sent",
    nothingRemoved: ", nothing removed",
    filesRemoved: "1 workspace's files removed",
    filesRemovedMany: " workspaces' files removed",
    billingOff: "Billing is off",
    runMailOff: "Mail is off",
    wouldWarn: "Would send 1 warning",
    wouldWarnMany: " warnings would be sent",
    wouldRemoveOne: "1 workspace's files would be removed",
    wouldRemoveMany: " workspaces' files would be removed",
    mailSent: "1 mail sent",
    mailsSent: " mails sent",
    wouldMail: "Would send 1 mail",
    wouldMails: " mails would be sent",
    recordRemoved: "1 record removed",
    recordsRemoved: " records removed",
    wouldRecord: "Would remove 1 record",
    wouldRecords: " records would be removed",
    trimOff: "Off in the settings, so nothing was removed",
    trimRefused: "Stopped by a safety limit; see the audit-trim lines in the log",
    partRemoved: "1 part removed",
    partsRemoved: " parts removed",
    wouldPart: "Would remove 1 part",
    wouldParts: " parts would be removed",
    notSentWarnOne: "1 warning not sent, tried again next time",
    notSentWarnMany: " warnings not sent, tried again next time",
    waitWarnOne: "1 warning waits for the next run",
    waitWarnMany: " warnings wait for the next run",
    removalStartedOne: "1 removal started",
    removalStartedMany: " removals started",
    inProgressOne: "1 removal still in progress",
    inProgressMany: " removals still in progress",
    stoppedOne: "1 removal stopped for you to look at",
    stoppedMany: " removals stopped for you to look at",
    removalOffOne: "1 removal waits: removal is switched off",
    removalOffMany: " removals wait: removal is switched off",
    warnUnconfirmedOne: "1 warning never confirmed",
    warnUnconfirmedMany: " warnings never confirmed",
    heldOne: "1 removal held back",
    heldMany: " removals held back",
    cappedOne: "1 left over this run's cap",
    cappedMany: " left over this run's cap",
    mailNotSentOne: "1 mail not sent, tried again next time",
    mailNotSentMany: " mails not sent, tried again next time",
    mailWaitOne: "1 mail waits for the next run",
    mailWaitMany: " mails wait for the next run",
    unconfirmedOne: "1 mail never confirmed",
    unconfirmedMany: " mails never confirmed",
    partFailedOne: "1 part could not be removed, tried again next time",
    partFailedMany: " parts could not be removed, tried again next time",
    monitorNotSentOne: "1 monitor mail not sent",
    monitorNotSentMany: " monitor mails not sent",
    trimBadSetting: "Could not run: AUDIT_KEEP_DAYS cannot be used",
    trimBadAdminSetting: "Could not run: AUDIT_ADMIN_KEEP_DAYS cannot be used",
    trimNoRoom: "Could not run: too little of its call budget was left; it goes on at the next tick",
    didNotFinish: "Did not finish",
    noTick: "The timer has not ticked twice yet. Add the timer, wait for two ticks, then start.",
    timerBefore: "The timer has not ticked since ",
    timerAfter: ". Nothing runs until it does.",
    starting: "Starting…",
    moreNext: "; it goes on at the next tick",
    restJobs: "Too many changes in a short time. Try again in ",`;

/**
 * The card's functions, inside the page script's closure: they use its $, el, sayIn, noRepeat,
 * free and BEHIND, the shared Dash, and the TEXT lines above.
 */
export const JOBS_JS = `
  // ---- The scheduled jobs card (src/dash/admin-jobs.ts) ----
  var JOBS = "/api/v1/admin/jobs";
  var JOB_NAMES = ["monitor", "billing-sweep", "storage-sweep", "audit-trim", "direct-sweep"];
  var JOB_KEY = { "monitor": "Monitor", "billing-sweep": "Billing", "storage-sweep": "Storage", "audit-trim": "Trim", "direct-sweep": "Direct" };
  var MINUTE = 60000;
  // A run's mark holds for at most six hours (src/jobs.ts, LEASE_HOSTING_MS; two on the Worker); the timer counts as stopped after 45 minutes without a tick (TICK_STOPPED_MS).
  var LEASE_MS = 6 * 3600000;
  var STOPPED_MS = 45 * MINUTE;
  var MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var jobQ = Dash.question({ backdrop: "job-dialog", box: "job-box", role: "dialog", title: "job-title", message: "job-message", behind: BEHIND, fields: ["job-on", "job-often", "job-at"], buttons: ["job-trial", "job-run", "job-past", "job-cancel", "job-save"], lock: "disabled" });
  // The list as last read, the job the dialog is about, the job whose past runs are open, and one request at a time.
  var jobsView = null;
  var jobOpen = null;
  var pastOpen = null;
  var jobsBusy = false;
  // Each job's Change button as last shown, for the focus to go back to.
  var changeButtons = {};

  function jobOk(j) {
    return j !== null && typeof j === "object" && JOB_NAMES.indexOf(j.job) !== -1 && typeof j.every_minutes === "number" && typeof j.at_minute === "number";
  }

  function jobName(job) { return TEXT["job" + JOB_KEY[job]]; }
  function jobThe(job) { return TEXT["the" + JOB_KEY[job]]; }

  // A clock time in the viewer's own zone, as the mockup writes it: 4:15 AM.
  function clock(ms) {
    return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  }

  function dayStart(ms) {
    var d = new Date(ms);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  // A moment as a day and a time: Today, Yesterday, Tomorrow, or Nov 28, then the time.
  function dayWords(ms, now) {
    var days = Math.round((dayStart(ms) - dayStart(now)) / 86400000);
    var d = new Date(ms);
    var day = days === 0 ? TEXT.today : days === -1 ? TEXT.yesterday : days === 1 ? TEXT.tomorrow : MONTH_NAMES[d.getMonth()] + " " + d.getDate() + TEXT.comma;
    return day + clock(ms);
  }

  // A past moment: minutes ago within the hour, else its day and time.
  function agoWords(ms, now) {
    var m = Math.floor((now - ms) / MINUTE);
    if (m < 60) return m <= 1 ? TEXT.minuteAgo : m + TEXT.minutesAgo;
    return dayWords(ms, now);
  }

  // A moment to come: in minutes within the hour, else its day and time.
  function inWords(ms, now) {
    var m = Math.max(1, Math.ceil((ms - now) / MINUTE));
    if (m < 60) return m === 1 ? TEXT.inMinute : TEXT.inBefore + m + TEXT.inAfter;
    return dayWords(ms, now);
  }

  // A length of time: minutes under two hours, else hours.
  function spanWords(ms) {
    var m = Math.max(1, Math.floor(ms / MINUTE));
    if (m < 120) return m === 1 ? TEXT.spanOneMinute : m + TEXT.minutesWord;
    var h = Math.floor(m / 60);
    return h === 1 ? TEXT.oneHour : h + TEXT.hoursWord;
  }


  // Today's moment of a UTC minute of the day, for its clock time in the viewer's zone.
  function atMoment(utcMinute) {
    var d = new Date();
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + utcMinute * MINUTE;
  }

  function everyWords(n) {
    return n === 15 ? TEXT.everyFifteen : n === 30 ? TEXT.everyThirty : n === 60 ? TEXT.everyHour : n === 180 ? TEXT.everyThree : n === 360 ? TEXT.everySix : n === 720 ? TEXT.everyTwelve : TEXT.everyDay;
  }

  // How often a job runs, with its time of day when it has one.
  function runsWords(j) {
    if (j.has_at !== true) return everyWords(j.every_minutes);
    return everyWords(j.every_minutes) + (j.every_minutes === 1440 ? TEXT.dayAt : TEXT.fromTime) + clock(atMoment(j.at_minute));
  }

  function plural(n, one, many) { return n === 1 ? one : n + many; }
  function jobCount(c, k) { return c !== null && typeof c === "object" && typeof c[k] === "number" ? c[k] : 0; }

  // The words of the counts present, each [key, one, many]: "1 x" or "N" + many.
  function parts(c, list) {
    var out = [];
    list.forEach(function (e) {
      var n = jobCount(c, e[0]);
      if (n > 0) out.push(n === 1 ? e[1] : n + e[2]);
    });
    return out;
  }

  // What a run did, in words, from its counts; a run with nothing to say says Nothing to do.
  function summaryWords(job, run, now) {
    var c = run.summary;
    if (run.outcome === null) return now - run.started_at > LEASE_MS ? TEXT.didNotFinish : TEXT.runningTag;
    if (jobCount(c, "unfinished") > 0) return TEXT.didNotFinish;
    var trial = run.outcome === "trial";
    var out = [];
    if (job === "monitor") {
      if (jobCount(c, "busy") > 0) return TEXT.alreadyRunning;
      out = parts(c, [["failed", TEXT.checkFailed, TEXT.checksFailed], ["warnings", TEXT.checkWarns, TEXT.checksWarn], ["not_sent", TEXT.monitorNotSentOne, TEXT.monitorNotSentMany]]);
      if (jobCount(c, "failed") + jobCount(c, "warnings") === 0) out.unshift(TEXT.allChecksPassed);
    } else if (job === "billing-sweep") {
      if (jobCount(c, "billing_off") > 0) return TEXT.billingOff;
      if (jobCount(c, "busy") > 0) return TEXT.alreadyRunning;
      if (trial) {
        out = parts(c, [["would_warn", TEXT.wouldWarn, TEXT.wouldWarnMany], ["would_remove", TEXT.wouldRemoveOne, TEXT.wouldRemoveMany]]);
      } else {
        out = parts(c, [
          ["warned", TEXT.warningSent, TEXT.warningsSent],
          ["not_sent", TEXT.notSentWarnOne, TEXT.notSentWarnMany],
          ["waiting", TEXT.waitWarnOne, TEXT.waitWarnMany],
          ["started", TEXT.removalStartedOne, TEXT.removalStartedMany],
          ["removed", TEXT.filesRemoved, TEXT.filesRemovedMany],
          ["in_progress", TEXT.inProgressOne, TEXT.inProgressMany],
          ["stopped", TEXT.stoppedOne, TEXT.stoppedMany],
          ["held", TEXT.heldOne, TEXT.heldMany],
          ["removal_off", TEXT.removalOffOne, TEXT.removalOffMany],
          ["unconfirmed", TEXT.warnUnconfirmedOne, TEXT.warnUnconfirmedMany],
          ["capped", TEXT.cappedOne, TEXT.cappedMany],
        ]);
        if (out.length === 1 && jobCount(c, "warned") > 0) out[0] += TEXT.nothingRemoved;
      }
      if (out.length === 0 && jobCount(c, "mail_off") > 0) return TEXT.runMailOff;
    } else if (job === "storage-sweep") {
      if (jobCount(c, "mail_off") > 0) return TEXT.runMailOff;
      out = trial
        ? parts(c, [["would_send", TEXT.wouldMail, TEXT.wouldMails]])
        : parts(c, [["sent", TEXT.mailSent, TEXT.mailsSent], ["not_sent", TEXT.mailNotSentOne, TEXT.mailNotSentMany], ["waiting", TEXT.mailWaitOne, TEXT.mailWaitMany], ["unconfirmed", TEXT.unconfirmedOne, TEXT.unconfirmedMany]]);
    } else if (job === "audit-trim") {
      if (jobCount(c, "bad_setting") > 0) return TEXT.trimBadSetting;
      if (jobCount(c, "bad_admin_setting") > 0) return TEXT.trimBadAdminSetting;
      if (jobCount(c, "no_room") > 0) return TEXT.trimNoRoom;
      if (jobCount(c, "refused") > 0) return TEXT.trimRefused;
      if (!trial && jobCount(c, "off") > 0) return TEXT.trimOff;
      out = trial ? parts(c, [["would_remove", TEXT.wouldRecord, TEXT.wouldRecords]]) : parts(c, [["removed", TEXT.recordRemoved, TEXT.recordsRemoved]]);
    } else {
      out = trial ? parts(c, [["would_remove", TEXT.wouldPart, TEXT.wouldParts]]) : parts(c, [["removed", TEXT.partRemoved, TEXT.partsRemoved], ["failed", TEXT.partFailedOne, TEXT.partFailedMany]]);
    }
    var words = out.length === 0 ? TEXT.nothingToDo : out.join(TEXT.comma);
    return jobCount(c, "more") > 0 && !trial ? words + TEXT.moreNext : words;
  }

  function failedLast(j) { return j.enabled === true && j.last_run !== null && j.last_run.outcome === "failed"; }

  // When a failed job runs again, as the note says it: tomorrow for a daily job, else at a time.
  function againWords(j, now) {
    if (typeof j.next_at !== "number") return "";
    var days = Math.round((dayStart(j.next_at) - dayStart(now)) / 86400000);
    return j.every_minutes === 1440 && days === 1 ? TEXT.tomorrowWord : TEXT.atWord + clock(j.next_at);
  }

  // When the timer last ticked: its time today, else its day and time.
  function sinceWords(ms, now) {
    return jobDayStartSame(ms, now) ? clock(ms) : MONTH_NAMES[new Date(ms).getMonth()] + " " + new Date(ms).getDate() + TEXT.comma + clock(ms);
  }
  function jobDayStartSame(a, b) { return dayStart(a) === dayStart(b); }

  function startScheduled() {
    if (jobsBusy || !free()) return;
    jobsBusy = true;
    var go = $("jobs-start-go");
    go.disabled = true;
    go.setAttribute("data-label", go.textContent);
    go.textContent = TEXT.starting;
    sayIn($("jobs-message"), "");
    var done = function () {
      jobsBusy = false;
      go.disabled = false;
      go.textContent = go.getAttribute("data-label");
      go.removeAttribute("data-label");
    };
    Dash.api("POST", JOBS + "/start").then(function (res) {
      done();
      if (res.status === 409 && Dash.errorOf(res) === "no_tick") {
        sayIn($("jobs-message"), TEXT.noTick);
        return;
      }
      if (res.status !== 200) {
        sayIn($("jobs-message"), refusal(res));
        return;
      }
      return readJobs();
    }, function () {
      done();
      sayIn($("jobs-message"), Dash.failure(null));
    });
  }

  function readJobs() {
    return Dash.api("GET", JOBS).then(function (res) {
      if (res.status !== 200 || res.data === null || typeof res.data !== "object" || res.data.ready !== true || !Array.isArray(res.data.jobs)) return false;
      jobsView = {
        now: typeof res.data.now === "number" ? res.data.now : Date.now(),
        started: typeof res.data.started_at === "number",
        tickAt: typeof res.data.tick_at === "number" ? res.data.tick_at : null,
        jobs: res.data.jobs.filter(jobOk),
        notices: Array.isArray(res.data.notices) ? res.data.notices.filter(function (n) { return typeof n === "string" && n !== ""; }) : [],
      };
      showJobs();
      return true;
    }, function () { return false; });
  }

  function showJobs() {
    var v = jobsView;
    if (v === null) return;
    var now = v.now;
    var late = 0, failed = 0, paused = 0;
    var started = v.started === true;
    var notes = $("jobs-notes");
    notes.textContent = "";
    $("jobs-start").hidden = started;
    // Started, but no tick for a while: the timer stopped, and nothing runs.
    var stopped = started && (v.tickAt === null || now - v.tickAt >= STOPPED_MS);
    if (stopped) notes.appendChild(el("p", "warn-box", TEXT.timerBefore + (v.tickAt === null ? "" : sinceWords(v.tickAt, now)) + TEXT.timerAfter));
    // What the monitor found that needs no mail (a held side of the safety copy, files kept past their time, BILLING_REMOVAL off), as text.
    (v.notices || []).forEach(function (n) { notes.appendChild(el("p", "warn-box", n)); });
    var rows = $("jobs-rows");
    rows.textContent = "";
    changeButtons = {};
    v.jobs.forEach(function (j) {
      var isPaused = started && j.enabled !== true;
      var isLate = started && !isPaused && j.late === true;
      var isFailed = started && !isPaused && !isLate && failedLast(j);
      if (isPaused) {
        paused++;
        notes.appendChild(el("p", "warn-box", jobThe(j.job) + TEXT.isPaused + TEXT["paused" + JOB_KEY[j.job]] + TEXT.pausedEnd));
      } else if (isLate) {
        late++;
        notes.appendChild(el("p", "warn-box", jobThe(j.job) + TEXT.lateMiddle + clock(j.due_since) + TEXT.lateEnd));
      } else if (isFailed) {
        failed++;
        notes.appendChild(el("p", "warn-box", jobThe(j.job) + TEXT.failedMiddle + clock(j.last_run.started_at) + TEXT.failedAgain + againWords(j, now) + TEXT.failedEnd));
      }
      var tr = el("tr");
      var who = el("td");
      who.appendChild(el("span", "job-name", jobName(j.job)));
      who.appendChild(el("span", "job-what", TEXT["what" + JOB_KEY[j.job]]));
      tr.appendChild(who);
      var runs = el("td");
      if (isPaused) {
        runs.appendChild(el("span", "tag", TEXT.pausedTag));
        if (typeof j.paused_at === "number") {
          var since = el("span", "sm-muted", "");
          var d = new Date(j.paused_at);
          since.appendChild(el("span", "", TEXT.sinceBefore + MONTH_NAMES[d.getMonth()] + " " + d.getDate()));
          if (typeof j.paused_by === "string") {
            since.appendChild(el("span", "", TEXT.byMiddle));
            since.appendChild(el("span", "name", j.paused_by));
          }
          runs.appendChild(since);
        }
      } else {
        runs.textContent = runsWords(j);
      }
      tr.appendChild(runs);
      var last = el("td");
      var run = j.last_run;
      if (run === null) {
        last.textContent = TEXT.notYet;
      } else {
        last.appendChild(el("span", "", agoWords(run.started_at, now)));
        var what = el("span", "sm-muted");
        if (isLate) what.appendChild(el("span", "tag warn", TEXT.lateBy + spanWords(now - j.due_since)));
        else if (run.outcome === "failed") {
          what.appendChild(el("span", "tag warn", TEXT.failedTag));
          if (jobCount(run.summary, "unfinished") > 0) what.appendChild(el("span", "", " " + TEXT.didNotFinish));
        } else what.textContent = summaryWords(j.job, run, now);
        last.appendChild(what);
      }
      tr.appendChild(last);
      var next = el("td");
      next.textContent = !started ? "" : isPaused && j.trial_queued !== true ? TEXT.notWhilePaused : j.running === true ? TEXT.runningNow : typeof j.next_at !== "number" ? "" : isLate ? TEXT.tryingAgainIn + spanWords(j.next_at - now) : inWords(j.next_at, now);
      tr.appendChild(next);
      var acts = el("td");
      if (isFailed) {
        var again = el("button", "btn sm", TEXT.runNow);
        again.type = "button";
        again.addEventListener("click", function () { askRun(j, false, null); });
        noRepeat(again);
        acts.appendChild(again);
        acts.appendChild(document.createTextNode(" "));
      }
      if (isPaused) {
        var on = el("button", "btn sm", TEXT.turnOn);
        on.type = "button";
        on.addEventListener("click", function () { turnOn(j); });
        noRepeat(on);
        acts.appendChild(on);
        acts.appendChild(document.createTextNode(" "));
      }
      // Before the start the card only shows: nothing can be changed or run from it.
      if (started) {
        var change = el("button", "btn sm quiet", TEXT.change);
        change.type = "button";
        changeButtons[j.job] = change;
        change.addEventListener("click", function () { openJob(j.job); });
        noRepeat(change);
        acts.appendChild(change);
      }
      tr.appendChild(acts);
      rows.appendChild(tr);
      if (pastOpen !== null && pastOpen.job === j.job) rows.appendChild(pastRow(j.job, pastOpen.runs));
    });
    var tags = $("jobs-tags");
    tags.textContent = "";
    if (started && !stopped && late + failed + paused === 0) tags.appendChild(el("span", "tag ok", TEXT.allRunning));
    if (late > 0) tags.appendChild(el("span", "tag warn", late + TEXT.late));
    if (failed > 0) tags.appendChild(el("span", "tag warn", failed + TEXT.failed));
    if (paused > 0) tags.appendChild(el("span", "tag", paused + TEXT.paused));
    $("jobs").hidden = false;
  }

  function pastRow(job, runs) {
    var tr = el("tr", "hist-row");
    var td = el("td");
    td.setAttribute("colspan", "5");
    var list = el("ul", "hist");
    var now = jobsView === null ? Date.now() : jobsView.now;
    if (runs.length === 0) list.appendChild(el("li", "", TEXT.noRuns));
    runs.forEach(function (r) {
      var li = el("li");
      li.appendChild(el("span", "", dayWords(r.started_at, now)));
      var what = el("span");
      if (r.outcome === "failed") what.appendChild(el("span", "tag warn", TEXT.failedTag));
      else if (r.outcome === "trial") {
        what.appendChild(el("span", "tag", TEXT.trialTag));
        what.appendChild(document.createTextNode(" "));
        what.appendChild(el("span", "", summaryWords(job, r, now)));
      } else what.textContent = summaryWords(job, r, now);
      li.appendChild(what);
      list.appendChild(li);
    });
    td.appendChild(list);
    var foot = el("div", "two left");
    var hide = el("button", "btn sm quiet", TEXT.hidePast);
    hide.type = "button";
    hide.addEventListener("click", function () {
      pastOpen = null;
      showJobs();
      if (changeButtons[job]) changeButtons[job].focus();
    });
    noRepeat(hide);
    foot.appendChild(hide);
    td.appendChild(foot);
    tr.appendChild(td);
    return tr;
  }

  function jobOf(name) {
    if (jobsView === null) return null;
    for (var i = 0; i < jobsView.jobs.length; i++) if (jobsView.jobs[i].job === name) return jobsView.jobs[i];
    return null;
  }

  function option(value, text) {
    var o = el("option", "", text);
    o.value = String(value);
    return o;
  }

  function syncSwitch() {
    $("job-on-word").textContent = $("job-on").checked ? TEXT.on : TEXT.off;
  }

  function openJob(name) {
    var j = jobOf(name);
    if (j === null || !free() || jobsBusy) return;
    jobOpen = j.job;
    $("job-what").textContent = TEXT["what" + JOB_KEY[j.job]] + ".";
    $("job-switch").hidden = j.can_pause !== true;
    $("job-on").checked = j.enabled === true;
    $("job-off-hint").textContent = j.can_pause === true ? TEXT["off" + JOB_KEY[j.job]] : "";
    syncSwitch();
    var often = $("job-often");
    often.textContent = "";
    (Array.isArray(j.choices) ? j.choices : [j.every_minutes]).forEach(function (n) { often.appendChild(option(n, everyWords(n))); });
    often.value = String(j.every_minutes);
    var at = $("job-at");
    at.textContent = "";
    $("job-at-box").hidden = j.has_at !== true;
    $("job-at-hint").hidden = j.has_at !== true;
    if (j.has_at === true) {
      // Each UTC quarter hour of today, labelled with its time in the viewer's zone (right on a day the
      // clocks change too), in the order of the viewer's day; each sends its UTC minute of the day.
      var times = [];
      for (var u = 0; u < 1440; u += 15) {
        var moment = atMoment(u);
        var d = new Date(moment);
        times.push({ u: u, local: d.getHours() * 60 + d.getMinutes(), label: clock(moment) });
      }
      times.sort(function (x, y) { return x.local - y.local || x.u - y.u; });
      times.forEach(function (t) { at.appendChild(option(t.u, t.label)); });
      at.value = String(j.at_minute);
    }
    $("job-trial").hidden = j.has_trial !== true;
    // Run now of a job that is off is refused: turn it on first. A trial run changes nothing.
    $("job-run").hidden = j.enabled !== true;
    $("job-trial-hint").hidden = j.has_trial !== true;
    jobQ.open({ title: jobName(j.job), back: function () { return changeButtons[name] || null; }, fallback: "h-jobs" });
  }

  function changeOf(j) {
    var at = j.has_at === true ? Number($("job-at").value) : 0;
    return { enabled: j.can_pause === true ? $("job-on").checked === true : true, every_minutes: Number($("job-often").value), at_minute: at };
  }

  function refusal(res) {
    if (res !== null && typeof res === "object" && res.status === 429) {
      var s = Number(res.retryAfter);
      var minutes = isFinite(s) && s > 0 ? Math.ceil(s / 60) : 60;
      return TEXT.restJobs + (minutes === 1 ? TEXT.oneMinute : minutes + TEXT.minutes);
    }
    return Dash.failure(res);
  }

  function saveJob() {
    var j = jobOf(jobOpen);
    if (j === null || jobsBusy) return;
    jobsBusy = true;
    jobQ.busy(true, "job-save", TEXT.saving);
    Dash.api("PATCH", JOBS + "/" + encodeURIComponent(j.job), changeOf(j)).then(function (res) {
      jobsBusy = false;
      jobQ.busy(false, "job-save");
      if (res.status !== 200) {
        jobQ.say(refusal(res));
        return;
      }
      jobQ.close(true);
      return readJobs();
    }, function () {
      jobsBusy = false;
      jobQ.busy(false, "job-save");
      jobQ.say(Dash.failure(null));
    });
  }

  // Run now or Trial run: from the dialog (its message line) or from a failed job's row (the card's).
  function askRun(j, trial, button) {
    if (jobsBusy || (button === null && !free()) || JOB_NAMES.indexOf(j.job) === -1) return;
    jobsBusy = true;
    var inDialog = button !== null;
    if (inDialog) jobQ.busy(true, button, TEXT.asking);
    var line = function (text) { if (inDialog) jobQ.say(text); else sayIn($("jobs-message"), text); };
    Dash.api("POST", JOBS + "/" + encodeURIComponent(j.job) + "/run", { trial: trial }).then(function (res) {
      jobsBusy = false;
      if (inDialog) jobQ.busy(false, button);
      if (res.status !== 202 || res.data === null || typeof res.data.runs_at !== "number") {
        line(refusal(res));
        return;
      }
      line((trial ? TEXT.queuedTrialBefore : TEXT.queuedRunBefore) + clock(res.data.runs_at) + TEXT.queuedEnd);
      return readJobs();
    }, function () {
      jobsBusy = false;
      if (inDialog) jobQ.busy(false, button);
      line(Dash.failure(null));
    });
  }

  function turnOn(j) {
    if (jobsBusy || !free()) return;
    jobsBusy = true;
    sayIn($("jobs-message"), "");
    Dash.api("PATCH", JOBS + "/" + encodeURIComponent(j.job), { enabled: true, every_minutes: j.every_minutes, at_minute: j.at_minute }).then(function (res) {
      jobsBusy = false;
      if (res.status !== 200) {
        sayIn($("jobs-message"), refusal(res));
        return;
      }
      return readJobs();
    }, function () {
      jobsBusy = false;
      sayIn($("jobs-message"), Dash.failure(null));
    });
  }

  function showPast(name) {
    var j = jobOf(name);
    if (j === null || jobsBusy) return;
    jobsBusy = true;
    jobQ.close(false);
    Dash.api("GET", JOBS + "/" + encodeURIComponent(j.job) + "/runs").then(function (res) {
      jobsBusy = false;
      if (res.status !== 200 || res.data === null || !Array.isArray(res.data.runs)) {
        sayIn($("jobs-message"), Dash.failure(res));
        return;
      }
      pastOpen = { job: j.job, runs: res.data.runs.filter(function (r) { return r !== null && typeof r === "object" && typeof r.started_at === "number"; }) };
      showJobs();
      if (changeButtons[j.job]) changeButtons[j.job].focus();
    }, function () {
      jobsBusy = false;
      sayIn($("jobs-message"), Dash.failure(null));
    });
  }

  function startJobs() {
    $("jobs-zone").textContent = (function () {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { return ""; }
    })();
    $("job-on").addEventListener("change", syncSwitch);
    $("jobs-start-go").addEventListener("click", startScheduled);
    noRepeat($("jobs-start-go"));
    $("job-cancel").addEventListener("click", function () { jobQ.dismiss(); });
    $("job-save").addEventListener("click", saveJob);
    $("job-trial").addEventListener("click", function () { var j = jobOf(jobOpen); if (j !== null) askRun(j, true, "job-trial"); });
    $("job-run").addEventListener("click", function () { var j = jobOf(jobOpen); if (j !== null) askRun(j, false, "job-run"); });
    $("job-past").addEventListener("click", function () { if (jobOpen !== null) showPast(jobOpen); });
    ["job-trial", "job-run", "job-past", "job-cancel", "job-save"].forEach(function (id) { noRepeat($(id)); });
    return readJobs();
  }
`;
