import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { authRequestFetch, serverWorkFetch } from "./auth-fetch.mjs";
import { authCookieOptions } from "./cookies";
import { SUPABASE_SCHEMA } from "./schema.mjs";

/**
 * Supabase for server code that acts as the signed-in visitor (public key + their login cookie).
 * Sign-in checks give up after 3 seconds. Pass `{ slow: true }` for a call that makes an account, sends an email or
 * changes a password: those take longer, and giving up early would report a failure for something that went through.
 */
export async function createSupabaseServer({ slow = false }: { slow?: boolean } = {}) {
  const cookieStore = await cookies();
  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookieOptions: authCookieOptions,
      db: { schema: SUPABASE_SCHEMA },
      global: { fetch: slow ? serverWorkFetch() : authRequestFetch() },
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
          } catch {
            // Pages cannot write cookies; proxy.ts refreshes the session before they render.
          }
        },
      },
    }
  );
}
