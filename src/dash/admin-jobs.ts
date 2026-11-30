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
    failedAgain: ". Nothing was half done. It runs again ",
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
    wouldSend: "Would send ",
    wouldWarnEnd: " warnings",
    wouldRemoveOne: "1 workspace's files would be removed",
    wouldRemoveMany: " workspaces' files would be removed",
    mailSent: "1 mail sent",
    mailsSent: " mails sent",
    wouldMail: "Would send 1 mail",
    wouldMails: " mails",
    recordRemoved: "1 record removed",
    recordsRemoved: " records removed",
    wouldRecord: "Would remove 1 record",
    wouldRecords: " records",
    trimOff: "Off in the settings, so nothing was removed",
    trimRefused: "Stopped by a safety limit; see the audit-trim lines in the log",
    partRemoved: "1 part removed",
    partsRemoved: " parts removed",
    wouldPart: "Would remove 1 part",
    wouldParts: " parts",
    wouldBefore: "Would remove ",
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

  // The viewer's offset from UTC now, in minutes to add to a local time to get UTC.
  function offset() { return new Date().getTimezoneOffset(); }
  function mod(a, n) { return ((a % n) + n) % n; }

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

  // What a run did, in words, from its counts.
  function summaryWords(job, run) {
    if (run.outcome === null) return TEXT.runningTag;
    var c = run.summary;
    var trial = run.outcome === "trial";
    var out;
    if (job === "monitor") {
      if (jobCount(c, "busy") > 0) out = TEXT.alreadyRunning;
      else if (jobCount(c, "failed") > 0) out = plural(jobCount(c, "failed"), TEXT.checkFailed, TEXT.checksFailed);
      else if (jobCount(c, "warnings") > 0) out = plural(jobCount(c, "warnings"), TEXT.checkWarns, TEXT.checksWarn);
      else out = TEXT.allChecksPassed;
    } else if (job === "billing-sweep") {
      if (jobCount(c, "billing_off") > 0) out = TEXT.billingOff;
      else if (jobCount(c, "busy") > 0) out = TEXT.alreadyRunning;
      else if (trial) {
        var ww = jobCount(c, "would_warn");
        var wr = jobCount(c, "would_remove");
        var parts = [];
        if (ww > 0) parts.push(ww === 1 ? TEXT.wouldWarn : TEXT.wouldSend + ww + TEXT.wouldWarnEnd);
        if (wr > 0) parts.push(wr === 1 ? TEXT.wouldRemoveOne : wr + TEXT.wouldRemoveMany);
        out = parts.length === 0 ? TEXT.nothingToDo : parts.join(TEXT.comma);
      } else {
        var w = jobCount(c, "warned");
        var r = jobCount(c, "removed");
        if (w === 0 && r === 0) out = jobCount(c, "mail_off") > 0 ? TEXT.runMailOff : TEXT.nothingToDo;
        else out = (w > 0 ? plural(w, TEXT.warningSent, TEXT.warningsSent) : "") + (w > 0 && r === 0 ? TEXT.nothingRemoved : "") + (w > 0 && r > 0 ? TEXT.comma : "") + (r > 0 ? plural(r, TEXT.filesRemoved, TEXT.filesRemovedMany) : "");
      }
    } else if (job === "storage-sweep") {
      if (jobCount(c, "mail_off") > 0) out = TEXT.runMailOff;
      else if (trial) out = jobCount(c, "would_send") === 0 ? TEXT.nothingToDo : jobCount(c, "would_send") === 1 ? TEXT.wouldMail : TEXT.wouldSend + jobCount(c, "would_send") + TEXT.wouldMails;
      else out = jobCount(c, "sent") === 0 ? TEXT.nothingToDo : plural(jobCount(c, "sent"), TEXT.mailSent, TEXT.mailsSent);
    } else if (job === "audit-trim") {
      if (jobCount(c, "refused") > 0) out = TEXT.trimRefused;
      else if (trial) out = jobCount(c, "would_remove") === 0 ? TEXT.nothingToDo : jobCount(c, "would_remove") === 1 ? TEXT.wouldRecord : TEXT.wouldBefore + jobCount(c, "would_remove") + TEXT.wouldRecords;
      else if (jobCount(c, "off") > 0) out = TEXT.trimOff;
      else out = jobCount(c, "removed") === 0 ? TEXT.nothingToDo : plural(jobCount(c, "removed"), TEXT.recordRemoved, TEXT.recordsRemoved);
    } else {
      if (trial) out = jobCount(c, "would_remove") === 0 ? TEXT.nothingToDo : jobCount(c, "would_remove") === 1 ? TEXT.wouldPart : TEXT.wouldBefore + jobCount(c, "would_remove") + TEXT.wouldParts;
      else out = jobCount(c, "removed") === 0 ? TEXT.nothingToDo : plural(jobCount(c, "removed"), TEXT.partRemoved, TEXT.partsRemoved);
    }
    return jobCount(c, "more") > 0 && !trial ? out + TEXT.moreNext : out;
  }

  function failedLast(j) { return j.enabled === true && j.last_run !== null && j.last_run.outcome === "failed"; }

  // When a failed job runs again, as the note says it: tomorrow for a daily job, else at a time.
  function againWords(j, now) {
    if (typeof j.next_at !== "number") return "";
    var days = Math.round((dayStart(j.next_at) - dayStart(now)) / 86400000);
    return j.every_minutes === 1440 && days === 1 ? TEXT.tomorrowWord : TEXT.atWord + clock(j.next_at);
  }

  function readJobs() {
    return Dash.api("GET", JOBS).then(function (res) {
      if (res.status !== 200 || res.data === null || typeof res.data !== "object" || res.data.ready !== true || !Array.isArray(res.data.jobs)) return false;
      jobsView = { now: typeof res.data.now === "number" ? res.data.now : Date.now(), jobs: res.data.jobs.filter(jobOk) };
      showJobs();
      return true;
    }, function () { return false; });
  }

  function showJobs() {
    var v = jobsView;
    if (v === null) return;
    var now = v.now;
    var late = 0, failed = 0, paused = 0;
    var notes = $("jobs-notes");
    notes.textContent = "";
    var rows = $("jobs-rows");
    rows.textContent = "";
    changeButtons = {};
    v.jobs.forEach(function (j) {
      var isPaused = j.enabled !== true;
      var isLate = !isPaused && j.late === true;
      var isFailed = !isPaused && !isLate && failedLast(j);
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
        if (typeof j.changed_at === "number") {
          var since = el("span", "sm-muted", "");
          var d = new Date(j.changed_at);
          since.appendChild(el("span", "", TEXT.sinceBefore + MONTH_NAMES[d.getMonth()] + " " + d.getDate()));
          if (typeof j.changed_by === "string") {
            since.appendChild(el("span", "", TEXT.byMiddle));
            since.appendChild(el("span", "name", j.changed_by));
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
        else if (run.outcome === "failed") what.appendChild(el("span", "tag warn", TEXT.failedTag));
        else what.textContent = summaryWords(j.job, run);
        last.appendChild(what);
      }
      tr.appendChild(last);
      var next = el("td");
      next.textContent = isPaused && j.run_queued !== true ? TEXT.notWhilePaused : j.running === true ? TEXT.runningNow : typeof j.next_at !== "number" ? "" : isLate ? TEXT.tryingAgainIn + spanWords(j.next_at - now) : inWords(j.next_at, now);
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
      var change = el("button", "btn sm quiet", TEXT.change);
      change.type = "button";
      changeButtons[j.job] = change;
      change.addEventListener("click", function () { openJob(j.job); });
      noRepeat(change);
      acts.appendChild(change);
      tr.appendChild(acts);
      rows.appendChild(tr);
      if (pastOpen !== null && pastOpen.job === j.job) rows.appendChild(pastRow(j.job, pastOpen.runs));
    });
    var tags = $("jobs-tags");
    tags.textContent = "";
    if (late + failed + paused === 0) tags.appendChild(el("span", "tag ok", TEXT.allRunning));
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
        what.appendChild(el("span", "", summaryWords(job, r)));
      } else what.textContent = summaryWords(job, r);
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
      // The viewer's quarter hours, from midnight; each sends the UTC minute of the day it is now.
      var off = offset();
      var midnight = new Date();
      midnight.setHours(0, 0, 0, 0);
      for (var local = 0; local < 1440; local += 15) at.appendChild(option(mod(local + off, 1440), clock(midnight.getTime() + local * MINUTE)));
      at.value = String(j.at_minute);
    }
    $("job-trial").hidden = j.has_trial !== true;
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
    $("job-cancel").addEventListener("click", function () { jobQ.dismiss(); });
    $("job-save").addEventListener("click", saveJob);
    $("job-trial").addEventListener("click", function () { var j = jobOf(jobOpen); if (j !== null) askRun(j, true, "job-trial"); });
    $("job-run").addEventListener("click", function () { var j = jobOf(jobOpen); if (j !== null) askRun(j, false, "job-run"); });
    $("job-past").addEventListener("click", function () { if (jobOpen !== null) showPast(jobOpen); });
    ["job-trial", "job-run", "job-past", "job-cancel", "job-save"].forEach(function (id) { noRepeat($(id)); });
    return readJobs();
  }
`;
