// The migrations after 0043, for the tests that list exactly which migrations a database before
// some point still takes. The one place to edit when a migration lands: add its file name here, in
// order (0044 is open sign-up's; 0045 is the subscription price; 0046 open sign-up's first landing; 0049 the
// revision a chapter's upload made, numbered after 0047 and 0048 of other branches).
export const AFTER_0043: readonly string[] = ["0044_open_signup.sql", "0045_subscription_price.sql", "0046_first_landing.sql", "0049_chapter_uploaded_version.sql"];
/** The last migration of all. */
export const LAST_MIGRATION = AFTER_0043.at(-1) ?? "0043_hidden_pictures.sql";
