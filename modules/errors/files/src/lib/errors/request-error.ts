import "server-only";
import { serverReport } from "./core.mjs";
import { reportError } from "./report";

/** An error nobody caught, as src/instrumentation.ts gets it from Next.js. Never throws. */
export async function reportServerError(error: unknown, request: { path: string; method: string }, context: { routePath: string; routeType: string }): Promise<void> {
  await reportError(serverReport(error, { ...context, method: request.method }));
}
