import { NextResponse, after } from "next/server";
import { createSupabaseServer } from "@/lib/supabase/server";
import { SIGNUP_MODE, SITE_URL } from "@/lib/constants";
import { confirmRedirectUrl } from "@/lib/auth/signup-mode.mjs";
import { callerIp, sharedLimiter } from "@/lib/auth/limit";
import { isSameOrigin } from "@/lib/same-origin.mjs";
import { normalizeEmail } from "@/lib/validate.mjs";

/**
 * "Send the confirmation email again" (verified sign-up mode only).
 * The answer is the same whether or not the email has an account, and the send happens after the response,
 * so neither the text nor the timing tells a caller which emails are registered.
 */

const GENERIC_MESSAGE = "If this email is waiting to be confirmed, we sent a new link. Check your spam folder too.";

// Per caller, the limit shows. Per email it does not: over it, the email is quietly not sent and the answer stays the same.
const perIp = sharedLimiter("resend-ip", { max: 20, windowSec: 60 * 60 });
const perEmail = sharedLimiter("resend-email", { max: 5, windowSec: 60 * 60 });

async function resend(email: string) {
  try {
    const supabase = await createSupabaseServer({ slow: true });
    const { error } = await supabase.auth.resend({
      type: "signup",
      email,
      options: { emailRedirectTo: confirmRedirectUrl(SITE_URL) },
    });
    if (error) console.error("resend-confirmation: Supabase said:", error.message);
  } catch (e) {
    console.error("resend-confirmation failed:", e instanceof Error ? e.message : e);
  }
}

export async function POST(request: Request) {
  if (SIGNUP_MODE !== "verified") {
    return NextResponse.json({ error: "Email confirmation is not switched on for this app." }, { status: 400 });
  }
  if (!isSameOrigin(request.headers, request.url, SITE_URL)) {
    return NextResponse.json({ error: "Ask for a new link on this site's own page." }, { status: 403 });
  }
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return NextResponse.json({ error: "Enter a valid email." }, { status: 400 });

  const wait = await perIp.take(callerIp(request.headers));
  if (wait > 0) {
    return NextResponse.json(
      { error: "Too many requests. Wait a while and try again." },
      { status: 429, headers: { "Retry-After": String(wait) } }
    );
  }

  after(async () => {
    if ((await perEmail.take(email)) === 0) await resend(email);
  });
  return NextResponse.json({ ok: true, message: GENERIC_MESSAGE });
}
