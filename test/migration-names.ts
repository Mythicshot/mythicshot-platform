// The migrations after 0043, for the tests that list exactly which migrations a database before
// some point still takes. The one place to edit when a migration lands: add its file name here, in
// order (0044 is open sign-up's; 0045 is the subscription price; 0046 open sign-up's first landing; 0047 content removed, account kept;
// 0048 the revision a chapter's upload made; 0049 the deletion notice; 0050 the plan an admin gives for free; 0051 a plan change in hand; 0052 the ideas board).
export const AFTER_0043: readonly string[] = ["0044_open_signup.sql", "0045_subscription_price.sql", "0046_first_landing.sql", "0047_content_removed.sql", "0048_chapter_uploaded_version.sql", "0049_deletion_notice.sql", "0050_granted_plan.sql", "0051_plan_change.sql", "0052_ideas.sql"];
/** The last migration of all. */
export const LAST_MIGRATION = AFTER_0043.at(-1) ?? "0043_hidden_pictures.sql";
