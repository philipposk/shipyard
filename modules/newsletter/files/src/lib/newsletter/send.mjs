// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.
// Sends emails through Resend. The network call is passed in (`fetchImpl`), so tests never reach the internet.
// Error messages never contain the key.

export const BATCH_SIZE = 100;
const API = "https://api.resend.com";

/** A short, safe description of a failed Resend answer. */
async function describeFailure(res) {
  let name = "";
  try {
    const body = await res.json();
    name = typeof body?.name === "string" ? body.name.replace(/[^\w ]/g, "").slice(0, 60) : "";
  } catch {
    // no JSON body
  }
  return `Resend ${res.status}${name ? ` (${name})` : ""}`;
}

const asMessage = (from, m) => ({
  from,
  to: [m.to],
  subject: m.subject,
  html: m.html,
  text: m.text,
  ...(m.headers ? { headers: m.headers } : {}),
});

/**
 * Sends one email. @param {{ apiKey: string, from: string, message: object, fetchImpl?: typeof fetch }} input
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
export async function sendOne({ apiKey, from, message, fetchImpl = fetch }) {
  try {
    const res = await fetchImpl(`${API}/emails`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(asMessage(from, message)),
    });
    return res.ok ? { ok: true } : { ok: false, error: await describeFailure(res) };
  } catch {
    return { ok: false, error: "Could not reach Resend" };
  }
}

/** Refusals that waiting a second does not cure: the day's or month's allowance is used up. */
const QUOTA = /daily_quota|monthly_quota/;

/**
 * Sends up to 100 emails in one request, one per person. `idempotencyKey` makes a repeated request safe: Resend sends
 * the same key only once, so a broken connection is simply tried again.
 * @param {{
 *   apiKey: string,
 *   from: string,
 *   messages: { to: string, subject: string, html: string, text?: string, headers?: Record<string, string> }[],
 *   idempotencyKey: string,
 *   fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>,
 * }} input
 * @returns {Promise<{ outcome: import("./deliver.mjs").Outcome, error?: string }>}
 */
export async function sendBatch({ apiKey, from, messages, idempotencyKey, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (messages.length > BATCH_SIZE) throw new Error(`At most ${BATCH_SIZE} emails fit in one request`);
  /** @type {{ outcome: import("./deliver.mjs").Outcome, error?: string }} */
  let last = { outcome: "unsure", error: "Could not reach Resend" };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1500 * attempt);
    try {
      const res = await fetchImpl(`${API}/emails/batch`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
        body: JSON.stringify(messages.map((m) => asMessage(from, m))),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) return { outcome: "sent" };
      const error = await describeFailure(res);
      if (res.status >= 500 || res.status === 409) last = { outcome: "unsure", error };
      else if (res.status === 429 && !QUOTA.test(error)) last = { outcome: "refused", error };
      else return { outcome: "refused", error };
    } catch {
      last = { outcome: "unsure", error: "Could not reach Resend" };
    }
  }
  return last;
}
