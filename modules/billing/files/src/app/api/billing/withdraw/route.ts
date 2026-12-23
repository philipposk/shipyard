import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { createSupabaseServer } from "@/lib/supabase/server";
import { BRAND, SITE_URL } from "@/lib/constants";
import { isSameOrigin } from "@/lib/same-origin.mjs";
import { billingEnabled, getStripe } from "@/lib/billing/stripe";
import { ownCustomerId } from "@/lib/billing/customers";
import { isOtherApp } from "@/lib/billing/account.mjs";
import { BLOCKING_STATUSES, paymentOfInvoice, splitRefund, withdrawalRefundCents, withinWithdrawalWindow } from "@/lib/billing/checkout-core.mjs";
import { sendWithdrawalEmails } from "@/lib/billing/withdraw-email";

export const runtime = "nodejs";

/** Sends the money back. False when any part did not go through: the owner is told, and the Health page keeps reminding. */
async function refund(stripe: Stripe, subscriptionId: string, parts: { id: string; amountCents: number }[], invoices: Stripe.Invoice[]): Promise<boolean> {
  try {
    for (const part of parts) {
      const payment = paymentOfInvoice(invoices.find((i) => i.id === part.id));
      if (!payment) return false;
      await stripe.refunds.create(
        { ...payment, amount: part.amountCents, reason: "requested_by_customer", metadata: { withdrawal_subscription: subscriptionId } },
        { idempotencyKey: `withdraw-${subscriptionId}-${part.id}` },
      );
    }
    if (parts.length > 0) await stripe.subscriptions.update(subscriptionId, { metadata: { withdrawal_refund: "done" } });
    return true;
  } catch (error) {
    console.error("[billing] refund after a withdrawal failed:", error instanceof Error ? error.name : "unknown");
    return false;
  }
}

/**
 * "Withdraw from contract here": the online button the EU asks for (Directive 2023/2673, Article 11a of the Consumer
 * Rights Directive). A signed-in person inside the first 14 days ends their subscription at once. This route cancels it
 * in Stripe, writes the request on the Stripe subscription and customer (a record that outlives the account), sends the
 * unused share back to their card, and emails a confirmation to the person and a note to the owner.
 */
export async function POST(request: Request) {
  if (!billingEnabled()) return NextResponse.json({ error: "Payments are not switched on yet." }, { status: 503 });
  if (!isSameOrigin(request.headers, request.url, SITE_URL)) {
    return NextResponse.json({ error: "This request did not come from the app." }, { status: 403 });
  }

  const supabase = await createSupabaseServer();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Sign in first." }, { status: 401 });

  const customer = await ownCustomerId();
  if (!customer) return NextResponse.json({ error: "There is no paid plan to withdraw from." }, { status: 400 });

  try {
    const stripe = getStripe();
    const list = await stripe.subscriptions.list({ customer, status: "all", limit: 10 });
    const live = list.data.find((s) => BLOCKING_STATUSES.includes(s.status) && !isOtherApp(s, BRAND.slug));
    if (!live) return NextResponse.json({ error: "There is no paid plan to withdraw from." }, { status: 400 });
    if (!withinWithdrawalWindow(live.start_date)) {
      return NextResponse.json({ error: "The 14 days to withdraw are over. You can still cancel with Manage billing and keep your plan until the period ends." }, { status: 400 });
    }

    const now = new Date();
    const requestedAt = now.toISOString();
    // What was paid for this subscription, to work out what to give back.
    const invoices = await stripe.invoices.list({ customer, subscription: live.id, status: "paid", limit: 10, expand: ["data.payments"] });
    const paidCents = invoices.data.reduce((sum, i) => sum + (i.amount_paid ?? 0), 0);
    const ends = live.items.data.map((i) => i.current_period_end).filter((n) => typeof n === "number");
    const refundCents = withdrawalRefundCents({
      amountPaidCents: paidCents,
      periodStartSeconds: live.start_date,
      periodEndSeconds: ends.length > 0 ? Math.max(...ends) : live.start_date,
      now: now.getTime(),
    });

    // Write the request down first, then cancel. If cancelling fails the person can press the button again.
    // The Health page fails while withdrawal_refund is not "done", so a refund that did not go through is not forgotten.
    await stripe.subscriptions.update(live.id, { metadata: { withdrawal_requested_at: requestedAt, withdrawal_refund: refundCents > 0 ? "open" : "done" } });
    await stripe.customers.update(customer, { metadata: { withdrawal_requested_at: requestedAt, withdrawal_subscription: live.id } });
    await stripe.subscriptions.cancel(live.id, { prorate: false, invoice_now: false });

    const refunded = await refund(stripe, live.id, splitRefund(invoices.data, refundCents), invoices.data);
    const emailed = await sendWithdrawalEmails({
      to: user.email ?? "",
      appName: BRAND.name,
      requestedAt,
      refundCents,
      currency: invoices.data[0]?.currency ?? live.currency ?? "eur",
      refunded,
    });
    return NextResponse.json({ ok: true, emailed, refunded, refundCents });
  } catch (error) {
    console.error("[billing] withdrawal failed:", error instanceof Error ? error.name : "unknown");
    return NextResponse.json({ error: "Could not process the withdrawal. Try again in a minute, or write to us." }, { status: 502 });
  }
}
