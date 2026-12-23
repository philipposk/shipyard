// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.
// Closing a person's subscriptions when their account is deleted, and telling test mode and live mode apart.

const FINISHED = ["canceled", "incomplete_expired"];

/** Stripe's "there is no such thing": a customer made with a test key, or deleted in the dashboard. */
export const isGone = (error) => error?.code === "resource_missing";

/**
 * Was this row made in the mode the app runs in? Rows from before the mode was stored (empty) count as yes.
 * @param {{ livemode?: boolean | null }} row @param {boolean} live
 */
export const rowIsForMode = (row, live) => row.livemode === null || row.livemode === undefined || row.livemode === live;

/** Does Stripe still know this customer? */
export async function usableCustomer(stripe, customerId) {
  try {
    const customer = await stripe.customers.retrieve(customerId);
    return customer?.deleted !== true;
  } catch (error) {
    if (isGone(error)) return false;
    throw error;
  }
}

/** A subscription of another app on the same Stripe account. One without a tag was made before apps were tagged: ours. */
export const isOtherApp = (sub, appSlug) => Boolean(appSlug && sub?.metadata?.shipyard_app && sub.metadata.shipyard_app !== appSlug);

/** Closes payment pages this person still has open, so nobody can pay for an account or a plan that is gone. */
export async function expireOpenCheckouts(stripe, customerId, appSlug) {
  const open = await stripe.checkout.sessions.list({ customer: customerId, status: "open", limit: 100 });
  for (const session of open?.data ?? []) {
    if (isOtherApp(session, appSlug)) continue;
    try {
      await stripe.checkout.sessions.expire(session.id);
    } catch (error) {
      // Paid or expired in this very second: the subscription list that comes next shows it.
      if (error?.type !== "StripeInvalidRequestError") throw error;
    }
  }
}

/**
 * Cancels every subscription of a Stripe customer that is not already finished. Nothing is refunded or invoiced.
 * Throws if Stripe refuses, so the caller can stop the account deletion rather than keep charging someone.
 * @param {{ subscriptions: { list(params: object): Promise<any>, cancel(id: string, params?: object): Promise<any> } }} stripe
 * @param {string} customerId
 * @param {string} [appSlug] leaves the subscriptions of other apps on the same Stripe account alone
 * @returns {Promise<string[]>} the ids of the subscriptions that were cancelled
 */
export async function cancelCustomerSubscriptions(stripe, customerId, appSlug) {
  const cancelled = [];
  let startingAfter;
  for (let page = 0; page < 20; page++) {
    const result = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    const data = result?.data ?? [];
    for (const sub of data) {
      if (FINISHED.includes(sub.status) || isOtherApp(sub, appSlug)) continue;
      await stripe.subscriptions.cancel(sub.id, { prorate: false, invoice_now: false });
      cancelled.push(sub.id);
    }
    if (!result?.has_more || data.length === 0) break;
    startingAfter = data[data.length - 1].id;
  }
  return cancelled;
}

/**
 * What deleting an account has to do in Stripe: "nothing", or "cancel" what this person pays for. Throws when there may
 * be a subscription this app can not reach right now (payments off, or a test key against a real customer): then the
 * account must stay, because Stripe would keep charging someone whose account is gone.
 * @param {{ row: { stripe_customer_id: string, livemode?: boolean | null } | null, enabled: boolean, live: boolean }} input
 * @returns {"nothing" | "cancel"}
 */
export function closingBilling({ row, enabled, live }) {
  if (!row) return "nothing";
  // A test customer never costs anyone anything.
  if (row.livemode === false && (live || !enabled)) return "nothing";
  if (!enabled) throw new Error("Payments are switched off (STRIPE_SECRET_KEY is missing), so this person's subscription could not be cancelled.");
  if (row.livemode === true && !live) throw new Error("This person paid with real money and the app runs with a Stripe test key, so the subscription could not be cancelled.");
  return "cancel";
}
