import { NextResponse } from "next/server";
import { callerIp, sharedLimiter } from "@/lib/auth/limit";
import { serverSignup } from "@/lib/auth/server-signup";
import { SIGNUP_MODE, SITE_URL } from "@/lib/constants";
import { isSameOrigin } from "@/lib/same-origin.mjs";
import { normalizeEmail, passwordProblem } from "@/lib/validate.mjs";

// In starter mode this route creates confirmed accounts with the server key, which skips Supabase's own sign-up limits,
// so it needs its own. Keyed on the caller's IP only: a limit on the email would let anyone lock a person out of
// signing up with their own address.
const perIp = sharedLimiter("signup", { max: 10, windowSec: 60 * 60 });

export async function POST(request: Request) {
  // Sign-up happens on this site's own page; another site must not create accounts through it.
  if (!isSameOrigin(request.headers, request.url, SITE_URL)) {
    return NextResponse.json({ error: "Sign up on this site's own page." }, { status: 403 });
  }
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return NextResponse.json({ error: "Enter a valid email." }, { status: 400 });

  // Verified mode asks for the password after the emailed link, so there is none to check here.
  const problem = SIGNUP_MODE === "verified" ? null : passwordProblem(body?.password);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const wait = await perIp.take(callerIp(request.headers));
  if (wait > 0) {
    return NextResponse.json(
      { error: "Too many sign-up attempts. Wait a few minutes and try again." },
      { status: 429, headers: { "Retry-After": String(wait) } }
    );
  }

  const result = await serverSignup(email, SIGNUP_MODE === "verified" ? "" : body.password);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  // needsConfirmation: "verified" mode, the person must open the link we emailed before they can sign in.
  return NextResponse.json({ ok: true, userId: result.userId, needsConfirmation: result.needsConfirmation });
}
