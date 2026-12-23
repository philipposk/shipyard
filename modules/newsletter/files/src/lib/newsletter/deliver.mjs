// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.
// Works through the people who still have to get one update. The database and the email service are passed in.
//
// Each person is taken from the list ("sending") before their email goes out, so two sends at the same time can never
// both take the same person, and a send that stops half way can be continued without mailing anyone twice.

export const CHUNK = 100;

/**
 * @typedef {"sent" | "refused" | "unsure"} Outcome
 *   sent: the service took them. refused: it took none (a daily limit, a wrong address): they stay on the list.
 *   unsure: the connection broke, so it may have sent them. They are never sent again by themselves.
 */

/**
 * @param {{
 *   nextWaiting: (limit: number) => Promise<string[]>,
 *   claim: (ids: string[]) => Promise<string[]>,
 *   settle: (ids: string[], state: "sent" | "waiting" | "unsure" | "skipped") => Promise<void>,
 *   recipients: Map<string, { user_id: string, email: string }>,
 *   send: (people: { user_id: string, email: string }[]) => Promise<{ outcome: Outcome, error?: string }>,
 *   deadline: number,
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   pauseMs?: number,
 * }} input
 * @returns {Promise<{ sent: number, unsure: number, error: string | null, stopped: "done" | "time" | "refused" }>}
 */
export async function deliver({ nextWaiting, claim, settle, recipients, send, deadline, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pauseMs = 600 }) {
  let sent = 0;
  let unsure = 0;
  let error = null;
  for (let first = true; ; first = false) {
    if (now() >= deadline) return { sent, unsure, error, stopped: "time" };
    const ids = await claim(await nextWaiting(CHUNK));
    if (ids.length === 0) {
      // Nothing left, or another send took these: look once more before calling it done.
      if ((await nextWaiting(1)).length === 0) return { sent, unsure, error, stopped: "done" };
      await sleep(pauseMs);
      continue;
    }
    const people = ids.map((id) => recipients.get(id)).filter((p) => p !== undefined);
    const gone = ids.filter((id) => !recipients.has(id));
    if (gone.length > 0) await settle(gone, "skipped");
    if (people.length === 0) continue;

    if (!first) await sleep(pauseMs);
    const peopleIds = people.map((p) => p.user_id);
    const result = await send(people);
    if (result.outcome === "sent") {
      await settle(peopleIds, "sent");
      sent += people.length;
    } else if (result.outcome === "unsure") {
      await settle(peopleIds, "unsure");
      unsure += people.length;
      error = result.error ?? null;
    } else {
      // Refused: the next hundred would be refused too, so stop and let the owner continue later.
      await settle(peopleIds, "waiting");
      return { sent, unsure, error: result.error ?? null, stopped: "refused" };
    }
  }
}
