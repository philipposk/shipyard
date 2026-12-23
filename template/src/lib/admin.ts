import "server-only";
import { createClient } from "@supabase/supabase-js";
import { serverWorkFetch } from "@/lib/supabase/auth-fetch.mjs";
import { SUPABASE_SCHEMA } from "@/lib/supabase/schema.mjs";

/**
 * Supabase with the secret server key. It skips every privacy rule (RLS), so use it only in
 * server code (routes, server actions) and always check who is asking first. Never import this file
 * from a "use client" component: `server-only` makes the build fail if you do.
 */
export function createSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing Supabase admin credentials");

  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
    db: { schema: SUPABASE_SCHEMA },
    global: { fetch: serverWorkFetch() },
  });
}
