import type { Instrumentation } from "next";

// Next.js calls this for every error nobody caught on the server: a page that throws while it is drawn, a route or a
// form action. The visitor only gets a short error code; the real words go to the error log and the owner's email.
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME === "edge") return;
  const { reportServerError } = await import("@/lib/errors/request-error");
  await reportServerError(error, request, context);
};
