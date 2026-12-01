// The migrations after 0043, for the tests that list exactly which migrations a database before
// some point still takes. The one place to edit when a migration lands: add its file name here, in
// order (0044 is open sign-up's; 0045 is the subscription price).
export const AFTER_0043: readonly string[] = ["0044_open_signup.sql", "0045_subscription_price.sql"];
/** The last migration of all. */
export const LAST_MIGRATION = AFTER_0043.at(-1) ?? "0043_hidden_pictures.sql";
