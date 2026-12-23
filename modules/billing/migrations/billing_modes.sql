-- Payments: keep Stripe's test mode and live mode apart, and remember when a subscription started. Safe to run more than once.
--
-- Stripe knows nothing in live mode about customers and subscriptions made in test mode. Without this mark, a person who
-- tried a payment with a test card could not buy, or delete their account, after the app went live.
-- true = made with a live key, false = with a test key, empty = from before this file (the app then finds out by asking Stripe).

alter table public.billing_customers add column if not exists livemode boolean;
alter table public.subscriptions add column if not exists livemode boolean;
alter table public.subscriptions add column if not exists started_at timestamptz;
