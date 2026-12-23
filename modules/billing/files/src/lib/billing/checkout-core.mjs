// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.
// The rules around buying a plan and withdrawing from it (the EU 14-day right), with no Stripe or database calls.

/** Subscription states that mean "this person already has, or is about to have, a paid plan". */
export const BLOCKING_STATUSES = ["active", "trialing", "past_due", "incomplete", "unpaid"];

/**
 * True if any of the customer's Stripe subscriptions still counts. Looking at Stripe itself (not the app's own copy,
 * which only updates when Stripe's message arrives) stops a double click, or a second tab, from charging someone twice.
 * @param {readonly { status?: string }[]} subscriptions
 */
export function hasLiveSubscription(subscriptions) {
  return (subscriptions ?? []).some((s) => BLOCKING_STATUSES.includes(String(s?.status)));
}

/**
 * A key that is the same when the same request is sent twice (a double click), so Stripe returns one checkout instead of
 * making two. It changes as soon as the person's newest checkout is another one: Stripe repeats its old answer for the
 * same key, and someone who bought, withdrew and buys again must not be sent to the finished page.
 */
export function checkoutIdempotencyKey(userId, planId, newestSessionId = "", now = Date.now()) {
  return `checkout-${userId}-${planId}-${newestSessionId || "first"}-${Math.floor(now / 600_000)}`;
}

/**
 * What to do with the payment pages this person already has open: go on with the one for the same plan and price, close the rest.
 * Two pages that are both paid would be two subscriptions.
 * @param {readonly any[]} sessions the person's checkout sessions, newest first
 * @param {{ planId: string, priceId: string, appSlug: string }} wanted
 * @returns {{ reuse: any | null, expire: any[] }}
 */
export function sortOpenCheckouts(sessions, { planId, priceId, appSlug }) {
  const open = (sessions ?? []).filter((s) => s?.status === "open" && (s.metadata?.shipyard_app ?? appSlug) === appSlug);
  const reuse = open.find((s) => s.url && s.metadata?.plan_id === planId && s.metadata?.price_id === priceId) ?? null;
  return { reuse, expire: open.filter((s) => s !== reuse) };
}

/**
 * The tick box above Stripe's pay button. In the EU the seller may keep the part of the price for days already used
 * after a withdrawal only if the buyer clearly asked for the service to start at once and was told so before paying
 * (Consumer Rights Directive, Articles 7(3) and 14(3)). Stripe shows this text and records the tick with the payment.
 * Stripe needs the terms address saved once in the Stripe dashboard (Settings > Business > Public details).
 */
export function termsConsent(siteUrl) {
  const terms = `${String(siteUrl).replace(/\/+$/, "")}/terms`;
  return {
    consent_collection: { terms_of_service: "required" },
    custom_text: {
      terms_of_service_acceptance: {
        message: `I agree to the [Terms](${terms}) and I ask for the service to start now. If I withdraw within 14 days I pay for the days I used.`,
      },
    },
  };
}

/** True if Stripe refused the checkout because no terms address is saved in the dashboard. */
export function isMissingTermsUrlError(error) {
  const text = String(error?.message ?? "");
  return /terms of service/i.test(text) && /url|public/i.test(text);
}

export const WITHDRAWAL_DAYS = 14;

/**
 * Is the person still inside the 14-day withdrawal window? It starts when the subscription starts.
 * @param {number | undefined} startedAtSeconds Stripe's start_date (seconds)
 */
export function withinWithdrawalWindow(startedAtSeconds, now = Date.now()) {
  if (!Number.isFinite(startedAtSeconds)) return false;
  return now < (startedAtSeconds + WITHDRAWAL_DAYS * 86_400) * 1000;
}

/**
 * What to give back after a withdrawal: the amount paid minus the share of the period already used.
 * Rounded in the buyer's favour (the used share is rounded down). Never negative, never more than was paid.
 */
export function withdrawalRefundCents({ amountPaidCents, periodStartSeconds, periodEndSeconds, now = Date.now() }) {
  if (!Number.isFinite(amountPaidCents) || amountPaidCents <= 0) return 0;
  const span = periodEndSeconds - periodStartSeconds;
  if (!Number.isFinite(span) || span <= 0) return amountPaidCents;
  const usedFraction = Math.min(1, Math.max(0, (now / 1000 - periodStartSeconds) / span));
  return Math.min(amountPaidCents, Math.max(0, amountPaidCents - Math.floor(amountPaidCents * usedFraction)));
}

/**
 * Shares a refund over the invoices that were paid, newest first, never more than was paid on each.
 * @param {readonly { id: string, amount_paid?: number }[]} invoices
 * @param {number} totalCents
 * @returns {{ id: string, amountCents: number }[]}
 */
export function splitRefund(invoices, totalCents) {
  const out = [];
  let left = totalCents;
  for (const invoice of invoices ?? []) {
    const amountCents = Math.min(left, invoice.amount_paid ?? 0);
    if (amountCents > 0) out.push({ id: invoice.id, amountCents });
    left -= amountCents;
  }
  return out;
}

/** The Stripe payment behind an invoice (current versions: a list of payments; older ones: one field). Null when there is none. */
export function paymentOfInvoice(invoice) {
  const id = (v) => (typeof v === "string" ? v : v?.id) ?? null;
  for (const p of invoice?.payments?.data ?? []) {
    if (p?.status && p.status !== "paid") continue;
    const intent = id(p?.payment?.payment_intent);
    if (intent) return { payment_intent: intent };
    const charge = id(p?.payment?.charge);
    if (charge) return { charge };
  }
  const intent = id(invoice?.payment_intent);
  return intent ? { payment_intent: intent } : null;
}

/**
 * Apple and Google want digital plans inside their apps to be sold through the store. Until an app does that, the
 * phone app shows no prices and starts no payment. The name is set in mobile/capacitor.config.json (appendUserAgent).
 */
export function isPhoneAppAgent(userAgent) {
  return /\bShipyardPhoneApp\b/.test(userAgent ?? "");
}
