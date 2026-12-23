-- Email list: who still has to get which update, so a send that stopped half way can be finished later and nobody
-- gets the same update twice. Safe to run more than once.
--
-- state: 'waiting' (not sent yet), 'sending' (handed to the email service just now), 'sent', 'unsure' (the connection
-- broke, so the service may or may not have sent it: never sent again by itself) or 'skipped' (unsubscribed meanwhile).
-- send_id is the row in newsletter_sends. It is not a foreign key, because the privacy test adds a row on its own.

create table if not exists public.newsletter_deliveries (
  send_id uuid not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  state text not null default 'waiting' check (state in ('waiting', 'sending', 'sent', 'unsure', 'skipped')),
  updated_at timestamptz not null default now(),
  primary key (send_id, user_id)
);

create index if not exists newsletter_deliveries_user_id_idx on public.newsletter_deliveries (user_id);
create index if not exists newsletter_deliveries_open_idx on public.newsletter_deliveries (send_id, user_id) where state in ('waiting', 'sending');

alter table public.newsletter_deliveries enable row level security;
revoke all on public.newsletter_deliveries from anon, authenticated;
grant all on public.newsletter_deliveries to service_role;

-- No policy on purpose: only the secret key can read or write it.
