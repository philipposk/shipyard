import { AppShell } from "@/components/AppShell";
import { LegalDocument } from "@/components/LegalDocument";
import { controller, privacy, updatedAt } from "@/lib/legal-content";
import { BRAND } from "@/lib/constants";
import { pageMetadata } from "@/lib/page-metadata";
import { hasSessionCookie } from "@/lib/session";

export const metadata = pageMetadata({
  title: "Privacy Policy",
  description: `What ${BRAND.name} stores about you, why, and your choices.`,
  path: "/privacy",
});

// The words live in src/lib/legal-content.ts (written by Shipyard's legal-generate script).
export default async function PrivacyPage() {
  return (
    <AppShell signedIn={await hasSessionCookie()}>
      <LegalDocument title="Privacy Policy" sections={privacy} updatedAt={updatedAt} controller={controller} />
    </AppShell>
  );
}
