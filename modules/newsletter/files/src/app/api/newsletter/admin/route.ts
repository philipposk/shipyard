import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { BRAND, SITE_URL } from "@/lib/constants";
import { postalAddress } from "@/lib/newsletter/sender";
import { isSameOrigin } from "@/lib/same-origin.mjs";
import { getNewsletterAdmin } from "@/lib/newsletter/admin";
import { checkCompose, consentedRecipients, listUnsubscribeHeaders, tokenSecret, unsubscribeApiUrl, unsubscribePageUrl } from "@/lib/newsletter/core.mjs";
import { renderNewsletterEmail } from "@/lib/newsletter/email-render.mjs";
import { deliver } from "@/lib/newsletter/deliver.mjs";
import { sendBatch, sendOne } from "@/lib/newsletter/send.mjs";
import { countConsented, deliveriesOf, listConsented, readSend, recentSends, recordTest, saveProgress, sentRecently, startSend, tokenForUser, tokensFor } from "@/lib/newsletter/store";

export const runtime = "nodejs";
// A real send walks the list 100 people at a time with a short pause between requests. It stops by itself before the
// server would cut it off; what is left stays on the list and "Continue" sends it.
export const maxDuration = 60;
const WORK_MS = 40_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only an admin may use this. Everyone else gets "not found", so the address does not advertise itself.
const notFound = () => NextResponse.json({ error: "Not found" }, { status: 404 });

export async function GET() {
  if (!(await getNewsletterAdmin())) return notFound();
  return NextResponse.json({
    subscribers: await countConsented(),
    sends: await recentSends(),
    emailConfigured: Boolean(process.env.RESEND_API_KEY),
    senderConfigured: Boolean(process.env.RESEND_FROM),
  });
}

/** Sends one written-down update to everyone who still has to get it. */
async function work(sendId: string, apiKey: string, from: string) {
  const send = await readSend(sendId);
  if (!send) return NextResponse.json({ error: "That update was not found." }, { status: 404 });
  const { subject, body_md: bodyMd } = send;
  // Read again each time: someone who unsubscribed since the first part must not get the rest.
  const recipients = new Map((await listConsented()).map((r) => [r.user_id, r]));
  const deliveries = deliveriesOf(sendId);
  await deliveries.releaseStale();
  const result = await deliver({
    ...deliveries,
    recipients,
    deadline: Date.now() + WORK_MS,
    send: async (people) => {
      const tokens = await tokensFor(people.map((p) => recipients.get(p.user_id)!));
      const messages = people.map((p) => {
        const token = tokens.get(p.user_id) as string;
        const { html, text } = renderNewsletterEmail({
          subject, bodyMd, unsubscribeUrl: unsubscribePageUrl(SITE_URL, token), brandName: BRAND.name, settingsUrl: `${SITE_URL}/settings`, postalAddress,
        });
        return { to: p.email, subject, html, text, headers: listUnsubscribeHeaders(unsubscribeApiUrl(SITE_URL, token)) };
      });
      const who = createHash("sha256").update(people.map((p) => p.user_id).join(",")).digest("hex").slice(0, 32);
      return sendBatch({ apiKey, from, messages, idempotencyKey: `newsletter-${sendId}-${who}` });
    },
  });
  const { waiting } = await saveProgress(sendId);
  return NextResponse.json({ ok: waiting === 0 && result.unsure === 0, test: false, sent: result.sent, unsure: result.unsure, waiting, stopped: result.stopped, error: result.error });
}

// Body: { subject, bodyMd, test?: boolean, sendId?: string, confirmCount?: number } or { continueId: string }
// Without an explicit test:false this only ever emails the admin. A real send also needs confirmCount to match the
// number of subscribers right now, so a page left open can not email more people than it showed.
export async function POST(request: Request) {
  if (!isSameOrigin(request.headers, request.url, SITE_URL)) {
    return NextResponse.json({ error: "This request did not come from the app." }, { status: 403 });
  }
  const admin = await getNewsletterAdmin();
  if (!admin?.email) return notFound();

  const body = await request.json().catch(() => null);
  try {
    return await handle(body, { id: admin.id, email: admin.email });
  } catch (error) {
    console.error("newsletter send failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "The app could not read or save the list just now. Look at \"Sent so far\" before you try again." }, { status: 500 });
  }
}

async function handle(body: Record<string, unknown> | null, admin: { id: string; email: string }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return NextResponse.json({ error: "Email sending is not set up yet." }, { status: 503 });
  if (!tokenSecret(process.env)) return NextResponse.json({ error: "Unsubscribe links are not set up yet." }, { status: 503 });
  const from = process.env.RESEND_FROM;
  const noSender = () =>
    NextResponse.json(
      { error: "No sender address is set. Verify your domain with the email setup in Shipyard first: the shared test sender can only email you." },
      { status: 400 },
    );

  if (typeof body?.continueId === "string") {
    if (!UUID_RE.test(body.continueId)) return NextResponse.json({ error: "That update was not found." }, { status: 404 });
    return from ? work(body.continueId, apiKey, from) : noSender();
  }

  const composed = checkCompose({ subject: body?.subject, bodyMd: body?.bodyMd });
  if (!composed.ok) return NextResponse.json({ error: composed.error }, { status: 400 });
  const { subject, bodyMd } = composed;
  const test = body?.test !== false;

  const settingsUrl = `${SITE_URL}/settings`;

  if (test) {
    const token = await tokenForUser(admin.id);
    const { html, text } = renderNewsletterEmail({ subject: `[Test] ${subject}`, bodyMd, unsubscribeUrl: unsubscribePageUrl(SITE_URL, token), brandName: BRAND.name, settingsUrl, postalAddress });
    const sent = await sendOne({
      apiKey,
      // The shared test sender only delivers to the account owner, which is fine for a test to yourself.
      from: process.env.RESEND_FROM || `${BRAND.name} <onboarding@resend.dev>`,
      message: { to: admin.email, subject: `[Test] ${subject}`, html, text, headers: token ? listUnsubscribeHeaders(unsubscribeApiUrl(SITE_URL, token)) : undefined },
    });
    if (!sent.ok) return NextResponse.json({ error: `Could not send the test (${sent.error}).` }, { status: 502 });
    await recordTest({ subject, bodyMd, sentBy: admin.id });
    return NextResponse.json({ ok: true, test: true, sent: 1, to: admin.email });
  }

  if (!from) return noSender();
  const sendId = body?.sendId;
  if (typeof sendId !== "string" || !UUID_RE.test(sendId)) return NextResponse.json({ error: "Reload this page and send again." }, { status: 400 });

  const recipients = consentedRecipients(await listConsented());
  if (recipients.length === 0) return NextResponse.json({ error: "Nobody has said yes to updates yet." }, { status: 400 });
  if (Number(body?.confirmCount) !== recipients.length) {
    return NextResponse.json({ error: `There are ${recipients.length} subscribers now. Check the number and confirm again.`, subscribers: recipients.length }, { status: 409 });
  }
  if (await sentRecently(subject)) {
    return NextResponse.json({ error: "This subject was sent less than 15 minutes ago. Change the subject if you really want to send it again." }, { status: 409 });
  }

  // The update and its list of people are written down BEFORE sending, so nothing is lost if the server stops half way.
  if ((await startSend({ id: sendId, subject, bodyMd, sentBy: admin.id, recipients: recipients as Awaited<ReturnType<typeof listConsented>> })) === "exists") {
    return NextResponse.json({ error: "This update is already being sent. Look at \"Sent so far\"." }, { status: 409 });
  }
  return work(sendId, apiKey, from);
}
