import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BLOCKING_STATUSES, hasLiveSubscription, checkoutIdempotencyKey, isPhoneAppAgent, termsConsent, isMissingTermsUrlError,
  withinWithdrawalWindow, withdrawalRefundCents, sortOpenCheckouts, splitRefund, paymentOfInvoice,
} from "../src/lib/billing/checkout-core.mjs";
import { closingBilling } from "../src/lib/billing/account.mjs";

test("a second checkout is blocked while any subscription is active, trialing, past due, incomplete or unpaid", () => {
  for (const status of BLOCKING_STATUSES) assert.equal(hasLiveSubscription([{ status: "canceled" }, { status }]), true, status);
  assert.deepEqual(BLOCKING_STATUSES.sort(), ["active", "incomplete", "past_due", "trialing", "unpaid"]);
});

test("finished subscriptions and an empty list do not block a new purchase", () => {
  assert.equal(hasLiveSubscription([{ status: "canceled" }, { status: "incomplete_expired" }]), false);
  assert.equal(hasLiveSubscription([]), false);
  assert.equal(hasLiveSubscription(undefined), false);
});

test("the idempotency key repeats inside a 10-minute window and changes after it, per person and plan", () => {
  const t = Date.UTC(2026, 0, 1, 12, 0, 0);
  const key = checkoutIdempotencyKey("u1", "pro", "cs_1", t);
  assert.equal(checkoutIdempotencyKey("u1", "pro", "cs_1", t + 60_000), key);
  assert.notEqual(checkoutIdempotencyKey("u1", "pro", "cs_1", t + 11 * 60_000), key);
  assert.notEqual(checkoutIdempotencyKey("u2", "pro", "cs_1", t), key);
  assert.notEqual(checkoutIdempotencyKey("u1", "team", "cs_1", t), key);
  assert.notEqual(checkoutIdempotencyKey("u1", "pro", "cs_2", t), key, "buying again after a withdrawal is a new checkout");
});

test("checkout asks for the terms tick box with the 'start now' wording and a link to the terms", () => {
  const c = termsConsent("https://example.com/");
  assert.deepEqual(c.consent_collection, { terms_of_service: "required" });
  const message = c.custom_text.terms_of_service_acceptance.message;
  assert.match(message, /\[Terms\]\(https:\/\/example\.com\/terms\)/);
  assert.match(message, /ask for the service to start now/);
  assert.match(message, /withdraw within 14 days I pay for the days I used/);
  assert.ok(message.length < 1200, "Stripe allows 1200 characters");
});

test("a Stripe error about the missing terms address is recognised", () => {
  assert.equal(isMissingTermsUrlError(new Error("You cannot collect consent to your terms of service until a URL is set in your public business details at https://dashboard.stripe.com/settings/public")), true);
  assert.equal(isMissingTermsUrlError(new Error("No such price")), false);
  assert.equal(isMissingTermsUrlError(null), false);
});

test("the withdrawal window is 14 days from the start of the subscription", () => {
  const start = 1_800_000_000;
  assert.equal(withinWithdrawalWindow(start, (start + 13 * 86_400) * 1000), true);
  assert.equal(withinWithdrawalWindow(start, (start + 14 * 86_400 + 1) * 1000), false);
  assert.equal(withinWithdrawalWindow(undefined), false);
});

test("the refund is what was paid minus the share of the period used, never negative or above the price", () => {
  const start = 1_800_000_000;
  const end = start + 30 * 86_400;
  const at = (days) => (start + days * 86_400) * 1000;
  assert.equal(withdrawalRefundCents({ amountPaidCents: 900, periodStartSeconds: start, periodEndSeconds: end, now: at(0) }), 900);
  assert.equal(withdrawalRefundCents({ amountPaidCents: 900, periodStartSeconds: start, periodEndSeconds: end, now: at(3) }), 810);
  assert.equal(withdrawalRefundCents({ amountPaidCents: 900, periodStartSeconds: start, periodEndSeconds: end, now: at(40) }), 0);
  assert.equal(withdrawalRefundCents({ amountPaidCents: 0, periodStartSeconds: start, periodEndSeconds: end, now: at(1) }), 0);
  assert.equal(withdrawalRefundCents({ amountPaidCents: 900, periodStartSeconds: start, periodEndSeconds: start, now: at(1) }), 900);
});

test("a person with a Stripe customer is not deleted while payments are switched off", () => {
  const row = (livemode) => ({ stripe_customer_id: "cus_1", livemode });
  assert.throws(() => closingBilling({ row: row(true), enabled: false, live: false }), /could not be cancelled/);
  assert.throws(() => closingBilling({ row: row(null), enabled: false, live: false }), /could not be cancelled/);
  assert.throws(() => closingBilling({ row: row(true), enabled: true, live: false }), /test key/);
  assert.equal(closingBilling({ row: row(true), enabled: true, live: true }), "cancel");
  assert.equal(closingBilling({ row: row(null), enabled: true, live: true }), "cancel");
  assert.equal(closingBilling({ row: row(false), enabled: true, live: false }), "cancel");
  assert.equal(closingBilling({ row: row(false), enabled: true, live: true }), "nothing", "a test customer never blocks a deletion once live");
  assert.equal(closingBilling({ row: null, enabled: false, live: false }), "nothing", "someone who never paid can always be deleted");
});

test("an open payment page for the same plan and price is used again, every other open one is closed", () => {
  const cs = (id, over = {}) => ({ id, status: "open", url: `https://pay/${id}`, metadata: { plan_id: "pro", price_id: "price_1", shipyard_app: "shop" }, ...over });
  const wanted = { planId: "pro", priceId: "price_1", appSlug: "shop" };
  const team = cs("b", { metadata: { plan_id: "team", price_id: "price_2", shipyard_app: "shop" } });
  const foreign = cs("c", { metadata: { shipyard_app: "other" } });
  const r = sortOpenCheckouts([cs("done", { status: "complete" }), cs("a"), team, foreign, cs("a2")], wanted);
  assert.equal(r.reuse.id, "a");
  assert.deepEqual(r.expire.map((x) => x.id), ["b", "a2"]);
  assert.equal(sortOpenCheckouts([cs("old", { metadata: { plan_id: "pro", price_id: "price_0", shipyard_app: "shop" } })], wanted).reuse, null);
  assert.deepEqual(sortOpenCheckouts(undefined, wanted), { reuse: null, expire: [] });
});

test("a refund is shared over the paid invoices and never exceeds one of them", () => {
  assert.deepEqual(splitRefund([{ id: "in_2", amount_paid: 500 }, { id: "in_1", amount_paid: 900 }], 1200), [{ id: "in_2", amountCents: 500 }, { id: "in_1", amountCents: 700 }]);
  assert.deepEqual(splitRefund([{ id: "in_1", amount_paid: 900 }], 0), []);
  assert.deepEqual(splitRefund([], 10), []);
});

test("the payment of an invoice is found in the new and the old shape", () => {
  assert.deepEqual(paymentOfInvoice({ payments: { data: [{ status: "canceled", payment: { payment_intent: "pi_0" } }, { status: "paid", payment: { type: "payment_intent", payment_intent: "pi_1" } }] } }), { payment_intent: "pi_1" });
  assert.deepEqual(paymentOfInvoice({ payments: { data: [{ status: "paid", payment: { type: "charge", charge: { id: "ch_1" } } }] } }), { charge: "ch_1" });
  assert.deepEqual(paymentOfInvoice({ payment_intent: "pi_2" }), { payment_intent: "pi_2" });
  assert.equal(paymentOfInvoice({ payments: { data: [] } }), null);
});

test("the phone app is recognised by its name in the browser line, so it shows no prices", () => {
  assert.equal(isPhoneAppAgent("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 ShipyardPhoneApp"), true);
  assert.equal(isPhoneAppAgent("Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Safari/604.1"), false);
  assert.equal(isPhoneAppAgent(null), false);
});
