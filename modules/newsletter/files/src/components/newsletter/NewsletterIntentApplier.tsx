"use client";

import { useEffect } from "react";
import { clearPendingOptIn, readPendingOptIn } from "@/lib/newsletter/intent";

/**
 * Applies the "email me updates" tick from the sign-up form, once, the first time the person is signed in.
 * Renders nothing. Without a saved tick it does nothing at all.
 */
export function NewsletterIntentApplier() {
  useEffect(() => {
    const pending = readPendingOptIn();
    if (!pending) return;
    fetch("/api/newsletter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscribed: true, source: "signup", expectEmail: pending.email }),
    })
      .then(async (res) => {
        // Settled only when it was saved, or when the server says this tick can never count (another account, or an
        // address that was not confirmed). Everything else (not signed in yet, a profile to finish first, a server
        // fault) keeps the tick for a later page.
        const settled = res.ok || (await res.json().catch(() => ({})).then((d) => Boolean(d.mismatch || d.needsVerified)));
        if (settled) clearPendingOptIn();
      })
      .catch(() => {
        // offline: keep it for next time
      });
  }, []);
  return null;
}
