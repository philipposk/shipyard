import { AppShell } from "@/components/AppShell";
import { BRAND } from "@/lib/constants";
import { pageMetadata } from "@/lib/page-metadata";
import { hasSessionCookie } from "@/lib/session";

export const metadata = pageMetadata({
  title: "About",
  description: `What ${BRAND.name} is and who it is for.`,
  path: "/about",
});

export default async function AboutPage() {
  return (
    <AppShell signedIn={await hasSessionCookie()}>
      <h1 className="page-title mb-4">About {BRAND.name}</h1>
      {/* Write two or three real sentences here: who made this app, for whom, and what it does not do. */}
      <p className="muted">{BRAND.description}</p>
    </AppShell>
  );
}
