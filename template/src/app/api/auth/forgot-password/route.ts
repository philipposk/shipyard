import { NextResponse, after } from "next/server";
import { createSupabaseAdmin } from "@/lib/admin";
import { sendEmail } from "@/lib/email";
import { BRAND, SITE_URL } from "@/lib/constants";
import { callerIp, sharedLimiter } from "@/lib/auth/limit";
import { isSameOrigin } from "@/lib/same-origin.mjs";
import { normalizeEmail } from "@/lib/validate.mjs";

/**
 * Forgot password: emails a one-time Supabase recovery link. It never sets a password itself.
 * A password may only change through the person's own recovery session:
 * /auth/confirm (checks the one-time token) then /reset-password (sets the new password).
 *
 * The answer is the same whether or not the account exists, and the lookup and send run after the
 * response, so neither the text nor the timing tells a caller which emails have accounts.
 */

const GENERIC_MESSAGE =
  "If an account exists for that email, we sent a link to reset your password. Check your spam folder too.";

// Per caller, the limit shows. Per email it does not: over it, the email is quietly not sent and the answer stays the
// same, so nobody can stop (or notice) someone else's reset by typing their address.
const perIp = sharedLimiter("forgot-ip", { max: 20, windowSec: 60 * 60 });
const perEmail = sharedLimiter("forgot-email", { max: 5, windowSec: 60 * 60 });

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function sendRecoveryLink(email: string) {
  const admin = createSupabaseAdmin();
  // type "recovery" never creates a user; an unknown email is an error (404) and we stay silent.
  const { data, error } = await admin.auth.admin.generateLink({ type: "recovery", email });
  if (error || !data.properties?.hashed_token) {
    if (error && error.status !== 404) console.error("forgot-password: generateLink failed:", error.message);
    return;
  }

  // The configured site address, never the request's Host header: a forged Host would mail the token to another domain.
  const link = `${SITE_URL}/auth/confirm?token_hash=${encodeURIComponent(data.properties.hashed_token)}&type=recovery&next=/reset-password`;
  const name = escapeHtml(BRAND.name);

  const result = await sendEmail({
    to: email,
    subject: `Reset your ${BRAND.name} password`,
    html:
      `<p>Someone asked to reset the password for your ${name} account.</p>` +
      `<p><a href="${link}">Set a new password</a></p>` +
      `<p>The link works once and expires soon.</p>` +
      `<p>If you did not ask for this, ignore this email. Your password stays the same.</p>`,
    text:
      `Someone asked to reset the password for your ${BRAND.name} account.\n\n` +
      `Set a new password: ${link}\n\n` +
      `The link works once and expires soon.\n` +
      `If you did not ask for this, ignore this email. Your password stays the same.`,
  });
  if (!result.ok) console.error("forgot-password: email send failed:", result.error);
}

export async function POST(request: Request) {
  if (!isSameOrigin(request.headers, request.url, SITE_URL)) {
    return NextResponse.json({ error: "Ask for a reset link on this site's own page." }, { status: 403 });
  }
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return NextResponse.json({ error: "Enter a valid email." }, { status: 400 });

  if (!process.env.RESEND_API_KEY) {
    return NextResponse.json(
      { error: "Password reset by email is not set up for this app yet. Ask the person who runs it to reset your password." },
      { status: 503 }
    );
  }

  const wait = await perIp.take(callerIp(request.headers));
  if (wait > 0) {
    return NextResponse.json(
      { error: "Too many reset requests. Wait a while and try again." },
      { status: 429, headers: { "Retry-After": String(wait) } }
    );
  }

  after(async () => {
    if ((await perEmail.take(email)) === 0) await sendRecoveryLink(email);
  });
  return NextResponse.json({ ok: true, message: GENERIC_MESSAGE });
}
