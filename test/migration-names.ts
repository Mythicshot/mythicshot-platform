// The migrations after 0043 (media's last), for the tests that list exactly which migrations a
// database before some point still takes. The one place to edit when a migration lands: add its
// file name here, in order (0044 is another branch's; 0045 is the subscription price).
export const AFTER_0043: readonly string[] = ["0045_subscription_price.sql"];
/** The last migration of all. */
export const LAST_MIGRATION = AFTER_0043.at(-1) ?? "0043_hidden_pictures.sql";
