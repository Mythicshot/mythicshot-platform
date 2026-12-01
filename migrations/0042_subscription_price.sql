-- What each subscriber pays, and the price a checkout was made for. Nullable columns only, so rows
-- written before this migration stay valid and the statements of the versions before it, which name
-- none of them, still run. Nothing is dropped, renamed or rebuilt, and no row is changed. A site
-- without the Stripe settings never reads or writes them.
--
-- Billing no longer knows a plan's price from a setting or a constant: it reads it from Stripe by
-- its lookup key (src/billing-prices.ts), and a price changes in Stripe. So the site keeps, per
-- subscription, what the site's own read-back from Stripe last said is charged, to show it on the
-- Billing card and to notice when it differs from what was shown or stored; and, per checkout, the
-- price the Subscribe page showed, so a pending checkout is offered again only for that price and
-- its completion can be compared with what was charged.
--
-- The first statement fails on a database that already has this migration, so a second
-- application stops before it changes anything.

-- The subscription's price as Stripe's last read-back said it: its id, its product's id, its amount
-- in the currency's smallest unit, its currency and its billing period. Null for a subscription
-- read back before this migration: it gets them at its next read-back.
ALTER TABLE workspace ADD COLUMN subscription_price_id TEXT;
ALTER TABLE workspace ADD COLUMN subscription_product_id TEXT;
ALTER TABLE workspace ADD COLUMN subscription_amount INTEGER CHECK (subscription_amount IS NULL OR subscription_amount >= 0);
ALTER TABLE workspace ADD COLUMN subscription_currency TEXT;
ALTER TABLE workspace ADD COLUMN subscription_interval TEXT CHECK (subscription_interval IS NULL OR subscription_interval IN ('month', 'year'));
-- When the billing sweep last compared the stored price with Stripe's read-back (its daily pass).
ALTER TABLE workspace ADD COLUMN subscription_price_checked_at INTEGER;

-- The price the Subscribe page showed for this checkout, written with the checkout's record before
-- its client secret is handed out. Null for a checkout made before this migration.
ALTER TABLE stripe_checkout ADD COLUMN price_id TEXT;
ALTER TABLE stripe_checkout ADD COLUMN price_amount INTEGER;
ALTER TABLE stripe_checkout ADD COLUMN price_currency TEXT;
ALTER TABLE stripe_checkout ADD COLUMN price_interval TEXT CHECK (price_interval IS NULL OR price_interval IN ('month', 'year'));
