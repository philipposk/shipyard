import "server-only";
import { randomBytes } from "node:crypto";
import { after } from "next/server";
import { createSupabaseAdmin } from "@/lib/admin";
import { createSupabaseServer } from "@/lib/supabase/server";
import { SUPABASE_SCHEMA } from "@/lib/supabase/schema.mjs";
import { ensureProfile } from "@/lib/auth/ensure-profile";
import { sharedProjectSignup, starterSignupWith } from "@/lib/auth/starter-signup.mjs";
import { sendEmail } from "@/lib/email";
import { BRAND, GOOGLE_SIGNIN_ENABLED, SIGNUP_MODE, SITE_URL } from "@/lib/constants";
import { confirmRedirectUrl, isHiddenExistingUser, signupErrorToResult } from "@/lib/auth/signup-mode.mjs";

type SignupResult =
  | { ok: true; userId?: string; needsConfirmation: boolean }
  | { ok: false; status: number; error: string };

const EXISTS = { ok: false, status: 409, error: "This email already has an account. Sign in instead." } as const;
const CHECK_EMAIL = { ok: true, needsConfirmation: true } as const;

/** A password nobody knows. It holds the place until the person has proved the address is theirs and picks their own. */
export function placeholderPassword(): string {
  return `${randomBytes(32).toString("base64url")}aA1!`;
}

/**
 * Creates an account. Two modes (NEXT_PUBLIC_SIGNUP_MODE):
 *
 * "starter" (default): the server creates the account with the email already marked as confirmed, so no
 * email is needed and sign-up works before email sending is set up. The email is NOT proven to belong to
 * the person, so no account is made for the owner's email (ADMIN_EMAIL; the owner account is made by
 * Shipyard's `make-owner` script), nor while Google sign-in is on, here or in another app of a shared project (an
 * unverified password account made with someone else's Google address would later be joined to that person's login).
 * An address that already has an account gets a 409, and its password is never touched.
 *
 * "verified": Supabase sends a confirmation email (over the SMTP set up with `launch-email`). No password is asked
 * before the link is opened: the person picks one after proving the address is theirs, so whoever typed the address first
 * never holds a password to it. The answer is always "check your email", so it tells nobody who has an account.
 */
export async function serverSignup(email: string, password: string): Promise<SignupResult> {
  const trimmed = email.trim().toLowerCase();
  const isOwner = trimmed === process.env.ADMIN_EMAIL?.trim().toLowerCase();

  if (SIGNUP_MODE === "verified") {
    if (isOwner) after(() => sayAccountExists(trimmed));
    return isOwner ? CHECK_EMAIL : verifiedSignup(trimmed);
  }

  if (isOwner) return EXISTS;
  // Only starter mode skips the proof that the email is theirs, so only there can a made-up account be linked to
  // someone's Google login. Verified mode proves it with the confirmation link.
  if (GOOGLE_SIGNIN_ENABLED) {
    return { ok: false, status: 403, error: "Sign up with Google. Email sign-up is switched off until email confirmation is set up." };
  }
  if (SUPABASE_SCHEMA !== "public") {
    const shared = await sharedProjectSignup(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "", process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "");
    if (shared === "google") return { ok: false, status: 403, error: "New accounts are closed until this app can send confirmation emails." };
    if (shared === "unknown") return { ok: false, status: 503, error: "Sign-up is not answering. Try again in a minute." };
  }
  return starterSignup(trimmed, password);
}

async function starterSignup(email: string, password: string): Promise<SignupResult> {
  const made = await starterSignupWith(createSupabaseAdmin(), email, password);
  if (!made.ok) return made;
  // The sign-up trigger normally makes the profile row; without it (shared project) make it now.
  await ensureProfile(made.userId, email);
  return { ok: true, userId: made.userId, needsConfirmation: false };
}

async function verifiedSignup(email: string): Promise<SignupResult> {
  // The person's own (signed-out) client: Supabase itself sends the confirmation email.
  // This client also keeps the one-time code check in a cookie, so opening the link in the same browser works.
  const supabase = await createSupabaseServer({ slow: true });
  const { data, error } = await supabase.auth.signUp({
    email,
    password: placeholderPassword(),
    options: {
      emailRedirectTo: confirmRedirectUrl(SITE_URL),
      data: { full_name: email.split("@")[0] },
    },
  });

  if (error) {
    const result = signupErrorToResult(error);
    if (result.status !== 409) return { ok: false, ...result };
  }
  if (error || isHiddenExistingUser(data.user)) {
    after(() => sayAccountExists(email));
    return CHECK_EMAIL;
  }
  if (data.session) {
    // Supabase signed the person in without asking for proof: its "Confirm email" setting is off. Undo the login.
    await supabase.auth.signOut({ scope: "local" });
    console.error("sign-up: Supabase is not asking people to confirm their email. Turn on Confirm email (see /admin/health).");
    return { ok: false, status: 503, error: "Sign-up is not ready yet. Try again later." };
  }
  return CHECK_EMAIL;
}

/** Someone signed up with an address that has an account. Only the owner of the inbox is told, never the page. */
async function sayAccountExists(email: string) {
  const link = `${SITE_URL}/sign-in`;
  const text = `Someone tried to sign up for ${BRAND.name} with this address, but it already has an account.\n\nSign in, or use "Forgot password?" there: ${link}\n\nIf this was not you, ignore this email. Nothing has changed.`;
  const result = await sendEmail({
    to: email,
    subject: `You already have a ${BRAND.name} account`,
    text,
    html: text.split("\n\n").map((p) => `<p>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`).join(""),
  });
  if (!result.ok && !result.disabled) console.error("sign-up: the \"you already have an account\" email was not sent:", result.error);
}
