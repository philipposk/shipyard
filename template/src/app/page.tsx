import Link from "next/link";
import { AppShell } from "@/components/AppShell";
import { HOME_PATTERNS } from "@/components/home";
import { getSessionUser, sessionUnavailable } from "@/lib/session";
import { SITE_DESCRIPTION } from "@/lib/constants";
import { HOME_STYLE } from "@/lib/theme";
import { AUTH_TIMEOUT_MESSAGE } from "@/lib/supabase/auth-fetch.mjs";
import { pageMetadata } from "@/lib/page-metadata";

export const metadata = pageMetadata({ path: "/" });

export default async function HomePage({ searchParams }: { searchParams: Promise<{ notice?: string | string[] }> }) {
  const user = await getSessionUser();
  const { notice } = await searchParams;

  if (user) {
    return (
      <AppShell signedIn userLabel={user.email ?? undefined}>
        <div className="page-header">
          <h1 className="page-title">Home</h1>
        </div>
        <div className="card card-pad">
          <p className="mb-4">{SITE_DESCRIPTION}</p>
          <Link href="/items" className="btn btn-primary">
            Open items
          </Link>
        </div>
      </AppShell>
    );
  }

  // Signed in, but the check did not answer: never show a member the page for visitors.
  if (await sessionUnavailable()) {
    return (
      <AppShell signedIn nav={false}>
        <div className="text-center py-12">
          <h1 className="page-title mb-2">One moment</h1>
          <p className="muted mb-6" role="alert">{AUTH_TIMEOUT_MESSAGE}</p>
          {/* A plain link on purpose: a full page load asks again. */}
          <a href="" className="btn btn-primary">Try again</a>
        </div>
      </AppShell>
    );
  }

  // Visitors who are not signed in see the landing page. HOME_STYLE (set by the design step) picks the pattern,
  // and src/lib/home-content.ts holds the words.
  const Home = HOME_PATTERNS[HOME_STYLE];
  return (
    <AppShell wide>
      {notice === "account-deleted" ? (
        <p className="card card-pad mt-0 mb-4" role="status">
          Your account has been deleted.
        </p>
      ) : null}
      {notice === "account-data-deleted" ? (
        <p className="card card-pad mt-0 mb-4" role="status">
          Your data in this app has been deleted. Your login stays, because other apps use it too.
        </p>
      ) : null}
      <Home />
    </AppShell>
  );
}
