import { NextResponse } from "next/server";
import { createSupabaseAdmin } from "@/lib/admin";
import { SITE_SLUG } from "@/lib/constants";

// Public uptime probe. 200 when the database answers a one-row read within 5 seconds, 503 otherwise.
// The body is only ok / not ok, how long it took, which app this is and which version is online. No row is returned.
// Shipyard uses "app" to be sure an address really shows this app, and "commit" to be sure the newest version is online.
// Supabase's /auth/v1/health keeps answering 200 while the database is stuck, so it cannot be the probe.
export const dynamic = "force-dynamic";

const DB_TIMEOUT_MS = 5000;
const WHO = { app: SITE_SLUG, commit: process.env.VERCEL_GIT_COMMIT_SHA || process.env.SHIPYARD_COMMIT || null };
const NO_STORE = { "Cache-Control": "no-store" };

function fail(db: "unconfigured" | "error" | "timeout", ms: number) {
  return NextResponse.json({ ok: false, db, ms, ...WHO }, { status: 503, headers: NO_STORE });
}

export async function GET() {
  const started = Date.now();
  let admin;
  try {
    admin = createSupabaseAdmin();
  } catch {
    return fail("unconfigured", Date.now() - started);
  }
  try {
    // A normal read, not a `head` one: a head answer has no body, and a missing table then looks like "no rows".
    const query = admin
      .from("profiles")
      .select("id")
      .limit(1)
      .abortSignal(AbortSignal.timeout(DB_TIMEOUT_MS));
    const raced = await Promise.race([
      query.then((result) => ({ kind: "done" as const, result })),
      new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), DB_TIMEOUT_MS)),
    ]);
    const ms = Date.now() - started;
    if (raced.kind === "timeout") return fail("timeout", ms);
    if (raced.result.error || !Array.isArray(raced.result.data)) return fail("error", ms);
    return NextResponse.json({ ok: true, ms, ...WHO }, { headers: NO_STORE });
  } catch {
    return fail("timeout", Date.now() - started);
  }
}
