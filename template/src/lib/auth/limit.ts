import "server-only";
import { createSupabaseAdmin } from "@/lib/admin";
import { createSharedLimiter } from "@/lib/auth/limit-core.mjs";

export { callerIp } from "@/lib/auth/limit-core.mjs";

/**
 * Limits how often one caller can do something (sign up, ask for an email). Key it on the caller's IP or on the
 * signed-in person. A limit on an email address must never show: answer as usual and skip the work, or anyone could
 * lock a person out by typing their address.
 */
export function sharedLimiter(name: string, rule: { max: number; windowSec: number }) {
  return createSharedLimiter(name, rule, {
    rpc: (fn, args) => createSupabaseAdmin().rpc(fn, args).abortSignal(AbortSignal.timeout(2_000)),
    secret: process.env.SUPABASE_SERVICE_ROLE_KEY || "limits",
  });
}
