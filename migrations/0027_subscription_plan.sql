-- The yearly plan (0.1.74): which of the site's two prices a workspace's subscription is on, and
-- which price a checkout this site made was for. Two nullable columns, so rows written before
-- this migration stay valid and the statements of the versions before it, which name neither,
-- still run. Nothing is dropped, renamed or rebuilt, and no row is changed. A site without the
-- Stripe settings never reads or writes them.
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.

-- The subscription's plan as Stripe's last read-back said it: the price of its item compared
-- with the site's two price settings, STRIPE_PRICE_ID ("monthly") and STRIPE_PRICE_ID_YEARLY
-- ("yearly"). Null for a subscription stored before this migration, or one of a price the
-- settings do not name: it reads as the monthly plan, the only one sold before.
ALTER TABLE workspace ADD COLUMN subscription_plan TEXT CHECK (subscription_plan IS NULL OR subscription_plan IN ('monthly', 'yearly'));

-- The plan the person chose for this checkout, written with the checkout's record before its
-- client secret is handed out, so a pending checkout is offered again only for the same plan.
-- Null for a checkout made before this migration: the monthly price.
ALTER TABLE stripe_checkout ADD COLUMN plan TEXT CHECK (plan IS NULL OR plan IN ('monthly', 'yearly'));
