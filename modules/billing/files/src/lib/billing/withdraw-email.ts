import "server-only";
import { unitsPerOne } from "./plans-core.mjs";

const money = (cents: number, currency: string) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: currency.toUpperCase() }).format(cents / unitsPerOne(currency));

async function send(payload: Record<string, unknown>): Promise<boolean> {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM;
  if (!key || !from) return false;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, ...payload }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Tells the person their withdrawal arrived (the written confirmation the law asks for), and the owner what happened.
 * Returns whether the person's email was sent. Needs the email setup (RESEND_API_KEY and RESEND_FROM); without it the
 * withdrawal still works and the page shows the confirmation on screen.
 */
export async function sendWithdrawalEmails(input: {
  to: string;
  appName: string;
  requestedAt: string;
  refundCents: number;
  currency: string;
  refunded: boolean;
}): Promise<boolean> {
  const owner = process.env.NEXT_PUBLIC_CONTACT_EMAIL || process.env.ADMIN_EMAIL || "";
  const when = new Date(input.requestedAt).toUTCString();
  const refund = money(input.refundCents, input.currency);
  const sentToPerson = input.to
    ? await send({
        to: [input.to],
        ...(owner ? { reply_to: owner } : {}),
        subject: `We received your withdrawal from ${input.appName}`,
        text: [
          `We received your withdrawal from ${input.appName} on ${when}.`,
          "Your plan has ended.",
          input.refunded
            ? `We sent back ${refund}: what you paid, minus the days you used. It takes a few days to reach your card.`
            : `You will get back ${refund} within 14 days: what you paid, minus the days you used.`,
          owner ? `Questions: write to ${owner}.` : "",
        ].filter(Boolean).join("\n\n"),
      })
    : false;
  if (owner) {
    await send({
      to: [owner],
      subject: input.refunded ? `Withdrawal in ${input.appName}: ${refund} refunded` : `Do this: refund ${refund}, withdrawal in ${input.appName}`,
      text: [
        `Someone withdrew from their plan in ${input.appName} on ${when}.`,
        input.refunded
          ? `${refund} was sent back to their card (what they paid minus the days used). There is nothing for you to do.`
          : `The refund of ${refund} did not go through by itself. Send it back within 14 days: Stripe dashboard, Payments, open the payment, Refund. The Health page in the app reminds you until it is done.`,
      ].join("\n\n"),
    });
  }
  return sentToPerson;
}
