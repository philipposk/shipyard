-- 0004_limits.sql
-- Two brakes on abuse:
--   1. length limits on text people save. The browser talks to the database directly, so the limits in the forms do
--      not stop anyone who writes to it without the form. Give every text column in a new table a limit like these.
--      (Rows that are already there are left alone; new and changed rows must fit.)
--   2. a shared counter for sign-up, password reset and similar requests, so the limit is the same on every server.
-- Safe to run more than once.

alter table public.profiles drop constraint if exists profiles_text_limits;
alter table public.profiles add constraint profiles_text_limits
  check (char_length(display_name) <= 200 and char_length(bio) <= 2000) not valid;

-- People may write onboarding_complete on their own row, so the rule behind it lives here: finished means there is a name.
alter table public.profiles drop constraint if exists profiles_finished_has_name;
alter table public.profiles add constraint profiles_finished_has_name
  check (not onboarding_complete or char_length(btrim(coalesce(display_name, ''))) > 0) not valid;

alter table public.items drop constraint if exists items_text_limits;
alter table public.items add constraint items_text_limits
  check (char_length(title) <= 200) not valid;

-- One row per limit and caller. The key is a scrambled value (see src/lib/auth/limit.ts), never an address or an email.
create table if not exists public.rate_limits (
  key text primary key check (char_length(key) <= 200),
  window_start timestamptz not null default now(),
  hits integer not null default 1
);

alter table public.rate_limits enable row level security;
revoke all on public.rate_limits from anon, authenticated;
grant all on public.rate_limits to service_role;

create index if not exists rate_limits_window_idx on public.rate_limits (window_start);

-- Counts one request. Returns 0 when it is allowed, else how many seconds until the next one is.
create or replace function public.take_rate_limit(limit_key text, max_hits integer, window_seconds integer)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_now public.rate_limits;
  wait integer;
begin
  -- Old rows are of no use to anyone. Clean a few at a time.
  delete from public.rate_limits as old
    where old.key in (select r.key from public.rate_limits as r where r.window_start < now() - interval '2 days' limit 100);

  insert into public.rate_limits as r (key) values (limit_key)
  on conflict (key) do update set
    hits = case when r.window_start <= now() - make_interval(secs => window_seconds) then 1 else least(r.hits + 1, 1000000) end,
    window_start = case when r.window_start <= now() - make_interval(secs => window_seconds) then now() else r.window_start end
  returning r.* into row_now;

  if row_now.hits <= max_hits then
    return 0;
  end if;
  wait := ceil(extract(epoch from (row_now.window_start + make_interval(secs => window_seconds) - now())));
  return greatest(wait, 1);
end;
$$;

revoke execute on function public.take_rate_limit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.take_rate_limit(text, integer, integer) to service_role;
