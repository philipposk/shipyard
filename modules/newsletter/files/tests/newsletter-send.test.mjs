import { test } from "node:test";
import assert from "node:assert/strict";
import { sendBatch, sendOne, BATCH_SIZE } from "../src/lib/newsletter/send.mjs";

// Put together here so no real-looking key sits in the file (the key-leak scan would complain).
const KEY = ["re", "thiskeyshouldneverappearanywhere"].join("_");
const msg = (i) => ({ to: `user${i}@example.com`, subject: "Hi", html: "<p>x</p>", text: "x", headers: { "List-Unsubscribe": `<https://e.co/u?token=${i}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
const many = (n) => Array.from({ length: n }, (_, i) => msg(i));
const reply = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

function fakeFetch(statuses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const next = statuses[Math.min(calls.length - 1, statuses.length - 1)];
    if (next instanceof Error) throw next;
    return reply(next, next >= 400 ? { name: "validation_error", message: `bad ${KEY}` } : { data: [] });
  };
  fn.calls = calls;
  return fn;
}

const batch = (n, fetchImpl, sleeps = []) => sendBatch({ apiKey: KEY, from: "Shop <hi@shop.example.com>", messages: many(n), idempotencyKey: "newsletter-9", fetchImpl, sleep: async (ms) => sleeps.push(ms) });

test("one request, one email per person, with the unsubscribe headers on each", async () => {
  const fetchImpl = fakeFetch([200]);
  assert.deepEqual(await batch(BATCH_SIZE, fetchImpl), { outcome: "sent" });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, "https://api.resend.com/emails/batch");
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(fetchImpl.calls[0].init.headers["Idempotency-Key"], "newsletter-9");
  for (const m of fetchImpl.calls[0].body) assert.equal(m.to.length, 1, "every recipient is alone in the To field");
  assert.equal(fetchImpl.calls[0].body[0].headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  await assert.rejects(() => batch(BATCH_SIZE + 1, fetchImpl));
});

test("a refused request says so at once, and the key never shows", async () => {
  const fetchImpl = fakeFetch([422]);
  const result = await batch(3, fetchImpl);
  assert.deepEqual(result, { outcome: "refused", error: "Resend 422 (validation_error)" });
  assert.equal(fetchImpl.calls.length, 1);
  assert.ok(!JSON.stringify(result).includes(KEY));
});

test("too fast (429) is tried again; a used-up daily allowance is not", async () => {
  const again = fakeFetch([429, 200]);
  assert.equal((await batch(3, again)).outcome, "sent");
  const never = fakeFetch([429]);
  assert.equal((await batch(3, never)).outcome, "refused");
  assert.equal(never.calls.length, 3);
  let calls = 0;
  const quota = await batch(3, async () => { calls++; return reply(429, { name: "daily_quota_exceeded" }); });
  assert.deepEqual([quota.outcome, calls], ["refused", 1]);
});

test("a broken connection is tried again with the same key, then reported as not sure", async () => {
  const once = fakeFetch([new Error(`connect failed for ${KEY}`), 200]);
  assert.equal((await batch(2, once)).outcome, "sent");
  assert.equal(once.calls[0].init.headers["Idempotency-Key"], once.calls[1].init.headers["Idempotency-Key"]);
  const down = await batch(2, fakeFetch([new Error(KEY)]));
  assert.deepEqual(down, { outcome: "unsure", error: "Could not reach Resend" });
  assert.equal((await batch(2, fakeFetch([500]))).outcome, "unsure");
});

test("sendOne sends a single email and reports a safe error", async () => {
  const ok = fakeFetch([200]);
  assert.deepEqual(await sendOne({ apiKey: KEY, from: "a@b.co", message: msg(1), fetchImpl: ok }), { ok: true });
  assert.equal(ok.calls[0].url, "https://api.resend.com/emails");
  assert.deepEqual(ok.calls[0].body.to, ["user1@example.com"]);
  const bad = await sendOne({ apiKey: KEY, from: "a@b.co", message: msg(1), fetchImpl: fakeFetch([403]) });
  assert.equal(bad.ok, false);
  assert.ok(!bad.error.includes(KEY));
  const down = await sendOne({ apiKey: KEY, from: "a@b.co", message: msg(1), fetchImpl: fakeFetch([new Error("x")]) });
  assert.equal(down.error, "Could not reach Resend");
});
