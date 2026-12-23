import "server-only";
import { billingEnabled, getStripe, isLiveMode } from "./stripe";
import { supabaseBillingStore } from "./store";
import { BRAND } from "@/lib/constants";
import { cancelCustomerSubscriptions, closingBilling, expireOpenCheckouts, isGone } from "./account.mjs";

/**
 * Runs before an account is deleted (registered in PRE_DELETE_HOOKS, src/lib/account/pre-delete.ts). Cancels the
 * person's Stripe subscriptions so nobody keeps being charged for an account that no longer exists. If Stripe
 * refuses, or payments are switched off while the person has a Stripe customer, it throws and the account is kept, so the person can try again. Safe to run twice.
 */
export async function cancelBillingOnDelete(ctx: { userId: string }): Promise<void> {
  const row = await supabaseBillingStore().customerRow(ctx.userId);
  if (closingBilling({ row, enabled: billingEnabled(), live: isLiveMode() }) === "nothing" || !row) return;
  const stripe = getStripe();
  try {
    await expireOpenCheckouts(stripe, row.stripe_customer_id, BRAND.slug);
    await cancelCustomerSubscriptions(stripe, row.stripe_customer_id, BRAND.slug);
  } catch (error) {
    // A live key that finds nothing: the customer was made with a test key, so there is nothing to cancel. A test key
    // that finds nothing proves that only when the row says it is a test customer.
    if (!isGone(error) || !(isLiveMode() || row.livemode === false)) throw error;
  }
}
