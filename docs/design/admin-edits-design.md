# Granted plans: setting a workspace's plan by hand on the Admin page

Research of `C:\dev\demo-platform-wt\media` at version 0.1.116 (commit 90edce8), read only. Line numbers are of that commit. The mockup next to this file (`index.html`) shows the proposal; every new sentence is in `new-wording.md`.

## Part 1: how it works today

### 1. Where a workspace stands, and its plan

The one rule is `standingOf` in `src/billing-rules.ts:650-663`, described in the header at `src/billing-rules.ts:31-54`. In order:

1. **subscribed**: Stripe's last read-back says `active`, `trialing` or `past_due` (`isLive`, `LIVE_STATUSES` at :235). A live subscription wins over everything, the exemptions included (:651-655). The dashboard splits it into `subscribed`, `past_due` and `ending` (a cancellation on record) in `stateAnswer` (`src/billing.ts:949-953`). A live status whose period ended more than 3 days ago is `stale` and read back before it is trusted (`trusted`, `src/billing.ts:728-736`).
2. **exempt** (:656 and :659), three ways in: `billing_trial = 0` (made while billing was off: every workspace before migration 0021 and every one a site without billing makes, `newWorkspaceStatement` :443-449); one of its accounts is an admin (`WORKSPACE_IS_ADMIN_SQL` :480); or `storage_allowance_bytes IS NOT NULL AND stripe_subscription_id IS NULL`: "an allowance the admin set by hand that has never had a subscription" (:657-659).
3. **ended**: a lapsed subscription, `canceled` or `unpaid` (:660). Read-only (`isReadOnly` :666).
4. **trial**, or **trial_over** past `trial_ends_at` or 90 days from creation (`TRIAL_MS` :221, `trialEndOf` :465, :661-662). Trial over is read-only.

The **plan** exists only for a subscription. It is stored from Stripe's read-back in `subscription_plan` ('monthly' / 'yearly', migration 0027) and `subscription_plan_personal` (migration 0030), and read as one value by `PLAN_SQL` (:488). `planToStore` (`src/billing.ts:474-491`) decides it, in order: a price id the site sells now; the price's lookup key (`LOOKUP_KEYS` :82-86: `mythicshot_essentials_monthly`, `mythicshot_essentials_yearly`, `mythicshot_personal_yearly`) with the matching period (`PLAN_INTERVAL` :88); the price's product; the plan of the checkout being linked; the plan stored before; else the period. `firstBilled` (`src/billing.ts:151-163`) reads the billing row plus the paid columns of migration 0045 (`subscription_price_id`, `subscription_product_id`, `subscription_amount`, `subscription_currency`, `subscription_interval`; `PAID_COLUMNS_SQL` :570), with fallbacks for databases before 0044 and 0045. Names: `planNameOf` (:417) gives "Mythicshot Personal" for 'personal', "Mythicshot Essentials" for everything else. Teams appears nowhere in the code.

### 2. Everything that depends on plan or standing

| What | Rule today | Where |
|---|---|---|
| Storage allowance | The hand-set number always wins. Otherwise, live Essentials: 5 GiB (`PLAN_BYTES` :215). Exempt: the site default (`STORAGE_ALLOWANCE_BYTES`, possibly no limit), and at least 1 GiB with a live Personal subscription. Live Personal: 1 GiB (`PERSONAL_BYTES` :65). Lapsed: the plan's size. Trial and trial over: 100 MiB (`TRIAL_BYTES` :217). | `allowanceSqlOf` `src/billing-rules.ts:511-522` |
| Connected computers | No billing: no limit. Exempt: **no limit** (null). Subscribed or ended with a known plan: `CONNECTIONS_BY_PLAN[plan]`, 3 for every plan. Trial, or a plan not known: 3. | `src/billing.ts:792-811` |
| Web editors (tour draft, clip, image) | No billing: allowed. Exempt: allowed. Subscribed: allowed if `EDITOR_BY_PLAN[plan]` (true for all three plans), but a change is refused `read_only` while stale. Anything else: `not_in_plan`, answered 402 `editor_not_in_plan`. | `src/billing.ts:763-785`, `src/draft.ts:141-142`, `src/media-file.ts:100-101` |
| Trial stamp | Only on a trial, running or over. | `creditSql` `src/credit.ts:69-87`, `creditRuleOf` :155-165 |
| "Made with Mythicshot" line | Trial, Personal and lapsed: always shown. Essentials and exempt: shown by default, and the workspace may switch it off on Settings (`workspace.credit_line_off`, migration 0031; refused with 409 `credit_line_required` at :239). The site setting `CREDIT_LINE=off` removes it everywhere. | `src/credit.ts:5-11`, :143-165 |
| Own brand (logo, colour) and own stamp | Shown for Essentials (monthly, yearly) and exempt workspaces. Kept but not shown for a trial, Personal or a lapsed subscription (`BRAND_BY_PLAN` :84: personal false). The own stamp follows the brand (header :39-45). | `src/workspace-brand.ts:6-13`, `brandAllowedSql` :102-115, `brandRuleOf` :118-129 |
| Embedding | **Not tied to a plan.** It is a site setting, `EMBEDDING=on`. | `src/embed.ts:17-21` |
| Links down and content removal | Only trials and ended subscriptions of one account are on the clock. Never on it: the admin's, the site's setup workspace, a workspace with more than one account, exempt workspaces, and any workspace with a hand-set allowance, also after it had a subscription (`clockOf` returns null at :142). A trial's links go down when it ends; a lapsed subscription's 30 days later (`LINKS_GRACE_MS`). Content goes on the first full UTC day after 90 days (`REMOVAL_MS`), only after three warnings at 30, 7 and 1 days and only while `BILLING_REMOVAL=on`. | `src/removal-rules.ts:7-16`, `clockOf` :141-157, `linksUpSql` :338-352, `src/billing-sweep.ts:202-223` and :753 |
| Dormant account removal | After content removal, the account is removed 730 days later after four warnings. Same exclusions as above (`dormantClockOf` :178-179). | `src/removal-rules.ts:31-38`, :178 |
| Billing card and notice strip | trial (meter, "Trial ends", "After that", Subscribe), trial over, subscribed or past due (plan title, Next payment, Sold by Link, Manage subscription), ending, ended (dates are left out when not on a clock). **Exempt: no card and no strip at all** (`else return` at `src/dash/billing.ts:344-345` and :433-434). The API answers `state: "exempt"` (`src/billing.ts:938-939`). | `src/dash/billing.ts:307-345`, :387-440, wording :168-208 |
| Subscribe page | Open to every state but a live subscription: checkout refuses only `isLive` with 409 `already_subscribed` (`src/billing.ts:1295`). So an exempt workspace can still subscribe from the address. | `src/billing.ts:1264-1300` |
| `GET /api/v1/me` `stamp_uploads` | True only when the pages show the trial stamp: the same `creditSql` value, read in the same statement. | `src/tours.ts:207-245` |
| Monitor digest plan name | Live: the paid plan. Ended: "ended". Trial clock: "trial". Exempt or a hand-set allowance: "no plan". | `src/monitor-digest.ts:60-65` |

The rule is written several times, in TypeScript over a row and in SQL folded into the public pages' one lookup (credit, brand, links up, allowance, sweep candidates). Tests hold each pair together (`test/credit.test.ts`, `test/workspace-brand.test.ts`). Any change has to touch every copy.

### 3. The Admin page today

`src/dash/admin.ts` (mockups 9 and 10 plus the invites set). It has a summary line, the "Invite someone" card, Open invites, the Accounts table and the Scheduled jobs card (`src/dash/admin-jobs.ts`). The Accounts table has these columns: Account (username, Admin / Deleting / Removing content / Disabled tags, email), Workspace, Tours, a usage bar, Used (with "Over"), Allowance, Joined, Terms, and More. **It has no plan or billing column, and there is no per-workspace detail view.** The More menu and its dialogs are the only "detail" (`entriesOf` :683-701, `row` :703-780).

| Action | Route | Audit event |
|---|---|---|
| List | `GET /api/v1/admin/summary`, `GET /api/v1/admin/accounts` (`src/admin-api.ts:120-243`) | none |
| Set allowance | `PATCH /api/v1/admin/workspaces/:id` with `{"storage_allowance_bytes": n or null}`, the one field accepted (:253-307) | `allowance_set` {old_bytes, new_bytes} (:294) |
| Disable / Enable | `POST /api/v1/admin/accounts/:id/disable` and `/enable` (`src/account-removal.ts:512`, :576) | `account_disabled`, `account_enabled` |
| Delete | `GET .../:id/removal`, `DELETE /api/v1/admin/accounts/:id` (:673, :697) | `account_deleted` |
| Undo removal | `POST .../:id/undo-removal` (:618) | `account_removal_undone` |
| Invites | `POST/GET /api/v1/admin/invites`, `.../:id/resend`, `DELETE .../:id` (`src/invites.ts:222-360`) | `invite_sent`, `invite_resent`, `invite_cancelled` |

Every admin route uses `requireAuth(..., { admin: true })`. A member, a token, no credential, a missing anti-forgery header or another origin all get the same 404 `not_found`, and so does a malformed or unknown workspace id (`src/admin-api.ts:16-24`, :78-81). The audit writer accepts only ids, whole numbers, nulls and short lowercase words (`src/audit.ts:6-12`), so free text (a workspace name, a username with a hyphen) can never go into it today.

Admin CLI (`src/node/admin.ts:232-280`): first-admin, signin-link, change-email, mail-check, audit, terms, billing-sweep, storage-sweep, audit-trim, audit-hold, r2-check, monitor, tick, jobs-stop, files-copy. There is **no command for an allowance or a plan**.

### 4. What a hand-set allowance does today

Update (rework round 6, M6, the owner's decision): an allowance set by hand now makes the workspace exempt whatever its subscription's state, canceled, unpaid, incomplete or paused included; a live subscription still wins, with the allowance as its storage. The section below describes the rule before that change.

Setting any allowance (even the same as the standard one) on a trial workspace that never had a subscription makes it **exempt** at once (`src/billing-rules.ts:659`). It then gets:

- the hand-set size, not a plan's size;
- **no limit on connected computers** (more than any plan, `src/billing.ts:807`);
- the web editors;
- no trial stamp, and the line can be switched off (an Essentials-level credit);
- its own brand and own stamp;
- links never down, never on the content or dormant removal clock (`clockOf` :142);
- `stamp_uploads` false;
- **no Billing card and no notice**. The holder sees nothing about billing, but can still open the Subscribe page and pay;
- "no plan" in the monitor digest.

So exempt is **Essentials or more** for every feature (more for computers and size). Nothing in it is tied to a named plan, so exempt cannot express "Personal". The admin page does not say that setting an allowance had this effect.

A trap: once such a workspace has subscribed, `stripe_subscription_id` is never cleared. The hand-set exemption is then gone for good. If the subscription lapses, the workspace is **ended and read-only** whatever its allowance, with no removal dates (no clock, because of the allowance). Clearing the allowance afterwards puts it back on the trial or ended clock.

### 5. Interplay with Stripe today

- Webhooks and heals write only the Stripe columns: `storeSubscription` (`src/billing.ts:564`, its UPDATE at about :625) records `billing_changed`. Only the admin route writes `storage_allowance_bytes` (`src/admin-api.ts:291`). No webhook overwrites what an admin set, but a live status always beats the exemption in `standingOf`.
- A hand-set allowance on a subscribed workspace changes only the size (the allowance wins in every state).
- The `billing-prices` monitor check (`src/monitor-checks.ts:684-699`) watches `billing_price_mismatch` rows: a price charged that differs from what was shown or stored. A workspace that pays nothing is never in it, so a granted plan cannot trip it, as long as no grant ever writes the price columns.

## Part 2: the proposal, a granted plan

### Data (migration 0050_granted_plan.sql)

Nullable columns on `workspace` only. Nothing is dropped or rebuilt, and older statements still run:

| Column | Meaning |
|---|---|
| `granted_plan TEXT CHECK (granted_plan IS NULL OR granted_plan IN ('essentials', 'personal'))` | The plan the admin gave. Null means none was ever given. |
| `granted_until INTEGER CHECK (granted_until IS NULL OR granted_until > 0)` | When it ends (ms, the start of the UTC day after the chosen date). Null means no end. "Take back" sets it to now instead of clearing the plan (see below). |
| `granted_at INTEGER` | When it was given, for the Admin page ("since"). |

There is no note column: the owner decided a plan needs no label. Who got a plan, when and until when is in the audit record (below), which is enough for a promotion's short list of friends or an invite or VIP list.

A Teams plan later needs a new CHECK, which in SQLite means a table rebuild. If Teams is near, allow `'teams'` in the CHECK now and have the app refuse it until it exists.

### How it fits into `standingOf`

Add one standing: `{ kind: "granted", plan: "essentials" | "personal", until: number | null }`. "Granted" means `granted_plan` is set and (`granted_until` is null or later than now). It goes **second**: after a live subscription, before exempt. Exempt is not reused: exempt means "everything, no plan", and a Personal grant must have Personal's limits.

In every rule, an active grant behaves exactly like a live subscription of that plan, with Essentials read as `monthly` in the `*_BY_PLAN` tables. In SQL that is one shared fragment, "paid now" = live status OR active grant, with "plan now" = `PLAN_SQL` falling back to the granted plan. Each SQL rule then changes in one place.

| Rule | Granted Essentials | Granted Personal |
|---|---|---|
| Storage | 5 GB (a hand-set allowance still wins) | 1 GB (same) |
| Connected computers | 3 (`CONNECTIONS_BY_PLAN`) | 3 |
| Web editors | allowed | allowed |
| Trial stamp | none | none |
| "Made with Mythicshot" | on by default, can be switched off | always shown |
| Own brand and own stamp | shown | kept, not shown |
| Embedding | site setting, as today | as today |
| Links and content removal | never on the clock while the grant lasts | same |
| Billing card | new state `granted` (below) | same |
| `stamp_uploads` | false | false |
| Digest plan name | `granted essentials` | `granted personal` |

The time has to reach the SQL. `linksUpSql` already writes `now` into its text as a checked whole number. `allowanceSqlOf`, `creditSql` and `brandAllowedSql` would do the same, which changes their signatures and their callers (page lookups, `/me`, uploads). This is the biggest part of the work.

### What the account holder sees

`GET /api/v1/billing` answers `state: "granted"`, `plan` (the plan's name), `granted_until` (ms or null), `days_left` (null without an end), the usual `used_bytes` and `allowance_bytes`, and `manage` only if a Stripe customer exists. It never says who gave the plan.

Billing card: title "Mythicshot Essentials, free" (or Personal), the usage meter, Price: Free, Free until (a date, or "No end date"), and one plain sentence saying there is nothing to pay. There is no Subscribe button and no notice strip. 14 days before an end date, a quiet notice strip and a Subscribe button appear.

### When the date passes, or the admin takes it back

Taking back sets `granted_until = now`, so both cases are one path. A grant that has ended falls back to:

1. a live subscription, if there is one (unchanged);
2. **the trial, if its trial clock still has days left** (a grant given and taken back within the 90 days);
3. otherwise **ended from the grant's end**: read-only like a lapsed subscription, links stay up 30 days after the end, and content is removed on the first full UTC day after 90 days, only after the usual three warnings (30, 7, 1 days) and only with `BILLING_REMOVAL=on`. The size stays the granted plan's, so nothing becomes "over".

Content is never deleted earlier than for a paying subscriber who cancelled, and never without the three warnings. In SQL this is the lapsed branches reading "lapsed status OR ended grant", with the end time being the later of the subscription's end and `granted_until`.

Why not "back to the trial" in every case: for a workspace older than 90 days the trial ended long ago. Its links would go down the moment the grant ends, and the trial's 100 MB would leave it "over".

### If they subscribe meanwhile

**Recommendation: a real subscription wins, and the grant is kept but dormant.** `standingOf` already puts a live subscription first, so neither the webhook nor the checkout changes. Nothing touches the money path, and nothing set by the admin disappears without being seen. If the subscription later ends while the grant still lasts, the grant takes over again. The "ending" card then adds one row, "After that: Mythicshot Essentials, free, until 1 June 2027". The Admin page shows "Pays monthly, free plan waits" so the admin can take it back.

Clearing it instead would need a write in `storeSubscription` (the money path) and loses the admin's intent (for example a partner who paid for a while and should get the free plan back).

Giving a plan on top of a live subscription is allowed, with a warning in the confirmation. The grant never cancels or changes a Stripe subscription: the person keeps paying until they cancel it themselves on Stripe's page.

### Audit

New event `plan_granted` with detail `{ plan: "essentials" | "personal" | "none", plan_was: same, until: ms or null, until_was: ms or null }`, plus `userId` = the admin, `workspaceId` and `subject` = the workspace. The write and the audit row are one batch, guarded as `allowance_set` is: written only when a column changed, and retried on a concurrent change. Taking a plan back is `plan: "none"` with `until` = the moment it was taken back. See "Everything audit-logged" below for the common format.

### API and admin page

- `PUT /api/v1/admin/workspaces/:id/plan` with exactly `{"plan": "essentials" | "personal" | null, "until": "YYYY-MM-DD" | null}`. `null` for plan means take back. `until` is a UTC day from tomorrow up to 5 years ahead (the plan lasts to the end of that day).
- It answers the workspace's new plan line, the same shape the list gives.
- `GET /api/v1/admin/accounts` gains a `plan` object per row: `state`, `name`, `pays` (monthly / yearly / null), `trial_ends_at`, and `granted` `{plan, until, at}`.
- On the page: a new **Plan** column in the Accounts table, and the Plan row of the workspace's Edit area (below). The question has a dropdown "Plan" (No free plan, Mythicshot Essentials free, Mythicshot Personal free) and a dropdown "How long" (No end date, Until a date) with a date field, then a confirmation step. It is built with createElement and textContent like the rest of the page.

### Admin CLI (self-hosted sites with billing)

- `plan --workspace <workspace id> essentials|personal|none [--until YYYY-MM-DD]`: the same rules and the same audit row. As the CLI's other rows do, it records under the operator's fixed actor id (`OPERATOR_ACTOR`, `src/jobs.ts:439`, used by `jobs-stop` at :451) with `by: "cli"`.
- `plan list`: workspaces with a granted plan, their plan and end date. Ids, plans and dates only, never an address.

### A site without billing

Every workspace there is already exempt with everything, so none of this exists. The route is not registered (the app's own 404), the menu has no Set plan entry and the column is not shown. The CLI prints "This site has no billing, so every workspace already has everything." and changes nothing. Migration 0050 still runs (nullable columns), so turning billing on later finds them ready.

### Isolation and safety

- Admin session only, through `requireAuth(..., { admin: true })`, with the origin and anti-forgery header check every admin change has. Anything else, and an unknown or malformed id, gets the one 404 `not_found` of the other admin routes.
- The grant writes only the four `granted_*` columns. It never writes the Stripe columns, the price columns or the allowance, and webhooks never write the `granted_*` columns. The `billing-prices` check cannot see a grant.
- **Refused while it would hide a problem:**
  - the account's delete or the billing sweep's content removal is under way (an `account_removal` row: 409 `removal_in_progress`, "Finish or undo the removal first");
  - a first payment is being confirmed (`incomplete` status or an open checkout: 409 `payment_pending`).
  - It is also not offered for the admin's own workspace or a workspace made before billing: both already have everything, and the dialog says so.
- A workspace with removal warnings already sent can be given a plan: that is the point for a company account. Its clock stops, the Billing card changes at once, and no further warnings go out. The audit records it.

### Open decisions for the owner (Part 2 only; the full list is at the end)

1. **What happens when a free plan ends?** Recommended: back to the trial if it still has days, otherwise like a cancelled subscription (read-only, links up 30 days, content removed after 90 days and three warnings). Alternatives: always back to the trial (links can go down at once), or never end on its own (the date is only a reminder).
2. **Subscribing while on a free plan.** Recommended: the subscription wins and the free plan waits and comes back if they stop paying. Alternative: subscribing clears the free plan for good.
3. **Keep "an allowance set by hand means free"?** Recommended: keep it for now so nothing changes for existing workspaces, but show it in the Plan column as "Free, allowance set by hand". Later, convert those workspaces to granted Essentials with no end and remove the rule in one release.
4. **Warning before a free plan ends.** Recommended: a notice strip and a Subscribe button from 14 days before, and no new mail in the first version. Alternative: one mail 7 days before.
5. **Does the holder learn who gave the plan?** Recommended: the card says the plan is free and there is nothing to pay. It does not say "given by the admin".
6. **Connected computers on a free plan.** Recommended: the plan's number (3), like a subscriber. If the company account needs more, raise the allowance or use the admin's own workspace.
7. **Longest end date.** Recommended: any day up to 5 years ahead, plus "No end date".
8. **Admin reminder.** Recommended: the monitor's daily digest lists free plans ending in the next 7 days (ids and dates only).

### Smallest build order

Migration 0050 (granted_* columns; nothing else needs a column: the trial end uses 0044's `trial_ends_at`, and the audit change is code only), then the audit writer's two text exceptions and the viewer route, then the `standingOf` case and the shared SQL fragments, then the edit routes, then the Admin column, workspace page and questions, then the Billing card state and the two mails, then the CLI. Tests: every TypeScript and SQL pair is held together for the new standing, 404 isolation for each new route, the refusals, and that each edit writes exactly one audit row with before and after.

## Part 2b: the Edit area for one workspace

### Research: what can be edited today, and by whom

| Field | Who can change it today | Where |
|---|---|---|
| Workspace name | **Nobody.** It is set once: by setup for the site's first workspace (1 to 80 characters, `src/setup.ts:187-193`), and as the **username** for every workspace made by sign-up or an invite (`src/signup.ts:325`, `src/invites.ts:439`). No statement in the code updates it (the only `UPDATE workspace SET name` is the guard trick in `src/admin-api.ts:291`, which never changes the value). | |
| Username | **Nobody, after it is chosen.** It is chosen at sign-up or when accepting an invite, and the pages say "it cannot be changed later" (`src/signup-words.ts:83`, `src/signin/accept.ts:64`, `src/docs/openapi.ts:1047`, :1061). `first-admin` sets one for the admin (`src/admin.ts:87`). The setup owner and older accounts may have none. The rule (`parseUsername`, `src/usernames.ts:74-90`): 3 to 30 characters, a lowercase ASCII letter first, then letters, digits and single inner hyphens; refused if it equals a reserved name with the hyphens removed (`RESERVED_NAMES` :27-43) or holds "mythicshot" anywhere (`PRODUCT_NAME` :57, :87). Uniqueness ignores hyphens: database triggers `user_username_plain_insert` and `user_username_plain_update` (migration 0044, lines 58-59). | |
| Email address | **The account holder**, through the mailed confirmation link (`src/email-change.ts`, audit `email_change_requested` and `email_changed`). **The operator**, on the server only, with `change-email --username <name> --email <address>` while `RECOVERY_LINKS=on` (`src/admin.ts:189`, audit `email_changed_on_server`). Never from the web Admin page. | |
| Storage allowance | The admin, on the Admin page (`PATCH /api/v1/admin/workspaces/:id`, audit `allowance_set` with old and new bytes). | `src/admin-api.ts:253-307` |
| Connected computers | The account holder, on the Connections page (rename and revoke, audit `token_renamed` and `token_revoked`). The admin sees the count only, in the Delete question (`src/account-removal.ts:673-679`). | |
| Trial end | **Nobody.** `workspace.trial_ends_at` (migration 0044) is written only at creation, for an address that had a trial before (the trial ends the moment the workspace is made, `newWorkspaceStatement` `src/billing-rules.ts:447`). Otherwise the trial is 90 days from creation. | |
| Disabled state | The admin (Disable and Enable, audit `account_disabled`, `account_enabled`); the billing sweep disables during a content removal (`by: "billing_sweep"`). | `src/account-removal.ts:512-591` |

### Proposal: one workspace's page on the Admin page

The More menu of an account gets **Edit workspace** in place of Set allowance. It opens that workspace's page (the mockup's detail view), with Back to accounts, the workspace name as heading, the account's username, email and join date under it, then two cards:

**Edit**, one row per field, each with **Change**. Every Change opens one question with two steps: choose, then a confirmation that shows exactly Before and After and what else that changes. Then Save.

| Row | Editable? | Rule | What it touches |
|---|---|---|---|
| Plan | yes | Part 2 above | Everything in the Part 2 table |
| Trial ends | only while on the trial clock: a trial or trial over, no subscription, no free plan | A new last day from **7 days ahead to 1 year ahead**, stored in the existing `trial_ends_at`. No new column. | The trial standing, the links (a trial that was over runs again and its links work again at once), the removal day, and the Billing card and notice |
| Workspace name | yes | 1 to 80 characters, trimmed, no hidden characters: setup's own rule | See "Workspace name" below |
| Username | yes | See "Username" below | See below |
| Storage allowance | yes (as today) | As today: a size, or empty for what the plan gives. It now gets the same confirmation step as the other rows. | As today |
| Account (Active or Disabled) | yes (as today) | The existing Disable and Enable questions and wording | As today |
| Connected computers | **no**, shown only | The account holder manages them | |
| Email address | **no**, shown only | See "Email address" below | |

**Audit record** for that workspace, newest first. It has a "Show" dropdown (Admin actions, Everything) and Download as CSV. There is no control that changes or deletes an entry.

### Trial end: details

- **Removal dates.** The removal day of a trial is the first full UTC day after the trial end (`clockOf`, `src/removal-rules.ts:146-148`). Warnings count only for **this** removal day (`planOf` :268). Moving the trial end moves the removal day. Warnings already sent for the old day no longer count, so three new warnings (30, 7 and 1 days before) must go out before anything is removed. Content can never go sooner than 30 days after the first new warning. That is why the shortest new end is 7 days ahead: links go down on the trial's end, and the person needs a week's notice of that. The notice strip shows the new date at once.
- **The one-trial-per-address record** (`trial_used`, `trialUsedStatement` `src/signup.ts:201-206`) is written only when an account is **removed**. It keeps the earliest trial start, and the record expires 12 months after the removal (`TRIAL_USED_KEPT_MS` :61). Changing a trial end does not touch it. A workspace whose address had a trial before starts with its trial already over (`trial_ends_at` = creation). Setting a date there **gives a second trial on purpose**, which suits a promotion. The question says so ("This address had a trial before. Setting a date gives it another one."), and the audit row records `returning: 1`.
- **Not offered** with a live subscription or a free plan: the trial does not count there.
- **Audit:** `trial_end_set` with `{ ends, ends_was, returning }` (ms numbers).

### Workspace name: details

- **Where the name shows today:** the Account page's Workspace row and the session answer (`src/signin.ts:318`, :449); `GET /api/v1/me` `workspace` (`src/tours.ts:240`), which Mythicshot for Windows reads; the connect answer when the app signs in (`src/connect.ts:451`); the Admin list; the low storage mail (`src/storage-mail.ts:147`); the data export (`src/export.ts:154`); the removal mail's list of what is kept (`src/removal-mail.ts:26`).
- **Not on any public page:** the tour page, the shared image and clip pages and the embed read the brand and credit, never `workspace.name`.
- **What a rename does to a connected app:** the app knows a profile by the workspace's **id** (`Identity::by_ids`, `crates/app/src/profiles.rs:214-224`), so nothing breaks and no new sign-in is needed. Its next `/api/v1/me` updates the stored workspace name, which is shown on the profile's detail line (:650-677). The profile's own display name was set once from the old workspace name, and it stays as it is ("named" profiles are never renamed by the app).
- **Links do not change:** tour, image and clip addresses never contain the workspace name.
- **The holder is told:** one mail (proposed wording in `new-wording.md`), and the Account page shows the new name.
- **Audit:** `workspace_renamed` with `{ before, after }` as text. This needs the audit change described below.

### Username: details

- **What it touches:** the top bar and the Account page; the inviter's name in invite mails (`src/mail.ts:355-373`); the email-changed mail (:402-404); the connect answer the app shows at sign-in as "confirmed by" (`src/connect.ts:452-454`), for later sign-ins only (the app keeps what it was told); the data export; the Delete question, which asks for the username to be typed (`src/account-removal.ts:77`, :484-497). It is **not** in any tour link or public page (`src/usernames.ts:4`), and it is **not** how anyone signs in (sign-in is by email link, `src/accounts.ts:71-72`). Links already shared keep working.
- **Safest rule.** The shape rule and the hyphen-blind uniqueness stay, always: the database triggers enforce uniqueness anyway. Only the reserved-name rule can be overridden, by an admin, one account at a time, with a box ticked in the question: "Allow a name the site holds back, such as one with "mythicshot" in it". A warning follows: "Give it only to an account the site runs." The override is recorded in the audit (`reserved_allowed: 1`). It is not stored on the account: the next self-service path that checks a name is sign-up, and that never sees an existing name. An account with no username can be given one.
- **"It cannot be changed later"** stays true for the account holder, who still has no way to change it. Recommended: keep the wording.
- **The holder is told** by one mail, because the name is "how you appear here".
- **Audit:** `username_changed` with `{ before, after, reserved_allowed }`. A username with a hyphen is not a "word" to today's audit writer, so this needs the audit change below.

### Email address: not editable by an admin

The email address is the account's only way to sign in (`src/accounts.ts:71-72`). Changing it on the web Admin page would hand the account, its tours and any subscription to whoever reads the new mailbox, with nobody confirming it. The code already has the two safe paths: the holder's own change, confirmed by a link to the new address with a notice to the old one (`src/email-change.ts`), and the operator's server-only recovery command with `RECOVERY_LINKS=on` (`src/admin.ts:189`, audited). The Edit area shows the address with "Only they can change it, from their Account page. It is how they sign in."

### API

One route per field, each with the same isolation as every admin route (admin session only, origin and anti-forgery header, the one 404 for anything else including an unknown id), each a single-field JSON body, each answering the workspace's row:

- `PUT /api/v1/admin/workspaces/:id/plan` (Part 2)
- `PUT /api/v1/admin/workspaces/:id/trial-end` `{"ends": "YYYY-MM-DD"}`
- `PUT /api/v1/admin/workspaces/:id/name` `{"name": "..."}`
- `PUT /api/v1/admin/accounts/:id/username` `{"username": "...", "allow_reserved": true|false}`
- `PATCH /api/v1/admin/workspaces/:id` (allowance) and the disable and enable routes: unchanged

Each write and its audit row are one batch, guarded so the row's "before" is the value really replaced (the pattern of `allowance_set`, `src/admin-api.ts:280-300`). A change that changes nothing writes nothing. A rename or username change during an account's removal is refused (409 `removal_in_progress`), as the plan is.

## Part 2c: everything audit-logged

### Research: the audit record today

- **Table** `audit` (migration 0008, lines 107-116): `id, at, event, user_id, workspace_id, subject, detail` (JSON at most 1000 bytes), STRICT, indexed by time. One writer, `src/audit.ts`. The detail holds at most 8 entries of whole numbers, nulls and short lowercase words (`[a-z][a-z0-9_]{0,39}`, :162). Anything else, including free text, a hyphenated username or any name, is refused with an error (`detailText` :206 onward). The only exception is one event's storage key (`direct_put_unreadable`).
- **Viewer:** none on the web. The operator's CLI `audit [--last <n>]` prints the last n rows (`src/node/admin.ts:242-243`, :575). The Admin page has no audit view.
- **Retention:** rows are deleted only by the audit trim (`src/audit-trim.ts`). It deletes rows older than `AUDIT_KEEP_DAYS` (default 365, from 30 to 3650), only while `AUDIT_TRIM=on`. **Without that setting nothing is ever deleted.** Rows of a workspace put on hold (`audit-hold`, migration 0029) are never trimmed.
- **Deleted accounts:** an account's delete removes its sessions, tokens, memberships and its user row, but **not its audit rows** (`src/account-removal.ts:236-256`; the trim is the only deleter). The rows survive, but they then name an id that resolves to nobody. The record does not say who the deleted account was.
- **Before and after:** only `allowance_set` stores both (old_bytes, new_bytes). `account_disabled` and `account_enabled` imply them. Plan changes, renames and username changes do not exist yet.
- **Admin actions logged today:** `allowance_set`; `account_disabled`, `account_enabled`, `account_deleted`, `account_removal_undone`; `invite_sent`, `invite_resent`, `invite_cancelled`; `job_schedule_changed`, `job_paused`, `job_resumed`, `job_run_queued`, `job_trial_queued`, `jobs_started`, `jobs_stopped`; from the CLI `first_admin`, `signin_link_printed`, `email_changed_on_server`, `audit_hold_on`, `audit_hold_off`, `storage_mail_claim_cleared`, `billing_warning_claim_cleared`, `audit_trimmed`.

### Admin and operator actions that are NOT logged today

1. **Starting a delete.** The first `DELETE /api/v1/admin/accounts/:id` that begins removing files writes an `account_removal` row with `started_by` (`src/account-removal.ts:717-727`), but no audit row. `account_deleted` is written only when the last batch finishes (:242), and the `account_removal` row is deleted with it. A delete that was started and never finished leaves no audit entry. **Fix:** an `account_delete_started` row in the same statement batch.
2. **Publishing terms** (`terms publish`, `src/terms.ts:431`). The version row has its own time, but no audit row says who published it. **Fix:** `terms_published` with the version's id.
3. **`monitor --forget-safety-copy`**, **`files-copy`** (it can delete files at the destination with `--remove-extra`), **`r2-check`** (it writes and deletes probe files), **`mail-check --send-to`**. These are operator commands on the server, not Admin page actions, but files-copy with `--remove-extra` removes data. **Fix:** at least `files_copied` with counts and the remove flag, and `safety_copy_forgotten`.
4. Reading the Accounts list (which shows every email address) is not logged. Reads are not logged anywhere in the product. This is listed for completeness; no change is recommended.

### Proposal: the audit entry format for admin edits

Every admin edit writes one row in the same batch as the change:

| Column | Holds |
|---|---|
| `at` | When (ms, UTC) |
| `event` | `plan_granted`, `trial_end_set`, `workspace_renamed`, `username_changed`, `allowance_set` (as today), `account_disabled` / `account_enabled` (as today) |
| `user_id` | The admin's account id (or the operator's fixed id for the CLI, with `by: "cli"` in the detail) |
| `workspace_id` | The workspace edited |
| `subject` | The workspace (or the account, for a username) |
| `detail` | The field's value **before and after**: `plan`/`plan_was` + `until`/`until_was`; `ends`/`ends_was` + `returning`; `before`/`after` (text) for a name; `before`/`after` + `reserved_allowed` for a username; `old_bytes`/`new_bytes` for the allowance |

What must change so the record can prove all actions:

1. **Text before and after for names.** Allow free text in `detail` for exactly two events, as `direct_put_unreadable` is allowed its key: `workspace_renamed` (each value checked by setup's workspace-name rule, at most 80 characters) and `username_changed` (each value checked by `parseUsername`'s shape rule, or null). Everything else stays words and numbers. The 1000-byte limit holds two 80-character names with room to spare.
2. **Who acted, readable after the fact.** Add `actor` (the admin's username at that moment) to the detail of every admin edit. The `user_id` alone resolves to nobody once an account is gone. The same goes for `account_deleted`: add the deleted account's username (or null), so "who was deleted" survives the delete. That is personal data kept for the audit's retention; see the decisions below.
3. **Admin actions kept for the full retention, whatever happens to the account.** This is true already (deletes never touch `audit`). Write it down in the audit's header, and add a test that a delete leaves the workspace's admin rows in place.
4. **A viewer on the Admin page.** Read-only: `GET /api/v1/admin/audit?workspace=<id>&kind=admin|all&before=<cursor>`, admin session only, the same 404 for everything else, paged. It shows the workspace page's Audit record card and a site-wide version under the Accounts card. Each row: When, Who (the actor's username, or "Deleted account" + id), What, Before, After, and the raw record line. **There is no route that edits or deletes a row, and none is ever added.** The trim stays the only deleter.
5. **Export:** Download as CSV of what the viewer shows (all pages, the same filter), and `audit --admin [--workspace <id>] --csv` on the CLI.
6. **Retention for admin rows:** `AUDIT_TRIM` is off unless set, so today nothing is trimmed. If the owner turns the trim on, keep admin events longer than the default 365 days: a second setting `AUDIT_ADMIN_KEEP_DAYS`, default 2555 (7 years), applied to the admin events only. See the decisions.
7. **Close the gaps** listed above (delete started, terms published, files-copy, forget-safety-copy).

8. **The "about to do this" row (0.1.119, the owner's yes of 9 Dec 2026).** Where an action that deletes or replaces customer data cannot hold the act and its record in one database write, because the act happens elsewhere (at Stripe, in the buckets), an `action_started` row is written before it acts and the result row after. A crash between the two leaves proof the act was started; with no started row, Stripe is asked to change nothing (it may still be read). It holds the action (`action`: `subscription_cancel`, with `checkout` 1 for a paid checkout's subscription; `checkout_expire`; `invoices_void`; `files_copy` with `from`, `to` and `remove_extra`) and who (`actor`, the admin's username, or `by`: `billing_sweep` or `cli`). An admin's own row is an admin action; the billing sweep's is not, by the same rule as its other rows. Actions whose change and record are one database write (renames, username changes, plans, trial ends, allowances, disable and enable, undo) need none: the batch holds both or neither. An admin's delete records `account_delete_started` in the write that records the removal, before anything is deleted, which is its started row. The result row of a cancel is written with an id chosen before its first try, and written again with that id when its guard fails, never read first: the id taken means the first try was committed.

Nothing on a database can be made truly impossible to change by someone with the server's files. "Cannot be edited" means: no route or command of the product edits or deletes a row except the trim, and the trim records itself (`audit_trimmed`). For stronger proof later, the monitor's daily digest could include a count and a running hash of the day's admin rows, mailed to the operator, so a silent edit would show. That is not proposed for the first version.

## Decisions for the owner (all, with recommendations)

1. **When a free plan ends:** back to the trial if it still has days, otherwise like a cancelled subscription (read-only, links up 30 days, content removed after 90 days and three warnings). *Recommended.*
2. **Subscribing while on a free plan:** the subscription wins, and the free plan waits and comes back if they stop paying. *Recommended.*
3. **"An allowance set by hand means free":** keep it for now and show it in the Plan column; later, convert those workspaces to granted Essentials and remove the rule. *Recommended.*
4. **Warning before a free plan ends:** a notice strip and a Subscribe button from 14 days before; no new mail. *Recommended.*
5. **Is the holder told who gave the plan?** No: the card says it is free and that there is nothing to pay. *Recommended.*
6. **Connected computers on a free plan:** the plan's 3. *Recommended.*
7. **Longest free plan:** 5 years, or no end. *Recommended.*
8. **Trial end range:** from 7 days ahead to 1 year ahead, extending or shortening. Shortening below 7 days is refused. *Recommended.*
9. **A second trial for an address that had one** (by setting a trial end): allowed, with the warning and `returning: 1` in the audit, for promotions. *Recommended.* Alternative: refuse it.
10. **Reserved usernames:** an admin may override only the reserved-name rule, one account at a time, with the box and the warning; shape and uniqueness always apply. *Recommended.*
11. **Telling the holder about a rename:** one mail for a username change and one for a workspace rename; nothing for a plan or trial change (the Billing card shows those). *Recommended.*
12. **"It cannot be changed later" at sign-up:** keep it, because the holder still cannot change it. *Recommended.*
13. **Names in the audit after an account is deleted:** keep the before and after names and the actor's and deleted account's usernames for the audit's retention, as proof, and say so in the site's privacy text. *Recommended.* Alternative: blank them on delete (proof weaker). Points for that Privacy sentence: a workspace's name is stored as it was typed, so if someone typed an email address or another personal detail into it, the audit record holds it too, for the audit's retention (rework round 5, K8).
14. **Admin rows' retention if the trim is turned on:** 7 years for admin events (`AUDIT_ADMIN_KEEP_DAYS`), 365 days for the rest. *Recommended.*
15. **Close the unlogged actions** (delete started, terms published, files-copy, forget-safety-copy) in the same release. *Recommended.*
16. **The Admin page's viewer:** per workspace on its page plus a site-wide list, read-only, with CSV export. *Recommended.*
