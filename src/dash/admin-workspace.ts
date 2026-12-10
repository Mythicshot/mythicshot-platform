// One workspace on the Admin page (the approved admin edits mockup, docs/design/admin-edits-design.md
// Part 2b): the Accounts table's Plan column, "Edit workspace" in the More menu (in place of Set
// allowance), and the workspace's page it opens: Back to accounts, the workspace's name, its account,
// and the Edit card, one row per field with Change. Every Change opens one question in two steps:
// choose (dropdowns, never cycling buttons), then a confirmation that states exactly Before and After
// and what else it changes; then the change is sent (src/admin-edit.ts) and the list is read again.
// The storage allowance keeps its own question (src/dash/admin.ts), now with the same confirmation;
// Disable and Enable keep theirs.
//
// The plan and the trial's end exist only on a site with billing: there the list's rows carry a
// `plan` line, and without one the Plan column, the Plan row and the Trial ends row are not shown.
//
// Every name is set with textContent, in its own bidi-isolated element inside a sentence; an id goes
// into a path only when it has the API's shape, and escaped. Days are UTC days, as the server counts
// them. What is inside the workspace is never asked for or shown: its numbers, its plan and its account.
//
// This module gives the page's markup, the question's markup, its words (lines of the page script's
// one TEXT object, every one from new-wording.md but two: allowanceByHand, "Free, allowance set by hand",
// decision 3's words, and endedWord, "Ended", the Billing card's own word for an ended subscription, both
// UNAPPROVED wording) and its functions, which src/dash/admin.ts puts into the Admin page and its script.
import { RESERVED } from "../usernames.ts";

/**
 * The Audit record card (Part 2c of the design): read-only, with "Show" (Admin actions, Everything),
 * Download as CSV, the rows newest first and "Show older entries". On the workspace's page (ids
 * "audit-...") and, for the whole site, under the Accounts card (ids "site-audit-..."). No control
 * changes or deletes an entry: none exists.
 */
function auditCardHtml(prefix: "audit" | "site-audit"): string {
  return `    <div class="card" id="${prefix}-card">
      <h2 class="card-title" id="h-${prefix}" tabindex="-1">Audit record</h2>
      <div class="audit-tools">
        <div><label for="${prefix}-filter">Show</label><select class="field" id="${prefix}-filter"><option value="admin">Admin actions</option><option value="all">Everything</option></select></div>
        <button type="button" class="btn sm quiet" id="${prefix}-export">Download as CSV</button>
      </div>
      <p class="message plain" id="${prefix}-message" role="status" aria-live="polite" hidden></p>
      <table class="accounts audit" id="${prefix}-table" hidden>
        <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">What</th><th scope="col">Before</th><th scope="col">After</th></tr></thead>
        <tbody id="${prefix}-rows"></tbody>
      </table>
      <p class="hint" id="${prefix}-empty" hidden>No entries yet.</p>
      <p class="hint" id="${prefix}-csv-more" hidden><span id="${prefix}-csv-range"></span> <button type="button" class="btn sm quiet" id="${prefix}-csv-again">Download this part again</button> <button type="button" class="btn sm quiet" id="${prefix}-csv-next">Download the next part</button></p>
      <div class="show-more"><button type="button" class="btn quiet" id="${prefix}-more" hidden>Show older entries</button></div>
      <p class="hint" id="${prefix}-keep" hidden></p>
    </div>
`;
}

/** The site-wide Audit record card, under the Accounts card on the list. */
export const SITE_AUDIT_HTML = auditCardHtml("site-audit");

/** The workspace's page, inside the Admin page's admin section, after the list. */
export const WS_DETAIL_HTML = `    <div id="admin-detail" hidden>
      <p class="back-line"><button type="button" class="btn sm quiet" id="detail-back">Back to accounts</button></p>
      <h1 id="detail-title" tabindex="-1"></h1>
      <p class="sub" id="detail-sub"></p>
      <p class="note" id="detail-note" role="status" aria-live="polite" hidden></p>
      <p class="message" id="detail-message" role="status" aria-live="polite" hidden></p>
      <div class="card">
        <h2 class="card-title" id="h-edit" tabindex="-1">Edit</h2>
        <div class="edit-rows" id="edit-rows"></div>
        <p class="hint">Every change here goes into the audit record: who made it, when, and the value before and after.</p>
      </div>
${auditCardHtml("audit")}    </div>
`;

/** The question every Change of the Edit card opens, beside the page's other questions. */
export const WS_DIALOG_HTML = `  <div class="backdrop" id="edit-dialog" hidden>
    <div class="dialog edit-box" id="edit-box" role="dialog" aria-modal="true" aria-labelledby="ed-title" aria-describedby="ed-body">
      <h2 id="ed-title" tabindex="-1"></h2>
      <div id="ed-body"></div>
      <p class="message" id="ed-message" role="status" aria-live="polite" hidden></p>
      <div class="two">
        <button type="button" class="btn quiet" id="ed-cancel">Cancel</button>
        <button type="button" class="btn" id="ed-go">Continue</button>
      </div>
    </div>
  </div>
`;

/** The words, as lines of the page script's TEXT object. */
export const WS_TEXT = `    plan: "Plan",
    editWorkspace: "Edit workspace",
    hasEverything: "Has everything",
    adminsWorkspace: "The admin's workspace",
    allowanceByHand: "Free, allowance set by hand",
    trialWord: "Trial",
    endsBefore: "Ends ",
    trialEnded: "Trial ended",
    essentials: "Essentials",
    personal: "Personal",
    free: "Free",
    noEnd: "No end date",
    untilBefore: "Until ",
    endsIn: "Ends in ",
    daysAfter: " days",
    dayAfter: " day",
    paysMonthly: "Pays monthly",
    paysYearly: "Pays yearly",
    freeWaits: " · free plan waits",
    freeEnded: "Free plan ended",
    readOnlySince: "Read-only since ",
    endedWord: "Ended",
    backToAccounts: "Back to accounts",
    joinedBefore: " · joined ",
    rowPlan: "Plan",
    rowTrial: "Trial ends",
    rowName: "Workspace name",
    rowUsername: "Username",
    rowAllowance: "Storage allowance",
    rowAccount: "Account",
    rowComputers: "Connected computers",
    rowEmail: "Email address",
    trialComma: "Trial, ends ",
    trialEndedSpace: "Trial ended ",
    paysComma: ", pays ",
    monthly: "monthly",
    yearly: "yearly",
    freeComma: ", free, ",
    noEndLower: "no end date",
    untilLower: "until ",
    freeEndedSpace: "Free plan ended ",
    overSuffix: " (over)",
    trialHint: "Changing it moves the day their content would be removed.",
    noTrial: "No trial: they pay, or have a free plan",
    noUsername: "No username",
    planDefault: "What their plan gives",
    setByHand: "Set by hand",
    active: "Active",
    computersHint: "They manage these on their Connections page.",
    emailHint: "Only they can change it, from their Account page. It is how they sign in.",
    ownHasAll: "Your own workspace has everything already.",
    beforeBilling: "This workspace was made before billing was switched on, so it has everything already.",
    savedBefore: "Saved. ",
    savedColon: ": ",
    savedOf: " of ",
    savedEnd: ".",
    cont: "Continue",
    back: "Back",
    before: "Before",
    after: "After",
    saveChange: "Save change",
    nothing: "Nothing would change. Pick another plan or date.",
    nothingSame: "Nothing would change.",
    planFor: "Plan for ",
    nowBefore: "Now: ",
    nowAfter: ".",
    optNone: "No free plan (their trial or their own subscription)",
    optEssentials: "Mythicshot Essentials, free",
    optPersonal: "Mythicshot Personal, free",
    howLong: "How long",
    optForever: "No end date",
    optUntil: "Until a date",
    lastDay: "Last free day",
    lastDayHint: "The plan lasts to the end of this day (UTC). Up to 5 years ahead.",
    badDay: "Pick a day from tomorrow up to 5 years ahead.",
    paysWarn: "They pay for a subscription now. The free plan only starts if that subscription ends. Their subscription is not cancelled: they keep paying until they cancel it themselves.",
    giveBefore: "Give ",
    giveMiddle: " Mythicshot ",
    giveAfter: " for free?",
    changeFreeBefore: "Change the free plan of ",
    takeBackBefore: "Take back the free plan from ",
    question: "?",
    give: "Give plan",
    takeBack: "Take back",
    getList: "While it lasts they get:",
    getEssOne: "5 GB of storage and 3 connected computers",
    getEssTwo: "No trial stamp; they can switch off the Made with Mythicshot line",
    getEssThree: "The web editors, and their own logo and stamp on shared pages",
    getPerOne: "1 GB of storage and 3 connected computers",
    getPerTwo: "No trial stamp; the Made with Mythicshot line stays",
    getPerThree: "The web editors (their own logo is not part of Personal)",
    getBothFour: "Nothing is ever removed while the plan lasts",
    getBothFive: "Nothing to pay, and no card asked for",
    backTrialBefore: "They go back to their trial, which ends on ",
    backTrialAfter: ". Uploads stay as they are.",
    backEndedA: "Their workspace becomes read-only now: they can view, download and delete, but not publish. Their links stay up until ",
    backEndedB: ". Their tours, images and clips are removed on ",
    backEndedC: " after three warning mails, unless they subscribe.",
    backPaying: "They keep their own subscription. Nothing changes for them now.",
    noneWord: "none",
    trialFor: "Trial end for ",
    newTrialEnd: "New last day of the trial",
    trialRange: "From 7 days ahead up to 1 year ahead.",
    trialBad: "Pick a day from 7 days ahead up to 1 year ahead.",
    returning: "This address had a trial before. Setting a date gives it another one.",
    trialConfirmBefore: "Change the trial end of ",
    trialMovesA: "Their content would be removed on ",
    trialMovesB: " instead, after three new warning mails. Warning mails already sent no longer count.",
    trialBackOn: "Their trial runs again: they can upload and publish, and their links work again.",
    nameFor: "Workspace name for ",
    nameHint: "1 to 80 characters. They see it on their Account page and in Mythicshot for Windows. It is never shown on a public page.",
    nameBad: "Write 1 to 80 characters.",
    renameTitle: "Rename the workspace?",
    renameWhat: "Their links do not change. They get a mail that says so. Mythicshot for Windows shows the new name the next time it checks in; a profile they named themselves keeps its own name.",
    userFor: "Username for ",
    userHint: "3 to 30 lowercase letters, digits and single hyphens, starting with a letter.",
    allowReserved: "Allow a name the site holds back, such as one with \\"mythicshot\\" in it",
    userShape: "Use 3 to 30 lowercase letters, digits and single hyphens, starting with a letter.",
    userReserved: "The site holds this name back. Tick the box below to give it anyway.",
    userTaken: "Another account has this name (hyphens do not count).",
    userTitle: "Change the username?",
    userWhat: "They still sign in with their email address. Their links do not change. They get a mail that says so. To delete this account later, you type the new name.",
    reservedWarn: "This name is held back for the site itself. Give it only to an account the site runs.",
    allowHintPlan: "Write a size such as 500 MB or 10 GB. Leave it empty for what their plan gives.",
    allowConfirm: "Change the storage allowance?",
    allowWhat: "An allowance set here wins over their plan's storage. Nothing is deleted if it is below what they use; their new uploads are refused until they are under it.",
    removalFirst: "Finish or undo the removal first.",
    auditAdminSuffix: " (admin)",
    auditDeleted: "Deleted account",
    beforeCleaned: "(cleaned)",
    beforeWithheld: "(withheld)",
    beforeShortened: "(shortened)",
    beforeBlank: "(blank)",
    csvAskedBefore: "Part asked for: ",
    csvAskedEntries: " entries, numbered ",
    csvAskedEntry: " entry, numbered ",
    csvAskedMiddle: " to ",
    csvAskedAfter: " in the record's own order.",
    csvLater: " Entries written later can be downloaded as a next part.",
    csvNoNewer: "No newer entries yet.",
    auditServer: "The site",
    auditVisitor: "A visitor",
    auditProvider: "Payment notice",
    auditApp: "A connected app",
    auditViaApp: " through a connected app",
    auditUtc: " UTC",
    auditWhatPlan: "Plan",
    auditWhatTrial: "Trial end",
    auditWhatName: "Workspace name",
    auditWhatUser: "Username",
    auditWhatAllow: "Storage allowance",
    auditWhatDisable: "Account disabled",
    auditWhatEnable: "Account enabled",
    auditWhatSignin: "Signed in",
    keepUnknown: "Entries cannot be changed or deleted from this page.",
    keepBefore: "Entries cannot be changed or deleted from this page. They are kept for ",
    keepAfter: ", also after an account is deleted.",
    keepAllBefore: "Entries cannot be changed or deleted from this page. Admin actions are kept for ",
    keepAllMiddle: " and the rest for ",
    twelveMonths: "12 months",
    yearsAfter: " years",
    paymentPending: "A payment is being confirmed for this workspace. Try again in a few minutes.",
`;

/** The names a username may not take without the admin's box (src/usernames.ts), with hyphens taken out, for the question's first step; the server decides. */
const RESERVED_SQUASHED = [...new Set([...RESERVED].map((n) => n.replace(/-/g, "")))].sort();

/** The functions, inside the page script's one function. */
export const WS_JS = `
  // ---- One workspace's page (src/dash/admin-workspace.ts) ----
  var DAY_MS = 86400000;
  var SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var RESERVED_NAMES = ${JSON.stringify(RESERVED_SQUASHED)};
  var USERNAME_SHAPE = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,29}$/;
  // The workspace whose page is open (its id), and what GET /api/v1/admin/workspaces/:id answered for it.
  var detailWs = null;
  var detailView = null;
  // The Edit card's buttons by their id, as renderDetail made them last: the questions give the focus back to them.
  var editButtons = {};
  function editButton(id) { return Object.prototype.hasOwnProperty.call(editButtons, id) ? editButtons[id] : null; }
  // The open question: { step, title, build, check, review, apply, done }.
  var q = null;
  var editQ = Dash.question({ backdrop: "edit-dialog", box: "edit-box", role: "dialog", title: "ed-title", message: "ed-message", behind: BEHIND, buttons: ["ed-cancel", "ed-go"], order: function () { return editOrder(); } });

  // A UTC day as the pages write it: "3 Dec 2026".
  function utcDay(ms) {
    if (typeof ms !== "number" || !isFinite(ms)) return "";
    var d = new Date(ms);
    return d.getUTCDate() + " " + SHORT_MONTHS[d.getUTCMonth()] + " " + d.getUTCFullYear();
  }
  function startDay(ms) { return Math.floor(ms / DAY_MS) * DAY_MS; }
  function isoDay(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function dayOfIso(text) {
    var m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(text || "");
    return m === null ? null : Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }
  function yearsAfter(dayStart, years) { var d = new Date(dayStart); return Date.UTC(d.getUTCFullYear() + years, d.getUTCMonth(), d.getUTCDate()); }
  function daysWords(n) { return n + (n === 1 ? TEXT.dayAfter : TEXT.daysAfter); }
  function daysLeft(at) { return Math.max(0, Math.ceil((at - Date.now()) / DAY_MS)); }
  function planName(name) { return name === "personal" ? TEXT.personal : TEXT.essentials; }
  function planLine(a) { return a !== null && typeof a === "object" && a.plan !== null && typeof a.plan === "object" && typeof a.plan.state === "string" ? a.plan : null; }
  function grantOf(p) { return p !== null && p.granted !== null && typeof p.granted === "object" && (p.granted.plan === "essentials" || p.granted.plan === "personal") ? p.granted : null; }

  // A free plan's last free day from its stored end: the day of the moment just before it, the one convention the
  // customer's Billing card and mail use too (Alex's approved wording).
  function lastFree(end) { return end - 1; }

  // The plan as one sentence (the Edit card's Plan row, the questions' "Now:" and the done note).
  function planSentence(p, a) {
    var g = grantOf(p);
    switch (p.state) {
      case "exempt": return TEXT.hasEverything;
      case "trial": return TEXT.trialComma + utcDay(p.trial_ends_at);
      case "trial_over": return TEXT.trialEndedSpace + utcDay(p.trial_ends_at);
      case "subscribed": return planName(p.name) + TEXT.paysComma + (p.pays === "yearly" ? TEXT.yearly : TEXT.monthly) + (g !== null && g.active === true ? TEXT.freeWaits : "");
      case "granted": return planName(g === null ? p.name : g.plan) + TEXT.freeComma + (g === null || g.until === null ? TEXT.noEndLower : TEXT.untilLower + utcDay(lastFree(g.until)));
      case "ended": return g !== null ? TEXT.freeEndedSpace + utcDay(lastFree(g.until)) : TEXT.endedWord + " " + utcDay(p.ended_at);
    }
    return "";
  }

  // The Accounts table's Plan cell.
  function planCell(a) {
    var td = labelled(el("td", "plan"), TEXT.plan);
    var p = planLine(a);
    if (p === null) return td;
    var g = grantOf(p);
    var main = el("span", "name");
    var d = el("div", "d");
    if (p.state === "exempt") {
      main.textContent = TEXT.hasEverything;
      d.textContent = p.why === "admin" ? TEXT.adminsWorkspace : p.why === "allowance" ? TEXT.allowanceByHand : "";
    } else if (p.state === "trial") {
      main.textContent = TEXT.trialWord;
      d.textContent = TEXT.endsBefore + utcDay(p.trial_ends_at);
    } else if (p.state === "trial_over") {
      main = el("span", "tag warn", TEXT.trialEnded);
      d.textContent = utcDay(p.trial_ends_at);
    } else if (p.state === "subscribed") {
      main.textContent = planName(p.name);
      d.textContent = (p.pays === "yearly" ? TEXT.paysYearly : TEXT.paysMonthly) + (g !== null && g.active === true ? TEXT.freeWaits : "");
    } else if (p.state === "granted") {
      main.textContent = planName(g === null ? p.name : g.plan);
      var left = g === null || g.until === null ? null : daysLeft(g.until);
      d.textContent = left === null ? TEXT.noEnd : left <= 14 ? TEXT.endsIn + daysWords(left) : TEXT.untilBefore + utcDay(lastFree(g.until));
    } else if (p.state === "ended") {
      main = el("span", "tag warn", g !== null ? TEXT.freeEnded : TEXT.endedWord);
      d.textContent = TEXT.readOnlySince + utcDay(g !== null ? g.until : p.ended_at);
    }
    td.appendChild(main);
    if (p.state === "granted") td.appendChild(el("span", "tag ok", TEXT.free));
    if (d.textContent !== "") td.appendChild(d);
    return td;
  }

  // ---- The page ----

  function detailAccount() {
    if (detailWs === null) return null;
    for (var i = 0; i < shown.length; i++) if (shown[i].workspace_id === detailWs) return shown[i];
    return null;
  }

  function editRow(label, value, sub, button) {
    var r = el("div", "row");
    r.appendChild(el("span", "", label));
    var right = el("span", "r");
    var text = el("span");
    text.appendChild(el("span", "name", value));
    if (sub) { text.appendChild(document.createElement("br")); text.appendChild(el("span", "d", sub)); }
    right.appendChild(text);
    if (button) {
      var b = el("button", "btn sm " + (button.danger ? "danger" : "quiet"), button.text);
      b.type = "button";
      noRepeat(b);
      b.addEventListener("click", function () { if (free()) button.run(); });
      rowButtons.push({ el: b });
      right.appendChild(b);
      if (button.id) { b.setAttribute("id", button.id); editButtons[button.id] = b; }
    }
    r.appendChild(right);
    return r;
  }

  function renderDetail() {
    var a = detailAccount();
    if (a === null) return;
    var v = detailView !== null && detailView.workspace_id === a.workspace_id ? detailView : null;
    var p = v !== null && v.plan !== undefined ? v.plan : planLine(a);
    if (p !== null && (typeof p !== "object" || typeof p.state !== "string")) p = null;
    var name = typeof a.workspace_name === "string" ? a.workspace_name : "";
    $("detail-title").textContent = name;
    var sub = $("detail-sub");
    sub.textContent = "";
    if (typeof a.username === "string" && a.username !== "") { sub.appendChild(el("span", "name", a.username)); sub.appendChild(document.createTextNode(TEXT.dot)); }
    sub.appendChild(el("span", "name", typeof a.email === "string" ? a.email : ""));
    sub.appendChild(document.createTextNode(TEXT.joinedBefore + utcDay(a.created_at)));
    var box = $("edit-rows");
    rowButtons = rowButtons.filter(function (b) { return !box.contains(b.el); });
    editButtons = {};
    box.textContent = "";
    var own = me !== null && a.id === me;
    var change = function (fn, id) { return { text: TEXT.change, id: id, run: function () { fn(a, p); } }; };
    if (p !== null) {
      var planSub = null;
      var g = grantOf(p);
      if (p.state === "granted" && g !== null && g.until !== null && daysLeft(g.until) <= 14) planSub = TEXT.endsIn + daysWords(daysLeft(g.until));
      var offered = !(p.state === "exempt" && (p.why === "admin" || p.why === "before_billing"));
      if (!offered) planSub = own ? TEXT.ownHasAll : p.why === "before_billing" ? TEXT.beforeBilling : TEXT.adminsWorkspace;
      else if (p.state === "exempt" && p.why === "allowance") planSub = TEXT.allowanceByHand;
      box.appendChild(editRow(TEXT.rowPlan, planSentence(p, a), planSub, offered ? change(askPlan, "edit-plan") : null));
      if (offered) {
        var onTrial = p.state === "trial" || p.state === "trial_over";
        box.appendChild(editRow(TEXT.rowTrial, onTrial ? utcDay(p.trial_ends_at) + (p.state === "trial_over" ? TEXT.overSuffix : "") : TEXT.noTrial, onTrial ? TEXT.trialHint : null, onTrial ? change(askTrial, "edit-trial") : null));
      }
    }
    box.appendChild(editRow(TEXT.rowName, name, null, change(askName, "edit-name")));
    box.appendChild(editRow(TEXT.rowUsername, typeof a.username === "string" && a.username !== "" ? a.username : TEXT.noUsername, null, USER_ID.test(a.id) ? change(askUsername, "edit-username") : null));
    var limit = typeof a.allowance_bytes === "number" ? Dash.formatBytes(a.allowance_bytes) : TEXT.none;
    box.appendChild(editRow(TEXT.rowAllowance, limit, typeof a.storage_allowance_bytes === "number" ? TEXT.setByHand : TEXT.planDefault, { text: TEXT.change, id: "edit-allowance", run: function () { ask(a); } }));
    if (!own && a.deleting !== true && a.removing_content !== true && USER_ID.test(a.id)) {
      var disabledNow = a.status === "disabled";
      box.appendChild(editRow(TEXT.rowAccount, disabledNow ? TEXT.disabled : TEXT.active, null, { text: disabledNow ? TEXT.enable : TEXT.disable, danger: !disabledNow, id: "edit-account", run: function () { if (disabledNow) runEnable(a); else askDisable(a); } }));
    }
    box.appendChild(editRow(TEXT.rowComputers, v !== null && typeof v.connections === "number" ? String(v.connections) : "", TEXT.computersHint, null));
    box.appendChild(editRow(TEXT.rowEmail, typeof a.email === "string" ? a.email : "", TEXT.emailHint, null));
    syncRows();
  }

  // The workspace's page: from the list's row at once, then what the workspace's own read adds (its computers, its plan now).
  function openDetail(a) {
    if (!free() || !WORKSPACE_ID.test(a.workspace_id)) return;
    quiet();
    detailWs = a.workspace_id;
    detailView = null;
    note("detail-note", null);
    sayIn($("detail-message"), "");
    $("admin-list").hidden = true;
    $("admin-detail").hidden = false;
    renderDetail();
    $("detail-title").focus();
    readDetail();
    openAudit(a.workspace_id);
  }

  function readDetail() {
    var ws = detailWs;
    if (ws === null) return Promise.resolve(false);
    return Dash.api("GET", WORKSPACES + encodeURIComponent(ws)).then(function (res) {
      if (res.status === 401) { Dash.signedOut(); return false; }
      if (detailWs !== ws) return false;
      if (res.status === 200 && res.data !== null && typeof res.data === "object" && res.data.workspace_id === ws) {
        detailView = res.data;
        renderDetail();
        return true;
      }
      return false;
    }, function () { return false; });
  }

  function closeDetail() {
    if (detailWs === null) return;
    var ws = detailWs;
    detailWs = null;
    detailView = null;
    closeAudit();
    $("admin-detail").hidden = true;
    $("admin-list").hidden = false;
    var b = moreOf[ws];
    if (b !== undefined) b.focus();
    else $("h-page").focus();
  }

  // After a change: the note, the list read again, the page drawn again from it and from its own read.
  function savedNote(parts) {
    return read().then(function (r) {
      if (r === false) return;
      note("detail-note", parts);
      if (r !== true) sayIn($("detail-message"), TEXT.notReloaded);
      // The change's own row, at the top of the workspace's record and of the site's (rework B11).
      if (detailWs !== null) loadAudit(auditParts(false), false);
      loadAudit(auditParts(true), false);
      return readDetail();
    });
  }

  // ---- The question: step 1 chooses, step 2 says what changes ----

  // True when the element and every ancestor up to the question's body are shown.
  function shownIn(e) {
    for (var at = e; at !== null && at.id !== "ed-body"; at = at.parentNode) if (at.hidden) return false;
    return true;
  }
  // Tab's round in the question: the first step's fields that are shown, then its two buttons.
  function editOrder() {
    var list = [];
    if (q !== null && q.step === 1) q.fields.forEach(function (e) { if (shownIn(e)) list.push(e); });
    list.push($("ed-cancel"), $("ed-go"));
    return list;
  }

  function askEdit(spec) {
    if (!free()) return;
    q = spec;
    q.step = 1;
    q.fields = [];
    var opened = editQ.open({ title: q.title, focus: "ed-go", back: function () { return q !== null && q.back ? q.back() : null; }, fallback: "detail-title", onClose: function () { q = null; } });
    if (!opened) { q = null; return; }
    drawStep();
  }

  function fieldIn(body, id, label, input) {
    var l = el("label", "", label);
    l.setAttribute("for", id);
    body.appendChild(l);
    input.setAttribute("id", id);
    body.appendChild(input);
    if (q !== null) q.fields.push(input);
    return input;
  }
  function selectOf(options, value) {
    var s = el("select", "field");
    options.forEach(function (o) { var op = el("option", "", o[1]); op.setAttribute("value", o[0]); if (o[0] === value) op.setAttribute("selected", ""); s.appendChild(op); });
    s.value = value;
    return s;
  }
  function textOf(value, max) {
    var i = el("input", "field");
    i.setAttribute("type", "text");
    i.value = value || "";
    i.setAttribute("maxlength", String(max));
    i.setAttribute("autocomplete", "off");
    i.setAttribute("spellcheck", "false");
    return i;
  }
  function warnBox(text) { return el("p", "warn-box", text); }
  function listOf(head, items) {
    var f = el("div");
    f.appendChild(el("p", "sub", head));
    var ul = el("ul", "change-list");
    items.forEach(function (t) { ul.appendChild(el("li", "", t)); });
    f.appendChild(ul);
    return f;
  }
  // A line of fixed words and names (at the odd places), each name in its own isolated element.
  function lineOf(cls, parts) { var p = el("p", cls); fill(p, parts); return p; }

  function drawStep() {
    var body = $("ed-body");
    body.textContent = "";
    editQ.say("");
    if (q.step === 1) {
      fill($("ed-title"), q.titleParts || [q.title]);
      q.fields = [];
      q.build(body);
      $("ed-cancel").textContent = TEXT.cancel;
      $("ed-go").textContent = TEXT.cont;
      $("ed-go").className = "btn";
      var first = q.fields.length > 0 ? q.fields[0] : $("ed-go");
      first.focus();
    } else {
      var c = q.review();
      fill($("ed-title"), c.title);
      var ba = el("dl", "before-after");
      ba.appendChild(el("dt", "", TEXT.before));
      ba.appendChild(el("dd", "name", c.before));
      ba.appendChild(el("dt", "", TEXT.after));
      ba.appendChild(el("dd", "name", c.after));
      body.appendChild(ba);
      (c.notes || []).forEach(function (n) { body.appendChild(n); });
      $("ed-cancel").textContent = TEXT.back;
      $("ed-go").textContent = c.goText;
      $("ed-go").className = c.danger ? "btn danger" : "btn";
      $("ed-go").focus();
    }
  }

  function editCancel() {
    if (q === null || editQ.isWorking()) return;
    if (q.step === 2) { q.step = 1; drawStep(); return; }
    editQ.dismiss();
  }

  function editGo() {
    if (q === null || editQ.isWorking()) return;
    if (q.step === 1) {
      var problem = q.check();
      if (problem) { editQ.say(problem); return; }
      // A confirmation that rests on the server's own answer reads it first, fresh (rework round 2, D10): it is never shown without it.
      var wait = typeof q.beforeReview === "function" ? q.beforeReview() : null;
      if (wait !== null) {
        var asking = q;
        editQ.busy(true, "ed-go", TEXT.cont);
        setWorking(true);
        wait.then(function (ok) {
          editQ.busy(false, "ed-go");
          setWorking(false);
          if (q !== asking || asking.step !== 1) return;
          if (ok !== true) { editQ.say(Dash.TEXT.failed); return; }
          asking.step = 2;
          drawStep();
        }, function () {
          editQ.busy(false, "ed-go");
          setWorking(false);
          if (q === asking) editQ.say(Dash.TEXT.failed);
        });
        return;
      }
      q.step = 2;
      drawStep();
      return;
    }
    var spec = q;
    editQ.say("");
    editQ.busy(true, "ed-go", TEXT.saving);
    setWorking(true);
    spec.apply().then(function (res) {
      editQ.busy(false, "ed-go");
      setWorking(false);
      if (res !== null && res.status === 401) { Dash.signedOut(); return; }
      if (res !== null && res.status === 200) {
        var parts = spec.done(res.data);
        editQ.close(false);
        $("detail-title").focus();
        return savedNote(parts);
      }
      var code = Dash.errorOf(res);
      // What the server refused, in the question; a name taken or held back goes back to the first step.
      var text = code === "removal_in_progress" ? TEXT.removalFirst : code === "payment_pending" ? TEXT.paymentPending : code === "username_taken" ? TEXT.userTaken : code === "reserved_username" ? TEXT.userReserved : code === "bad_username" ? TEXT.userShape : code === "bad_workspace_name" ? TEXT.nameBad : code === "bad_until" ? TEXT.badDay : code === "bad_ends" ? TEXT.trialBad : res === null ? Dash.TEXT.failed : Dash.failure(res);
      if (code === "username_taken" || code === "reserved_username" || code === "bad_username" || code === "bad_workspace_name" || code === "bad_until" || code === "bad_ends") { q.step = 1; drawStep(); }
      editQ.say(text);
      return read().then(function () { return readDetail(); });
    }, function () {
      editQ.busy(false, "ed-go");
      setWorking(false);
      editQ.say(Dash.TEXT.failed);
    });
  }

  function put(path, body) { return Dash.api("PUT", path, body).then(null, function () { return null; }); }

  // ---- Plan ----

  function grantWords(plan, until) {
    if (plan === "none") return TEXT.noneWord;
    return planName(plan) + TEXT.freeComma + (until === null ? TEXT.noEndLower : TEXT.untilLower + utcDay(until - DAY_MS));
  }

  function askPlan(a, p) {
    var name = typeof a.workspace_name === "string" ? a.workspace_name : "";
    var g = grantOf(p);
    var cur = g !== null && g.active === true ? g : null;
    var sel, how, date, untilBox, howBox, hintLine;
    askEdit({
      title: TEXT.planFor + name,
      titleParts: [TEXT.planFor, name],
      back: function () { return editButton("edit-plan"); },
      build: function (body) {
        body.appendChild(el("p", "sub", TEXT.nowBefore + planSentence(p, a) + TEXT.nowAfter));
        sel = fieldIn(body, "pl-plan", TEXT.plan, selectOf([["none", TEXT.optNone], ["essentials", TEXT.optEssentials], ["personal", TEXT.optPersonal]], cur !== null ? cur.plan : "none"));
        var row = el("div", "row2");
        howBox = el("div");
        untilBox = el("div");
        how = fieldIn(howBox, "pl-how", TEXT.howLong, selectOf([["forever", TEXT.optForever], ["until", TEXT.optUntil]], cur !== null && cur.until !== null ? "until" : "forever"));
        date = el("input", "field");
        date.setAttribute("type", "date");
        var today = startDay(Date.now());
        date.setAttribute("min", isoDay(today + DAY_MS));
        date.setAttribute("max", isoDay(yearsAfter(today, 5)));
        date.value = cur !== null && cur.until !== null ? isoDay(cur.until - DAY_MS) : isoDay(today + 180 * DAY_MS);
        fieldIn(untilBox, "pl-date", TEXT.lastDay, date);
        row.appendChild(howBox);
        row.appendChild(untilBox);
        body.appendChild(row);
        hintLine = el("p", "hint", TEXT.lastDayHint);
        body.appendChild(hintLine);
        var sync = function () { var on = sel.value !== "none"; howBox.hidden = !on; untilBox.hidden = !on || how.value !== "until"; hintLine.hidden = untilBox.hidden; };
        sel.addEventListener("change", sync);
        how.addEventListener("change", sync);
        sync();
        if (p.state === "subscribed") body.appendChild(warnBox(TEXT.paysWarn));
      },
      check: function () {
        var until = null;
        if (sel.value !== "none" && how.value === "until") {
          var day = dayOfIso(date.value);
          var today = startDay(Date.now());
          if (day === null || day < today + DAY_MS || day > yearsAfter(today, 5)) return TEXT.badDay;
          until = day + DAY_MS;
        }
        q.next = { plan: sel.value, until: until, day: until === null ? null : isoDay(until - DAY_MS) };
        var before = cur !== null ? grantWords(cur.plan, cur.until) : TEXT.noneWord;
        if (before === grantWords(q.next.plan, q.next.until)) return TEXT.nothing;
        return null;
      },
      // Taking it back: the workspace's own read again as the box opens, so what it leads to and its dates are the server's of now.
      beforeReview: function () { return q.next.plan === "none" ? readDetail() : null; },
      review: function () {
        var n = q.next;
        var before = cur !== null ? grantWords(cur.plan, cur.until) : TEXT.noneWord;
        var notes = [];
        if (n.plan === "none") {
          // Everything in the box from the workspace's own read, made as the box opened (rework round 3, F6): the
          // plan it has now (the before value), whether it pays, its trial's end and what taking it back leads to.
          // What it leads to is the server's answer (take_back), never worked out here: an exempt workspace,
          // the site's own or one with more accounts is on no clock, and gets no read-only or removal box.
          var fresh = detailView !== null && detailView.workspace_id === a.workspace_id ? detailView : null;
          var fp = fresh !== null && fresh.plan !== null && typeof fresh.plan === "object" ? fresh.plan : p;
          var fg = grantOf(fp);
          var fcur = fg !== null && fg.active === true ? fg : null;
          var fbefore = fcur !== null ? grantWords(fcur.plan, fcur.until) : TEXT.noneWord;
          var tb = fresh !== null && fresh.take_back !== null && typeof fresh.take_back === "object" ? fresh.take_back : null;
          if (fp.state === "subscribed") notes.push(el("p", "sub", TEXT.backPaying));
          else if (tb !== null && tb.state === "trial" && typeof fp.trial_end === "number") notes.push(el("p", "sub", TEXT.backTrialBefore + utcDay(fp.trial_end) + TEXT.backTrialAfter));
          else if (tb !== null && (tb.state === "ended" || tb.state === "trial_over") && typeof tb.links_down_at === "number" && typeof tb.removal_day === "number") notes.push(warnBox(TEXT.backEndedA + utcDay(tb.links_down_at) + TEXT.backEndedB + utcDay(tb.removal_day) + TEXT.backEndedC));
          return { title: [TEXT.takeBackBefore, name, TEXT.question], before: fbefore, after: TEXT.optNone, goText: TEXT.takeBack, danger: true, notes: notes };
        }
        notes.push(listOf(TEXT.getList, n.plan === "personal" ? [TEXT.getPerOne, TEXT.getPerTwo, TEXT.getPerThree, TEXT.getBothFour, TEXT.getBothFive] : [TEXT.getEssOne, TEXT.getEssTwo, TEXT.getEssThree, TEXT.getBothFour, TEXT.getBothFive]));
        if (p.state === "subscribed") notes.push(warnBox(TEXT.paysWarn));
        return { title: cur !== null ? [TEXT.changeFreeBefore, name, TEXT.question] : [TEXT.giveBefore, name, TEXT.giveMiddle + planName(n.plan) + TEXT.giveAfter], before: before, after: grantWords(n.plan, n.until), goText: cur !== null ? TEXT.saveChange : TEXT.give, notes: notes };
      },
      apply: function () { return put(WORKSPACES + encodeURIComponent(a.workspace_id) + "/plan", { plan: q.next.plan === "none" ? null : q.next.plan, until: q.next.day }); },
      done: function (data) {
        var line = data !== null && typeof data === "object" && data.plan !== null && typeof data.plan === "object" ? data.plan : null;
        return [TEXT.savedBefore, name, TEXT.savedColon + (line !== null ? planSentence(line, a) : "") + TEXT.savedEnd];
      },
    });
  }

  // ---- Trial end ----

  function askTrial(a, p) {
    var name = typeof a.workspace_name === "string" ? a.workspace_name : "";
    var date;
    askEdit({
      title: TEXT.trialFor + name,
      titleParts: [TEXT.trialFor, name],
      back: function () { return editButton("edit-trial"); },
      build: function (body) {
        body.appendChild(el("p", "sub", TEXT.nowBefore + planSentence(p, a) + TEXT.nowAfter));
        date = el("input", "field");
        date.setAttribute("type", "date");
        var today = startDay(Date.now());
        date.setAttribute("min", isoDay(today + 7 * DAY_MS));
        date.setAttribute("max", isoDay(today + 365 * DAY_MS));
        date.value = isoDay(Math.min(today + 365 * DAY_MS, Math.max(startDay(p.trial_ends_at), today + 7 * DAY_MS) + 30 * DAY_MS));
        fieldIn(body, "tr-date", TEXT.newTrialEnd, date);
        body.appendChild(el("p", "hint", TEXT.trialRange));
        if (p.returning === true) body.appendChild(warnBox(TEXT.returning));
      },
      check: function () {
        var day = dayOfIso(date.value);
        var today = startDay(Date.now());
        if (day === null || day < today + 7 * DAY_MS || day > today + 365 * DAY_MS) return TEXT.trialBad;
        if (day === startDay(p.trial_ends_at)) return TEXT.nothing;
        q.next = day;
        return null;
      },
      review: function () {
        var notes = [el("p", "sub", TEXT.trialMovesA + utcDay(q.next + DAY_MS) + TEXT.trialMovesB)];
        if (p.state === "trial_over") notes.unshift(el("p", "sub", TEXT.trialBackOn));
        if (p.returning === true) notes.push(warnBox(TEXT.returning));
        return { title: [TEXT.trialConfirmBefore, name, TEXT.question], before: utcDay(p.trial_ends_at), after: utcDay(q.next), goText: TEXT.saveChange, notes: notes };
      },
      apply: function () { return put(WORKSPACES + encodeURIComponent(a.workspace_id) + "/trial-end", { ends: isoDay(q.next) }); },
      done: function () { return [TEXT.savedBefore + TEXT.rowTrial + TEXT.savedOf, name, TEXT.savedColon + utcDay(q === null ? 0 : q.next) + TEXT.savedEnd]; },
    });
  }

  // ---- Workspace name ----

  // The server's name rule's hidden characters (src/workspace-name.ts, HIDDEN_RANGES), the same set (rework round 3, F7):
  // the ones in the first plane by a class, and a half of a character alone (the tag characters are text: rework round 4, H7).
  function nameHidden(v) {
    if (/[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\u3164\\ufeff\\uffa0]/.test(v)) return true;
    for (var i = 0; i < v.length; i++) {
      var c = v.charCodeAt(i);
      if (c >= 0xdc00 && c <= 0xdfff) return true;
      if (c >= 0xd800 && c <= 0xdbff) {
        var d = i + 1 < v.length ? v.charCodeAt(i + 1) : 0;
        if (d < 0xdc00 || d > 0xdfff) return true;
        i++;
      }
    }
    return false;
  }

  function askName(a) {
    var name = typeof a.workspace_name === "string" ? a.workspace_name : "";
    var input;
    askEdit({
      title: TEXT.nameFor + name,
      titleParts: [TEXT.nameFor, name],
      back: function () { return editButton("edit-name"); },
      build: function (body) {
        input = fieldIn(body, "ws-name", TEXT.rowName, textOf(name, 80));
        body.appendChild(el("p", "hint", TEXT.nameHint));
      },
      check: function () {
        var v = String(input.value).trim();
        if (v.length < 1 || v.length > 80 || nameHidden(v)) return TEXT.nameBad;
        if (v === name) return TEXT.nothingSame;
        q.next = v;
        return null;
      },
      review: function () { return { title: [TEXT.renameTitle], before: name, after: q.next, goText: TEXT.saveChange, notes: [el("p", "sub", TEXT.renameWhat)] }; },
      apply: function () { return put(WORKSPACES + encodeURIComponent(a.workspace_id) + "/name", { name: q.next }); },
      done: function (data) {
        var now = data !== null && typeof data === "object" && typeof data.workspace_name === "string" ? data.workspace_name : "";
        // The new name once (Alex's approved wording): "Saved. Workspace name: {new name}."
        return [TEXT.savedBefore + TEXT.rowName + TEXT.savedColon, now, TEXT.savedEnd];
      },
    });
  }

  // ---- Username ----

  function squashed(v) { return v.replace(/-/g, ""); }
  function heldBack(v) { var s = squashed(v); return RESERVED_NAMES.indexOf(s) >= 0 || s.indexOf("mythicshot") >= 0; }

  function askUsername(a) {
    var shownName = nameOf(a);
    var wsName = typeof a.workspace_name === "string" ? a.workspace_name : "";
    var input, box;
    askEdit({
      title: TEXT.userFor + shownName,
      titleParts: [TEXT.userFor, shownName],
      back: function () { return editButton("edit-username"); },
      build: function (body) {
        input = fieldIn(body, "us-name", TEXT.rowUsername, textOf(typeof a.username === "string" ? a.username : "", 30));
        input.setAttribute("autocapitalize", "off");
        body.appendChild(el("p", "hint", TEXT.userHint));
        var l = el("label", "chk");
        box = el("input");
        box.setAttribute("type", "checkbox");
        box.setAttribute("id", "us-reserved");
        q.fields.push(box);
        l.appendChild(box);
        l.appendChild(el("span", "", TEXT.allowReserved));
        body.appendChild(l);
      },
      check: function () {
        var v = String(input.value).trim().toLowerCase();
        if (!USERNAME_SHAPE.test(v)) return TEXT.userShape;
        if (v === a.username) return TEXT.nothingSame;
        var reserved = heldBack(v);
        if (reserved && !box.checked) return TEXT.userReserved;
        for (var i = 0; i < shown.length; i++) if (shown[i].id !== a.id && typeof shown[i].username === "string" && squashed(shown[i].username) === squashed(v)) return TEXT.userTaken;
        q.next = v;
        q.reserved = reserved;
        q.allow = box.checked;
        return null;
      },
      review: function () {
        var notes = [el("p", "sub", TEXT.userWhat)];
        if (q.reserved) notes.push(warnBox(TEXT.reservedWarn));
        return { title: [TEXT.userTitle], before: typeof a.username === "string" && a.username !== "" ? a.username : TEXT.noUsername, after: q.next, goText: TEXT.saveChange, notes: notes };
      },
      apply: function () { return put(ACCOUNTS + "/" + encodeURIComponent(a.id) + "/username", { username: q.next, allow_reserved: q.allow === true }); },
      done: function (data) {
        var now = data !== null && typeof data === "object" && typeof data.username === "string" ? data.username : "";
        return [TEXT.savedBefore + TEXT.rowUsername + TEXT.savedOf, wsName, TEXT.savedColon, now, TEXT.savedEnd];
      },
    });
  }

  // ---- The Audit record cards (read-only: nothing here sends anything but a read) ----

  var AUDIT = "/api/v1/admin/audit";
  var AUDIT_CURSOR = /^[A-Za-z0-9_-]{1,100}$/;
  var PART_CURSOR = /^[A-Za-z0-9_-]{1,140}$/;
  // The two cards' parts, each looked up by its own fixed id.
  function auditParts(site) {
    return site
      ? { site: true, filter: $("site-audit-filter"), exportBtn: $("site-audit-export"), message: $("site-audit-message"), table: $("site-audit-table"), rows: $("site-audit-rows"), empty: $("site-audit-empty"), more: $("site-audit-more"), keep: $("site-audit-keep"), csvMore: $("site-audit-csv-more"), csvRange: $("site-audit-csv-range"), csvAgain: $("site-audit-csv-again"), csvNext: $("site-audit-csv-next") }
      : { site: false, filter: $("audit-filter"), exportBtn: $("audit-export"), message: $("audit-message"), table: $("audit-table"), rows: $("audit-rows"), empty: $("audit-empty"), more: $("audit-more"), keep: $("audit-keep"), csvMore: $("audit-csv-more"), csvRange: $("audit-csv-range"), csvAgain: $("audit-csv-again"), csvNext: $("audit-csv-next") };
  }
  // What each card shows: its workspace (null: the whole site), the cursor of its next page, and a token so an old answer is dropped.
  // part: the cursor of the CSV part last asked for (rework round 4, I1 and I2), with more: whether a part comes after it, for the filter partQuery; busy while a part is asked for.
  var auditState = { site: { ws: null, next: null, token: 0, shown: 0, part: null, more: false, partQuery: null, busy: false }, ws: { ws: null, next: null, token: 0, shown: 0, part: null, more: false, partQuery: null, busy: false } };
  function auditStateOf(parts) { return parts.site ? auditState.site : auditState.ws; }

  function auditQuery(parts, before) {
    var st = auditStateOf(parts);
    var q = "?kind=" + (parts.filter.value === "all" ? "all" : "admin");
    if (st.ws !== null && WORKSPACE_ID.test(st.ws)) q += "&workspace=" + encodeURIComponent(st.ws);
    if (typeof before === "string" && AUDIT_CURSOR.test(before)) q += "&before=" + encodeURIComponent(before);
    return q;
  }

  // A time as the record shows it: the UTC day and the minute.
  function auditWhen(ms) {
    var d = new Date(ms);
    var two = function (n) { return (n < 10 ? "0" : "") + n; };
    return utcDay(ms) + " " + two(d.getUTCHours()) + ":" + two(d.getUTCMinutes()) + TEXT.auditUtc;
  }
  function auditWho(r) {
    var w = r.who !== null && typeof r.who === "object" ? r.who : {};
    var name = typeof w.username === "string" ? w.username : "";
    if (w.kind === "server") return TEXT.auditServer;
    if (w.kind === "visitor") return TEXT.auditVisitor;
    if (w.kind === "provider") return TEXT.auditProvider;
    if (w.kind === "app") return TEXT.auditApp;
    if (w.kind === "deleted") return TEXT.auditDeleted + (w.app === true ? TEXT.auditViaApp : "");
    if (w.kind === "account") return (name !== "" ? name : (typeof r.user_id === "string" ? r.user_id : "")) + (w.admin === true ? TEXT.auditAdminSuffix : "") + (w.app === true ? TEXT.auditViaApp : "");
    return "";
  }
  var AUDIT_WHAT = { plan_granted: "auditWhatPlan", trial_end_set: "auditWhatTrial", workspace_renamed: "auditWhatName", username_changed: "auditWhatUser", allowance_set: "auditWhatAllow", account_disabled: "auditWhatDisable", account_enabled: "auditWhatEnable", signin: "auditWhatSignin" };
  function auditWhat(event) { return Object.prototype.hasOwnProperty.call(AUDIT_WHAT, event) ? TEXT[AUDIT_WHAT[event]] : event; }
  function grantWords(plan, until) {
    if (plan !== "essentials" && plan !== "personal") return TEXT.noneWord;
    return planName(plan) + TEXT.freeComma + (typeof until === "number" ? TEXT.untilLower + utcDay(until - DAY_MS) : TEXT.noEndLower);
  }
  function bytesWords(n) { return typeof n === "number" ? Dash.formatBytes(n) : TEXT.planDefault; }
  // The row's detail: the JSON text the server answers, read as one flat object, or an empty one.
  function auditDetail(r) {
    if (typeof r.detail !== "string") return {};
    try { var d = JSON.parse(r.detail); return d !== null && typeof d === "object" && !Array.isArray(d) ? d : {}; } catch (e) { return {}; }
  }
  // Before and After, from the row's detail; empty for an event that records neither.
  function auditValues(r) {
    var d = auditDetail(r);
    var text = function (v) { return typeof v === "string" ? v : ""; };
    switch (r.event) {
      case "plan_granted": return [grantWords(d.plan_was, d.until_was), grantWords(d.plan, d.plan === "none" ? null : d.until)];
      case "trial_end_set": return [typeof d.ends_was === "number" ? utcDay(d.ends_was) : "", typeof d.ends === "number" ? utcDay(d.ends) : ""];
      case "workspace_renamed": return [text(d.before), text(d.after)];
      case "username_changed": return [d.before === null ? TEXT.noUsername : text(d.before), text(d.after)];
      case "allowance_set": return [bytesWords(d.old_bytes), bytesWords(d.new_bytes)];
      case "account_disabled": return [TEXT.active, TEXT.disabled];
      case "account_enabled": return [TEXT.disabled, TEXT.active];
    }
    return ["", ""];
  }
  // The mark beside a Before value the record altered: empty for none.
  function auditBeforeMark(r) {
    if (r.event !== "workspace_renamed") return "";
    var d = auditDetail(r);
    var marks = [];
    if (d.before_withheld === 1) marks.push(TEXT.beforeWithheld);
    if (d.before_blank === 1) marks.push(TEXT.beforeBlank);
    if (d.before_cleaned === 1) marks.push(TEXT.beforeCleaned);
    if (d.before_shortened === 1) marks.push(TEXT.beforeShortened);
    return marks.join(" ");
  }
  // The row as it is stored: the event, the detail's entries and the ids, all as text.
  function auditRecord(r) {
    var parts = [String(r.event)];
    var d = auditDetail(r);
    Object.keys(d).forEach(function (k) { parts.push(k + "=" + JSON.stringify(d[k])); });
    if (typeof r.user_id === "string") parts.push("account=" + r.user_id);
    if (typeof r.workspace_id === "string") parts.push("workspace=" + r.workspace_id);
    if (typeof r.subject === "string") parts.push("subject=" + r.subject);
    return parts.join(" ");
  }
  function auditCell(tr, label, cls) {
    var td = el("td", cls);
    td.setAttribute("data-label", label);
    tr.appendChild(td);
    return td;
  }
  function auditRow(r) {
    var tr = el("tr");
    auditCell(tr, "When", "joined").textContent = typeof r.at === "number" ? auditWhen(r.at) : "";
    var who = auditCell(tr, "Who", "");
    who.appendChild(el("span", "name", auditWho(r)));
    // A deleted account: the username the row recorded for it (its actor), then its id.
    if (r.who !== null && typeof r.who === "object" && r.who.kind === "deleted" && typeof r.who.username === "string" && r.who.username !== "") who.appendChild(el("span", "name", r.who.username));
    if (r.who !== null && typeof r.who === "object" && r.who.kind === "deleted" && typeof r.user_id === "string") who.appendChild(el("span", "rec", r.user_id));
    var what = auditCell(tr, "What", "");
    what.appendChild(el("span", "", auditWhat(r.event)));
    what.appendChild(el("span", "rec", auditRecord(r)));
    var v = auditValues(r);
    var beforeCell = auditCell(tr, TEXT.before, "ba");
    beforeCell.appendChild(el("s", "name", v[0]));
    // An old name the record altered says so beside it (rework round 2, D6): its hidden characters taken out, or withheld as reading like a secret.
    var mark = auditBeforeMark(r);
    if (mark !== "") beforeCell.appendChild(el("span", "rec", mark));
    auditCell(tr, TEXT.after, "ba").appendChild(el("span", "name", v[1]));
    return tr;
  }

  // Reads the first page (or the next, with more) and draws it; a failure says so in the card.
  function loadAudit(parts, more) {
    var st = auditStateOf(parts);
    if (!parts.site && st.ws === null) return Promise.resolve(false);
    st.token += 1;
    var token = st.token;
    var before = more === true ? st.next : null;
    if (more !== true) {
      parts.rows.textContent = "";
      parts.table.hidden = true;
      parts.empty.hidden = true;
      parts.more.hidden = true;
      // The next CSV part stays offered while the card shows the same filter (read again after an edit); another filter or workspace forgets it.
      if (st.partQuery !== auditQuery(parts, null)) {
        st.part = null;
        st.more = false;
        st.partQuery = null;
        parts.csvMore.hidden = true;
      }
    }
    sayIn(parts.message, "");
    parts.more.disabled = true;
    return Dash.api("GET", AUDIT + auditQuery(parts, before)).then(function (res) {
      if (res.status === 401) { Dash.signedOut(); return false; }
      if (token !== st.token) return false;
      parts.more.disabled = false;
      var data = res.status === 200 && res.data !== null && typeof res.data === "object" && Array.isArray(res.data.rows) ? res.data : null;
      if (data === null) { sayIn(parts.message, Dash.failure(res)); return false; }
      keepSentence(parts, data.keep);
      data.rows.forEach(function (r) { if (r !== null && typeof r === "object") parts.rows.appendChild(auditRow(r)); });
      st.next = typeof data.next === "string" && AUDIT_CURSOR.test(data.next) ? data.next : null;
      st.shown = (more === true ? st.shown : 0) + data.rows.length;
      var any = st.shown > 0;
      parts.table.hidden = !any;
      parts.empty.hidden = any;
      parts.more.hidden = st.next === null;
      return true;
    }, function () {
      if (token !== st.token) return false;
      parts.more.disabled = false;
      sayIn(parts.message, Dash.TEXT.failed);
      return false;
    });
  }
  // How long a row is kept, in the record's words: 365 days are 12 months, whole years are years, the rest days.
  function keepWords(days) {
    if (days === 365) return TEXT.twelveMonths;
    return days % 365 === 0 ? days / 365 + TEXT.yearsAfter : days + TEXT.daysAfter;
  }
  // The sentence under the rows, true for this site, as the audit trim's last run says (keep): the periods it keeps
  // rows for, or no period (no run yet, off, or one recorded before it counted them): only the first sentence.
  function keepSentence(parts, keep) {
    var on = keep !== null && typeof keep === "object" && typeof keep.keep_days === "number" && typeof keep.admin_keep_days === "number";
    parts.keep.textContent = !on ? TEXT.keepUnknown
      : parts.filter.value === "all" && keep.admin_keep_days !== keep.keep_days ? TEXT.keepAllBefore + keepWords(keep.admin_keep_days) + TEXT.keepAllMiddle + keepWords(keep.keep_days) + TEXT.keepAfter
      : TEXT.keepBefore + keepWords(parts.filter.value === "all" ? keep.keep_days : keep.admin_keep_days) + TEXT.keepAfter;
    parts.keep.hidden = false;
  }

  // One CSV part of the record (rework round 4, I1 and I2): the server plans it (csv_part, the next numbers of the
  // record's own order after the given one, null: from the start) and the file is that part's range, as a plain download.
  // The page cannot know a download arrived, so it says what was asked for, keeps the part to ask for again, and
  // offers the next one. One at a time: the buttons wait for the plan's answer.
  function downloadPart(parts, after) {
    var st = auditStateOf(parts);
    if (st.busy) return;
    st.busy = true;
    parts.exportBtn.disabled = true;
    parts.csvNext.disabled = true;
    parts.csvAgain.disabled = true;
    var query = auditQuery(parts, null);
    var done = function () {
      st.busy = false;
      parts.exportBtn.disabled = false;
      parts.csvNext.disabled = false;
      parts.csvAgain.disabled = false;
    };
    Dash.api("GET", AUDIT + query + "&csv_part=1" + (after !== null ? "&after=" + encodeURIComponent(after) : "")).then(function (res) {
      done();
      if (res.status === 401) { Dash.signedOut(); return; }
      // Another filter or workspace meanwhile: this part is not what the card shows any more.
      if (query !== auditQuery(parts, null)) return;
      var p = res.status === 200 && res.data !== null && typeof res.data === "object" ? res.data.csv_part : undefined;
      var planned = p !== null && typeof p === "object" && typeof p.part === "string" && PART_CURSOR.test(p.part) && typeof p.rows === "number" && typeof p.first_seq === "number" && typeof p.last_seq === "number";
      if (p !== null && !planned) { sayIn(parts.message, Dash.failure(res)); return; }
      st.partQuery = query;
      if (p === null) {
        // Nothing at all: the file of the header alone. Nothing after the part before it: no newer entries yet, the
        // next part still on offer for later (rework round 5, L2).
        if (after === null) { parts.csvMore.hidden = true; Dash.saveFile(AUDIT + ".csv" + query); return; }
        parts.csvRange.textContent = TEXT.csvNoNewer;
        parts.csvNext.hidden = false;
        parts.csvAgain.hidden = st.part === null;
        parts.csvMore.hidden = false;
        return;
      }
      st.part = p.part;
      st.more = p.more === true;
      Dash.saveFile(AUDIT + ".csv" + query + "&part=" + encodeURIComponent(p.part));
      // What was asked for, as the file's last line says it: how many entries, and their numbers in the record's own
      // order (rework round 5, L1 and L3). The next part is always on offer: entries written since go there (L2).
      parts.csvRange.textContent = TEXT.csvAskedBefore + p.rows + (p.rows === 1 ? TEXT.csvAskedEntry : TEXT.csvAskedEntries) + p.first_seq + TEXT.csvAskedMiddle + p.last_seq + TEXT.csvAskedAfter + (st.more ? "" : TEXT.csvLater);
      parts.csvAgain.hidden = false;
      parts.csvNext.hidden = false;
      parts.csvMore.hidden = false;
    }, function () {
      done();
      sayIn(parts.message, Dash.TEXT.failed);
    });
  }

  function startAudit(site) {
    var parts = auditParts(site);
    parts.filter.addEventListener("change", function () { loadAudit(parts, false); });
    parts.more.addEventListener("click", function () { if (!parts.more.disabled) loadAudit(parts, true); });
    // The file of what the card shows, in parts of at most the server's cap (rework round 2, D1): the server plans each
    // part (csv_part: its newest and oldest entry) and the file is downloaded as exactly the entries between the two,
    // as a plain download. So the file and the next part's start come from the same two entries: an entry written
    // meanwhile is newer than the part, one the trim deleted meanwhile is in neither, and none is in two parts.
    parts.exportBtn.addEventListener("click", function () { downloadPart(parts, null); });
    parts.csvNext.addEventListener("click", function () {
      var st = auditStateOf(parts);
      if (st.part === null || st.partQuery !== auditQuery(parts, null) || parts.csvNext.disabled) return;
      downloadPart(parts, st.part);
    });
    // The same part again (a save cancelled or lost): the same range, the same file.
    parts.csvAgain.addEventListener("click", function () {
      var st = auditStateOf(parts);
      if (st.part === null || st.partQuery !== auditQuery(parts, null) || parts.csvAgain.disabled) return;
      Dash.saveFile(AUDIT + ".csv" + st.partQuery + "&part=" + encodeURIComponent(st.part));
    });
    noRepeat(parts.more);
    noRepeat(parts.exportBtn);
  }
  function openAudit(ws) {
    auditState.ws.ws = WORKSPACE_ID.test(ws) ? ws : null;
    auditState.ws.next = null;
    var parts = auditParts(false);
    parts.filter.value = "admin";
    return loadAudit(parts, false);
  }
  function closeAudit() {
    auditState.ws.ws = null;
    auditState.ws.next = null;
    auditState.ws.token += 1;
  }

  function startDetail() {
    startAudit(false);
    startAudit(true);
    $("detail-back").addEventListener("click", function () { if (!editQ.isOpen()) closeDetail(); });
    $("ed-cancel").addEventListener("click", editCancel);
    $("ed-go").addEventListener("click", editGo);
    ["detail-back", "ed-cancel", "ed-go"].forEach(function (id) { noRepeat($(id)); });
  }
`;
