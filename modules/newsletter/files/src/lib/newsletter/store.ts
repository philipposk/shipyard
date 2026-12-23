import "server-only";
import { createSupabaseAdmin } from "@/lib/admin";
import { consentNotBefore, consentedRecipients, hashToken, tokenSecret, unsubscribeTokenFor } from "./core.mjs";

// The only file that writes the email list. It uses the secret server key: people change their own subscription
// through /api/newsletter, which first checks who is signed in and only ever touches that person's row.

export interface Recipient {
  user_id: string;
  email: string;
  status: string;
  consent_at: string | null;
  unsubscribe_token_hash: string;
}

export interface SendRecord {
  id: string;
  subject: string;
  test: boolean;
  recipients: number;
  /** Still to be sent: the owner can continue. */
  waiting: number;
  /** The connection broke while sending to them. */
  unsure: number;
  sent_at: string;
}

const secretOrThrow = () => {
  const found = tokenSecret(process.env);
  if (!found) throw new Error("Newsletter secret is missing");
  return found.secret;
};

/** Saves a yes or no from one person. A yes keeps the first consent time if they had already said yes. */
export async function setConsent(input: { userId: string; email: string; subscribed: boolean; source: string }): Promise<void> {
  const db = createSupabaseAdmin();
  const now = new Date().toISOString();
  const { data: existing, error: readError } = await db
    .from("newsletter_subscribers")
    .select("status, consent_at, consent_source")
    .eq("user_id", input.userId)
    .maybeSingle();
  if (readError) throw new Error(readError.message);
  const token = unsubscribeTokenFor(secretOrThrow(), input.userId);
  const keepConsent = input.subscribed && existing?.status === "subscribed" && existing.consent_at;
  const row = {
    user_id: input.userId,
    email: input.email,
    status: input.subscribed ? "subscribed" : "unsubscribed",
    consent_at: input.subscribed ? (keepConsent ? existing.consent_at : now) : (existing?.consent_at ?? null),
    consent_source: input.subscribed ? (keepConsent ? existing.consent_source : input.source) : (existing?.consent_source ?? null),
    unsubscribed_at: input.subscribed ? null : now,
    unsubscribe_token_hash: hashToken(token),
    updated_at: now,
  };
  const { error } = await db.from("newsletter_subscribers").upsert(row, { onConflict: "user_id" });
  if (error) throw new Error(error.message);
}

/** "done" also for someone who already unsubscribed: clicking the link twice is not an error. */
export async function unsubscribeByToken(token: string): Promise<"done" | "invalid"> {
  const db = createSupabaseAdmin();
  const { data, error } = await db
    .from("newsletter_subscribers")
    .select("user_id, status")
    .eq("unsubscribe_token_hash", hashToken(token))
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return "invalid";
  if (data.status === "subscribed") {
    const now = new Date().toISOString();
    const { error: updateError } = await db
      .from("newsletter_subscribers")
      .update({ status: "unsubscribed", unsubscribed_at: now, updated_at: now })
      .eq("user_id", data.user_id);
    if (updateError) throw new Error(updateError.message);
  }
  return "done";
}

/** Everyone who said yes, in pages (one request returns at most 1000 rows). */
export async function listConsented(): Promise<Recipient[]> {
  const db = createSupabaseAdmin();
  const all: Recipient[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db
      .from("newsletter_subscribers")
      .select("user_id, email, status, consent_at, unsubscribe_token_hash")
      .eq("status", "subscribed")
      .not("consent_at", "is", null)
      .order("user_id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    all.push(...((data ?? []) as Recipient[]));
    if (!data || data.length < PAGE) break;
  }
  // Checked again in code: nobody who did not say yes is ever returned.
  return consentedRecipients(all, consentNotBefore(process.env)) as Recipient[];
}

export async function countConsented(): Promise<number> {
  return (await listConsented()).length;
}

/**
 * The unsubscribe token for each recipient. If the secret changed since someone signed up, their stored fingerprint
 * is renewed so the link in this email works.
 */
export async function tokensFor(recipients: Recipient[]): Promise<Map<string, string>> {
  const db = createSupabaseAdmin();
  const secret = secretOrThrow();
  const tokens = new Map<string, string>();
  for (const r of recipients) {
    const token = unsubscribeTokenFor(secret, r.user_id);
    tokens.set(r.user_id, token);
    const hash = hashToken(token);
    if (r.unsubscribe_token_hash !== hash) {
      await db.from("newsletter_subscribers").update({ unsubscribe_token_hash: hash }).eq("user_id", r.user_id);
    }
  }
  return tokens;
}

/** One person's own subscription as the admin sees it (used for the test email's footer). */
export async function tokenForUser(userId: string): Promise<string | null> {
  const db = createSupabaseAdmin();
  const { data } = await db.from("newsletter_subscribers").select("status").eq("user_id", userId).maybeSingle();
  return data?.status === "subscribed" ? unsubscribeTokenFor(secretOrThrow(), userId) : null;
}

/** Written after a test to yourself. Real sends go through startSend. */
export async function recordTest(input: { subject: string; bodyMd: string; sentBy: string }): Promise<void> {
  const db = createSupabaseAdmin();
  await db.from("newsletter_sends").insert({ subject: input.subject, body_md: input.bodyMd, sent_by: input.sentBy, test: true, recipients: 1 });
}

/**
 * Writes down an update and everyone who should get it, before the first email leaves. `id` is made in the browser, once
 * per update, so pressing Send twice (two tabs, a retried request) finds the row there already: "exists".
 */
export async function startSend(input: { id: string; subject: string; bodyMd: string; sentBy: string; recipients: Recipient[] }): Promise<"started" | "exists"> {
  const db = createSupabaseAdmin();
  const { error } = await db
    .from("newsletter_sends")
    .insert({ id: input.id, subject: input.subject, body_md: input.bodyMd, sent_by: input.sentBy, test: false, recipients: 0 });
  if (error?.code === "23505") return "exists";
  if (error) throw new Error(error.message);
  for (let i = 0; i < input.recipients.length; i += 500) {
    const rows = input.recipients.slice(i, i + 500).map((r) => ({ send_id: input.id, user_id: r.user_id }));
    const { error: listError } = await db.from("newsletter_deliveries").insert(rows);
    if (listError) {
      // Nothing has been sent yet: take the half-written update back so Send can be pressed again.
      await db.from("newsletter_deliveries").delete().eq("send_id", input.id);
      await db.from("newsletter_sends").delete().eq("id", input.id);
      throw new Error(listError.message);
    }
  }
  return "started";
}

export async function readSend(id: string): Promise<{ subject: string; body_md: string } | null> {
  const db = createSupabaseAdmin();
  const { data, error } = await db.from("newsletter_sends").select("subject, body_md").eq("id", id).eq("test", false).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

type DeliveryState = "waiting" | "sending" | "sent" | "unsure" | "skipped";

/** The database half of deliver() for one update. */
export function deliveriesOf(sendId: string) {
  const db = createSupabaseAdmin();
  const rows = () => db.from("newsletter_deliveries");
  const setState = (state: DeliveryState) => rows().update({ state, updated_at: new Date().toISOString() }).eq("send_id", sendId);
  return {
    async nextWaiting(limit: number): Promise<string[]> {
      const { data, error } = await rows().select("user_id").eq("send_id", sendId).eq("state", "waiting").order("user_id").limit(limit);
      if (error) throw new Error(error.message);
      return (data ?? []).map((r) => r.user_id as string);
    },
    /** Only the people this call really took: the database changes each row once. */
    async claim(ids: string[]): Promise<string[]> {
      if (ids.length === 0) return [];
      const { data, error } = await setState("sending").eq("state", "waiting").in("user_id", ids).select("user_id");
      if (error) throw new Error(error.message);
      return (data ?? []).map((r) => r.user_id as string).sort();
    },
    async settle(ids: string[], state: "waiting" | "sent" | "unsure" | "skipped"): Promise<void> {
      const { error } = await setState(state).in("user_id", ids);
      if (error) throw new Error(error.message);
    },
    /** People taken by a send that was cut off: it is not known whether their email left. */
    async releaseStale(minutes = 10): Promise<void> {
      const before = new Date(Date.now() - minutes * 60 * 1000).toISOString();
      const { error } = await setState("unsure").eq("state", "sending").lt("updated_at", before);
      if (error) throw new Error(error.message);
    },
  };
}

async function countDeliveries(sendId: string, states: DeliveryState[]): Promise<number> {
  const db = createSupabaseAdmin();
  const { count, error } = await db
    .from("newsletter_deliveries")
    .select("user_id", { count: "exact" })
    .eq("send_id", sendId)
    .in("state", states)
    .limit(1);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** Stores how many people have got an update so far. */
export async function saveProgress(sendId: string): Promise<{ sent: number; waiting: number }> {
  const sent = await countDeliveries(sendId, ["sent"]);
  const db = createSupabaseAdmin();
  const { error } = await db.from("newsletter_sends").update({ recipients: sent }).eq("id", sendId);
  if (error) throw new Error(error.message);
  return { sent, waiting: await countDeliveries(sendId, ["waiting"]) };
}

export async function recentSends(limit = 10): Promise<SendRecord[]> {
  const db = createSupabaseAdmin();
  const { data, error } = await db.from("newsletter_sends").select("id, subject, test, recipients, sent_at").order("sent_at", { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  return Promise.all(
    (data ?? []).map(async (send) => ({
      ...(send as Omit<SendRecord, "waiting" | "unsure">),
      waiting: send.test ? 0 : await countDeliveries(send.id, ["waiting"]),
      unsure: send.test ? 0 : await countDeliveries(send.id, ["unsure", "sending"]),
    })),
  );
}

/** Was this subject already sent for real in the last few minutes? (the same update written twice) */
export async function sentRecently(subject: string, minutes = 15): Promise<boolean> {
  const db = createSupabaseAdmin();
  const since = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const { data, error } = await db.from("newsletter_sends").select("id").eq("test", false).eq("subject", subject).gte("sent_at", since).limit(1);
  // Not knowing is no reason to mail everyone: the send stops and can be tried again.
  if (error) throw new Error(error.message);
  return Boolean(data?.length);
}
