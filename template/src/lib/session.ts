import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { AUTH_DEADLINE_MS, SIGN_IN_UNAVAILABLE_HEADER, withDeadline } from "@/lib/supabase/auth-fetch.mjs";
import { createSupabaseServer } from "@/lib/supabase/server";
import { hasAuthCookie } from "@/lib/supabase/cookies";

export interface SessionUser {
  id: string;
  email: string | null;
}

/**
 * The signed-in user, or null. Cached for one request. The login's signature is checked here, without a call to Supabase
 * when the project uses the new signing keys (it asks Supabase otherwise). src/proxy.ts has already asked Supabase
 * whether the session still exists. Before something that cannot be undone, ask again with `supabase.auth.getUser()`.
 * No login cookie means we do not call Supabase at all. A call that does not answer in time
 * is treated as signed out for this request, so a stalled database cannot hold the page open.
 */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => (await readSession()).user);

/**
 * True when there is a login cookie but nobody could check it in time. A public page then says "try again in a moment"
 * instead of showing a member the page for visitors.
 */
export const sessionUnavailable = cache(async (): Promise<boolean> => (await readSession()).unavailable);

const SIGNED_OUT = { user: null, unavailable: false };
const NO_ANSWER = { user: null, unavailable: true };

const readSession = cache(async (): Promise<{ user: SessionUser | null; unavailable: boolean }> => {
  if (!(await hasSessionCookie())) return SIGNED_OUT;
  // src/proxy.ts has just waited for the same answer and did not get one: do not wait again.
  if ((await headers()).has(SIGN_IN_UNAVAILABLE_HEADER)) return NO_ANSWER;
  try {
    const supabase = await createSupabaseServer();
    const raced = await withDeadline(supabase.auth.getClaims(), AUTH_DEADLINE_MS);
    if (raced.timedOut || raced.value.error?.name === "AuthRetryableFetchError") return NO_ANSWER;
    const claims = raced.value.data?.claims;
    return claims?.sub ? { user: { id: claims.sub, email: claims.email ?? null }, unavailable: false } : SIGNED_OUT;
  } catch {
    return NO_ANSWER;
  }
});

/**
 * For a private page: the signed-in user, or a trip to the sign-in page and back. src/proxy.ts does this too, but a page
 * must not depend on it alone (an address it skips, a change to its list). `path` is the page's own address.
 */
export async function requireUser(path: string): Promise<SessionUser> {
  const user = await getSessionUser();
  if (user) return user;
  const query = new URLSearchParams({ next: path });
  // A login cookie that could not be checked: say that sign-in is not answering.
  if (await hasSessionCookie()) query.set("error", "unavailable");
  redirect(`/sign-in?${query}`);
}

/** For a route under /api: `const user = await apiUser(); if (!user) return signedOut();` */
export const apiUser = getSessionUser;
export function signedOut(): Response {
  return Response.json({ error: "Unauthorized" }, { status: 401 });
}

/** Cheap check for public pages that only need to pick a header: is there a login cookie? Does not call Supabase. */
export async function hasSessionCookie(): Promise<boolean> {
  return hasAuthCookie((await cookies()).getAll());
}

/**
 * Is the signed-in person an admin? Reads their own profile row with their own login (no server key).
 * Only used to decide whether to show an admin link; the admin pages check again themselves.
 */
export const getIsAdmin = cache(async (): Promise<boolean> => {
  try {
    const user = await getSessionUser();
    if (!user) return false;
    const supabase = await createSupabaseServer();
    const { data } = await supabase.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
    return data?.is_admin === true;
  } catch {
    return false;
  }
});
