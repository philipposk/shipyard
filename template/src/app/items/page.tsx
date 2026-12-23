import type { Metadata } from "next";
import { AppShell } from "@/components/AppShell";
import { requireUser } from "@/lib/session";
import { ItemsClient } from "./items-client";

export const metadata: Metadata = { title: "Items" };

export default async function ItemsPage() {
  const user = await requireUser("/items");
  return (
    <AppShell signedIn userLabel={user.email ?? undefined}>
      <ItemsClient />
    </AppShell>
  );
}
