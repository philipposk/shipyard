import Link from "next/link";
import { AppShell } from "@/components/AppShell";
import { BRAND, CONTACT_EMAIL, SIGNUP_MODE } from "@/lib/constants";
import { pageMetadata } from "@/lib/page-metadata";
import { hasSessionCookie } from "@/lib/session";

export const metadata = pageMetadata({
  title: "Help",
  description: `Help with signing in to ${BRAND.name}, and how to get in touch.`,
  path: "/help",
});

export default async function HelpPage() {
  const contact = CONTACT_EMAIL ? (
    <>
      Write to{" "}
      <a href={`mailto:${CONTACT_EMAIL}`} className="link">
        {CONTACT_EMAIL}
      </a>
    </>
  ) : (
    <>Contact the person who runs {BRAND.name}</>
  );

  return (
    <AppShell signedIn={await hasSessionCookie()}>
      <h1 className="page-title mb-4">Help</h1>
      <div className="space-y-5">
        <section className="space-y-1">
          <h2 className="text-lg">I cannot sign in</h2>
          {SIGNUP_MODE === "verified" ? (
            <p className="muted">
              <Link href="/sign-in?mode=forgot" className="link">
                Ask for a new password
              </Link>{" "}
              and open the link in the email. Check your spam folder too.
            </p>
          ) : (
            // Starter sign-up sends no emails, so a reset link cannot be promised here.
            <p className="muted">{contact} and ask for a new password.</p>
          )}
        </section>
        <section className="space-y-1">
          <h2 className="text-lg">I want to delete my account</h2>
          <p className="muted">
            Open{" "}
            <Link href="/settings" className="link">
              Settings
            </Link>{" "}
            and choose &ldquo;Delete my account&rdquo; at the bottom.
          </p>
        </section>
        <section className="space-y-1">
          <h2 className="text-lg">Something else</h2>
          <p className="muted">{contact}.</p>
        </section>
      </div>
    </AppShell>
  );
}
