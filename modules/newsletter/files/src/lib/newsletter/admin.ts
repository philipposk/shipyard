import "server-only";
import { getIsAdmin, getSessionUser, type SessionUser } from "@/lib/session";

/** The signed-in person if they are an admin, otherwise null. Pages answer "not found" and routes 404 for everyone else. */
export async function getNewsletterAdmin(): Promise<SessionUser | null> {
  const user = await getSessionUser();
  return user && (await getIsAdmin()) ? user : null;
}
