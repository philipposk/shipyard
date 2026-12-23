import { test } from "node:test";
import assert from "node:assert/strict";
import { deliver, CHUNK } from "../src/lib/newsletter/deliver.mjs";

/** A list in memory that behaves like the table: each person can be taken once. */
function list(n) {
  const people = new Map(Array.from({ length: n }, (_, i) => [`u${String(i).padStart(4, "0")}`, "waiting"]));
  const recipients = new Map([...people.keys()].map((id) => [id, { user_id: id, email: `${id}@example.com` }]));
  const mailed = [];
  return {
    people, recipients, mailed,
    count: (state) => [...people.values()].filter((s) => s === state).length,
    nextWaiting: async (limit) => [...people].filter(([, s]) => s === "waiting").slice(0, limit).map(([id]) => id),
    claim: async (ids) => ids.filter((id) => people.get(id) === "waiting" && people.set(id, "sending")),
    settle: async (ids, state) => { for (const id of ids) people.set(id, state); },
  };
}
const run = (l, send, extra = {}) => deliver({ ...l, send, deadline: Infinity, sleep: async () => {}, ...extra });
const accept = (l) => async (people) => { l.mailed.push(...people.map((p) => p.user_id)); return { outcome: "sent" }; };

test("everyone gets it once, a hundred at a time", async () => {
  const l = list(250);
  const sizes = [];
  const result = await run(l, async (p) => { sizes.push(p.length); return accept(l)(p); });
  assert.deepEqual(result, { sent: 250, unsure: 0, error: null, stopped: "done" });
  assert.deepEqual(sizes, [CHUNK, CHUNK, 50]);
  assert.equal(new Set(l.mailed).size, 250);
});

test("a daily limit stops it, and continuing reaches the rest without mailing anyone twice", async () => {
  const l = list(250);
  let left = 100;
  const limited = async (p) => (left >= p.length ? ((left -= p.length), accept(l)(p)) : { outcome: "refused", error: "Resend 429 (daily_quota_exceeded)" });
  assert.equal((await run(l, limited)).stopped, "refused");
  assert.deepEqual([l.count("sent"), l.count("waiting")], [100, 150]);
  left = 1000;
  assert.equal((await run(l, limited)).sent, 150);
  assert.equal(l.mailed.length, 250);
  assert.equal(new Set(l.mailed).size, 250);
});

test("two sends at the same time share the list", async () => {
  const l = list(350);
  await Promise.all([run(l, accept(l)), run(l, accept(l))]);
  assert.equal(l.mailed.length, 350);
  assert.equal(new Set(l.mailed).size, 350);
});

test("someone who unsubscribed in between is skipped; a broken connection is never repeated", async () => {
  const l = list(3);
  l.recipients.delete("u0001");
  const result = await run(l, async () => ({ outcome: "unsure", error: "Could not reach Resend" }));
  assert.deepEqual([result.unsure, l.people.get("u0001"), l.count("unsure"), l.count("waiting")], [2, "skipped", 2, 0]);
});

test("it stops before the server would cut it off", async () => {
  const l = list(300);
  let clock = 0;
  const result = await run(l, async (p) => { clock += 30; return accept(l)(p); }, { deadline: 50, now: () => clock });
  assert.deepEqual([result.stopped, l.count("sent"), l.count("sending")], ["time", 200, 0]);
});
