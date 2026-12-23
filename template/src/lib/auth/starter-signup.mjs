// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.
//
// Starter sign-up makes the account in two steps: first the account, already confirmed, then its password. (One known
// trigger in shared Supabase projects empties a password that is set in the same step as the confirmation.)
// If the second step never happens (a slow answer, a lost connection), the account would exist without a password the
// person knows, and the next try would say "already has an account". So the first step leaves a mark that only the
// server can write, and the next sign-up with that address finishes the job instead of refusing it.

const EXISTS = { ok: false, status: 409, error: "This email already has an account. Sign in instead." };
const TRY_AGAIN = { ok: false, status: 503, error: "Could not finish creating the account. Try again in a minute." };
const WEAK = { ok: false, status: 400, error: "Choose a stronger password: add more characters or a mix of letters and numbers." };

/** @typedef {{ ok: true, userId: string } | { ok: false, status: number, error: string }} StarterResult */

/** @param {any} error */
function alreadyExists(error) {
  const msg = String(error?.message ?? "").toLowerCase();
  return error?.code === "email_exists" || error?.code === "user_already_exists" || msg.includes("already") || msg.includes("registered");
}

/** The account with this address, if its password was never set. @param {any} admin @param {string} email */
async function unfinishedAccount(admin, email) {
  const { data: id, error } = await admin.rpc("auth_user_id_by_email", { email });
  if (error) return { error: true };
  if (typeof id !== "string") return { id: null, pending: false };
  const { data, error: readError } = await admin.auth.admin.getUserById(id);
  if (readError || !data?.user) return { error: true };
  return { id, pending: data.user.app_metadata?.password_pending === true };
}

/**
 * @param {any} admin a Supabase client with the server key
 * @param {string} email
 * @param {string} password
 * @returns {Promise<StarterResult>}
 */
export async function starterSignupWith(admin, email, password) {
  const { data, error } = await admin.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { full_name: email.split("@")[0] },
    app_metadata: { password_pending: true },
  });

  let id = error ? null : (data?.user?.id ?? null);
  if (!id) {
    // Either the address is taken, or the answer got lost and the account may exist now.
    const found = await unfinishedAccount(admin, email);
    if (found.error) return alreadyExists(error) ? EXISTS : TRY_AGAIN;
    if (!found.id) return { ok: false, status: 400, error: "Could not create the account. Check the email and try again." };
    if (!found.pending) return EXISTS;
    id = found.id;
  }

  const { error: passwordError } = await admin.auth.admin.updateUserById(id, { password, app_metadata: { password_pending: false } });
  if (passwordError) return passwordError.code === "weak_password" ? WEAK : TRY_AGAIN;
  return { ok: true, userId: id };
}

/**
 * In a Supabase project shared with other apps, another app may offer Google sign-in. Supabase joins a Google login to
 * the account with the same address, so an account nobody proved is theirs must not be made there.
 * @param {string} supabaseUrl @param {string} anonKey @param {typeof fetch} [doFetch]
 * @returns {Promise<"safe" | "google" | "unknown">}
 */
export async function sharedProjectSignup(supabaseUrl, anonKey, doFetch = fetch) {
  try {
    const res = await doFetch(`${supabaseUrl.replace(/\/$/, "")}/auth/v1/settings`, { headers: { apikey: anonKey }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return "unknown";
    const settings = await res.json();
    return settings?.external?.google === true ? "google" : "safe";
  } catch {
    return "unknown";
  }
}
