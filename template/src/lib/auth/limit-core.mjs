// Plain JavaScript on purpose: `npm test` loads this file directly, without a build step.
import { createHmac } from "node:crypto";
import { createLimiter } from "../rate-limit.mjs";

/**
 * The address a request came from. Vercel sets this header itself, so a caller cannot make it up there. On another host,
 * check that the server in front of the app overwrites `x-forwarded-for`, or anyone can invent an address per request.
 * @param {{ get(name: string): string | null }} headers
 */
export function callerIp(headers) {
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/**
 * A limit that every server of the app shares, because the count is kept in the database (`take_rate_limit` in
 * 0004_limits.sql). If the database does not answer, the count in this server's own memory is used instead.
 * @param {string} name what is limited, for example "signup"
 * @param {{ max: number, windowSec: number }} rule
 * @param {{ rpc: (fn: string, args: object) => PromiseLike<{ data: unknown, error: unknown }>, secret: string }} store
 */
export function createSharedLimiter(name, { max, windowSec }, store) {
  const memory = createLimiter({ windowMs: windowSec * 1000, max });
  return {
    /** Counts one request from `who`. Returns 0 when it may go on, else the seconds to wait. @param {string} who @returns {Promise<number>} */
    async take(who) {
      const local = memory.check(who);
      if (!local.ok) return local.retryAfterSec;
      memory.record(who);
      try {
        const key = `${name}:${createHmac("sha256", store.secret).update(who).digest("hex").slice(0, 40)}`;
        const { data, error } = await store.rpc("take_rate_limit", { limit_key: key, max_hits: max, window_seconds: windowSec });
        return !error && typeof data === "number" && data > 0 ? data : 0;
      } catch {
        return 0;
      }
    },
  };
}
