"use client";

import { useEffect } from "react";

interface ErrorScreenProps {
  error: Error & { digest?: string };
  retry: () => void;
}

/** The "something went wrong" page: a way to retry and a way home, never a bare error. */
export function ErrorScreen({ error, retry }: ErrorScreenProps) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="text-center py-12">
      <h1 className="page-title mb-2">Something went wrong</h1>
      <p className="text-sm mb-6 muted">This page could not load. Try again, or come back in a few minutes.</p>
      <div className="flex flex-wrap justify-center gap-2">
        {/* retry asks the server again; the older reset() only drew the same broken answer once more. */}
        <button type="button" className="btn btn-primary" onClick={() => retry()}>
          Try again
        </button>
        {/* A full page load, which also clears whatever state broke (and works when the page frame itself is broken). */}
        <button type="button" className="btn btn-secondary" onClick={() => window.location.assign(window.location.origin)}>
          Back home
        </button>
      </div>
    </div>
  );
}
