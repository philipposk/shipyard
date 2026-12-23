// Accounts made while sign-ups were not checked ("starter" mode) are marked as confirmed, although nobody proved the
// address is theirs. Supabase joins a Google login to a confirmed account with the same address and keeps its password,
// so whoever typed the address first could still get in. When sign-ups become verified, these accounts lose the
// confirmation, the password and their sessions. The people keep their data: they come back with "Forgot password?" or
// by signing up again, and both prove the address.
//
// How they are recognised: the server confirmed them in the moment it made them. A person who opened a link did it later.
// Admins are left alone: the owner's account was made by Shipyard on the owner's computer.

const UNPROVEN = `
  from auth.users u
  where u.email_confirmed_at is not null
    and u.email_confirmed_at < u.created_at + interval '3 seconds'
    and coalesce(u.encrypted_password, '') <> ''
    and not exists (select 1 from public.profiles p where p.id = u.id and p.is_admin)`;

export const COUNT_UNPROVEN = `select count(*)::int as n ${UNPROVEN};`;

export const RESET_UNPROVEN = `
with unproven as (select u.id ${UNPROVEN}),
signed_out as (delete from auth.sessions s using unproven where s.user_id = unproven.id returning 1),
changed as (
  update auth.users u set
    encrypted_password = null,
    -- Someone who also signs in with Google did prove the address there.
    email_confirmed_at = case when exists (select 1 from auth.identities i where i.user_id = u.id and i.provider <> 'email') then u.email_confirmed_at end
  from unproven where u.id = unproven.id returning 1)
select count(*)::int as n from changed;`;

/** @param {(sql: string) => Promise<any>} exec @returns {Promise<number>} */
export const countUnproven = async (exec) => Number((await exec(COUNT_UNPROVEN))?.[0]?.n ?? 0);
/** @param {(sql: string) => Promise<any>} exec @returns {Promise<number>} how many accounts were reset */
export const resetUnproven = async (exec) => Number((await exec(RESET_UNPROVEN))?.[0]?.n ?? 0);
