-- The Personal plan: a subscription on the site's Personal price (STRIPE_PRICE_ID_PERSONAL), and
-- a checkout this site made for it. Two nullable columns, so rows written before this migration
-- stay valid and the statements of the versions before it, which name neither, still run. Nothing
-- is dropped, renamed or rebuilt, and no row is changed. A site without the Stripe settings never
-- reads or writes them.
--
-- A mark beside subscription_plan rather than a third word in it: migration 0027's CHECK takes
-- 'monthly' and 'yearly' only, and a CHECK cannot change without rebuilding the table. Billing
-- reads the two columns as one plan (BILLING_COLUMNS_SQL, src/billing-rules.ts): 'personal'
-- where the mark is 1 (subscription_plan is then null), else what subscription_plan says.
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.

-- 1 when Stripe's last read-back said the subscription is on the Personal price; null otherwise.
ALTER TABLE workspace ADD COLUMN subscription_plan_personal INTEGER CHECK (subscription_plan_personal IS NULL OR subscription_plan_personal = 1);

-- 1 when the person chose the Personal plan for this checkout, written with the checkout's record
-- before its client secret is handed out; null for a checkout of another plan, or of before.
ALTER TABLE stripe_checkout ADD COLUMN plan_personal INTEGER CHECK (plan_personal IS NULL OR plan_personal = 1);
