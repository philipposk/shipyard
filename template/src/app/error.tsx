"use client";

import { ErrorScreen } from "@/components/ErrorScreen";

// Shown when a page crashes while it is running. Shipyard's "errors" module replaces this file with one that also reports the problem.
export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main id="main-content" tabIndex={-1} className="app-main">
      <ErrorScreen error={error} reset={reset} />
    </main>
  );
}
