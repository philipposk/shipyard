import { NextResponse } from "next/server";
import { serverSignup } from "@/lib/auth/server-signup";
import { SITE_URL } from "@/lib/constants";
import { createLimiter } from "@/lib/rate-limit.mjs";
import { isSameOrigin } from "@/lib/same-origin.mjs";
import { normalizeEmail, passwordProblem } from "@/lib/validate.mjs";

// Best-effort limit, kept in memory per server instance. In starter mode this route creates confirmed accounts
// with the server key, which skips Supabase's own sign-up limits, so it needs its own. Keyed on the caller's IP only:
// a limit on the email would let anyone lock a person out of signing up with their own address.
const perIp = createLimiter({ windowMs: 60 * 60 * 1000, max: 10 });

export async function POST(request: Request) {
  // Sign-up happens on this site's own page; another site must not create accounts through it.
  if (!isSameOrigin(request.headers, request.url, SITE_URL)) {
    return NextResponse.json({ error: "Sign up on this site's own page." }, { status: 403 });
  }
  const body = await request.json().catch(() => null);
  const email = normalizeEmail(body?.email);
  if (!email) return NextResponse.json({ error: "Enter a valid email." }, { status: 400 });

  const problem = passwordProblem(body?.password);
  if (problem) return NextResponse.json({ error: problem }, { status: 400 });

  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const now = Date.now();
  const blocked = perIp.check(ip, now);
  if (!blocked.ok) {
    return NextResponse.json(
      { error: "Too many sign-up attempts. Wait a few minutes and try again." },
      { status: 429, headers: { "Retry-After": String(blocked.retryAfterSec) } }
    );
  }
  perIp.record(ip, now);

  const result = await serverSignup(email, body.password);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  // needsConfirmation: "verified" mode, the person must open the link we emailed before they can sign in.
  return NextResponse.json({ ok: true, userId: result.userId, needsConfirmation: result.needsConfirmation });
}
