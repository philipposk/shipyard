import "server-only";
import type { User } from "@supabase/supabase-js";
import type Stripe from "stripe";
import { createSupabaseServer } from "@/lib/supabase/server";
import { BRAND } from "@/lib/constants";
import { supabaseBillingStore } from "./store";
import { isLiveMode } from "./stripe";
import { rowIsForMode, usableCustomer } from "./account.mjs";

/** The Stripe customer of the signed-in person, or null. Read with their own login: privacy rules apply. */
export async function ownCustomerId(): Promise<string | null> {
  const supabase = await createSupabaseServer();
  const { data, error } = await supabase.from("billing_customers").select("stripe_customer_id, livemode").maybeSingle();
  if (error) throw new Error(error.message);
  return data && rowIsForMode(data, isLiveMode()) ? data.stripe_customer_id : null;
}

/**
 * The Stripe customer for this person, made on first use. The same customer is reused every time, so a person who
 * cancels and comes back keeps one history. If two clicks race, one customer wins and the other is left unused.
 * A customer Stripe does not know (made with a test key, or deleted in the dashboard) is replaced by a new one.
 */
export async function getOrCreateCustomer(stripe: Stripe, user: User): Promise<string> {
  const known = await ownCustomerId();
  if (known && (await usableCustomer(stripe, known))) return known;
  const customer = await stripe.customers.create(
    { email: user.email ?? undefined, metadata: { user_id: user.id, shipyard_app: BRAND.slug } },
    // With the app in the key: apps that share a login list never share a customer. With the old id: never the same gone one again.
    { idempotencyKey: `customer-${BRAND.slug}-${user.id}-${known ?? "first"}` },
  );
  const store = supabaseBillingStore();
  await store.linkCustomer(user.id, customer.id, known);
  const stored = await store.customerIdForUser(user.id);
  return stored && stored !== known ? stored : customer.id;
}
