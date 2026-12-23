import "server-only";
import { NextResponse } from "next/server";
import type { User } from "@supabase/supabase-js";
import { createSupabaseServer } from "@/lib/supabase/server";
import { PLANS, type Plan } from "./plans";
import { planForSubscription } from "./plans-core.mjs";
import { rowIsForMode } from "./account.mjs";
import { isLiveMode } from "./stripe";

/**
 * The plan of the signed-in person. It reads their row with their own login, so the privacy rules apply and it can
 * only ever answer for the person who is asking. No row, a cancelled or unpaid subscription: the free plan.
 * Throws when the database cannot be read, so someone who paid is told to try again and not that they are on the free plan.
 */
export async function getPlan(userId: string): Promise<Plan> {
  const supabase = await createSupabaseServer();
  const { data, error } = await supabase
    .from("subscriptions")
    .select("plan_id, status, current_period_end, livemode")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error("Could not read the subscription.");
  // A plan bought with a test card stops counting once the app takes real money.
  return planForSubscription(data && rowIsForMode(data, isLiveMode()) ? data : null, PLANS);
}

export const isPaidPlan = (plan: Plan): boolean => plan.priceCents > 0;

/**
 * Use at the top of a server route that needs a paid plan:
 *   const gate = await requirePaid();
 *   if (!gate.ok) return gate.response;
 *   // gate.user and gate.plan are set here
 */
export async function requirePaid(): Promise<{ ok: true; user: User; plan: Plan } | { ok: false; response: NextResponse }> {
  const supabase = await createSupabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, response: NextResponse.json({ error: "Sign in first." }, { status: 401 }) };
  const plan = await getPlan(user.id).catch(() => null);
  if (!plan) return { ok: false, response: NextResponse.json({ error: "We could not check your plan. Try again in a minute." }, { status: 503 }) };
  if (!isPaidPlan(plan)) {
    return { ok: false, response: NextResponse.json({ error: "This needs a paid plan.", upgradeUrl: "/pricing" }, { status: 402 }) };
  }
  return { ok: true, user, plan };
}
