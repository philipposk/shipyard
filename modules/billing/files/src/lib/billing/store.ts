import "server-only";
import { createSupabaseAdmin } from "@/lib/admin";
import { rowIsForMode } from "./account.mjs";
import { isLiveMode } from "./stripe";

// The only file that writes billing data. It uses the secret server key because the tables accept no writes from
// signed-in people (see the billing migration): only Stripe's messages, checked by the webhook, may change them.

export interface SubscriptionRow {
  userId: string;
  customerId: string | null;
  subscriptionId: string;
  planId: string;
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  startedAt: string | null;
  eventAt: string;
}

const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";

/** The webhook's view of the database. Rows made in Stripe's other mode (test or live) are treated as not there. */
export function supabaseBillingStore() {
  const db = createSupabaseAdmin();
  const live = isLiveMode();

  return {
    async isHandled(id: string): Promise<boolean> {
      const { data, error } = await db.from("stripe_events").select("id").eq("id", id).maybeSingle();
      if (error) throw new Error(error.message);
      return Boolean(data);
    },

    async markHandled(id: string, type: string): Promise<void> {
      const { error } = await db.from("stripe_events").upsert({ id, type }, { onConflict: "id", ignoreDuplicates: true });
      if (error) throw new Error(error.message);
    },

    async userIdForCustomer(customerId: string): Promise<string | null> {
      const { data, error } = await db.from("billing_customers").select("user_id").eq("stripe_customer_id", customerId).maybeSingle();
      if (error) throw new Error(error.message);
      return data?.user_id ?? null;
    },

    /** The stored link whatever its mode: account deletion must know about a real customer even with a test key. */
    async customerRow(userId: string) {
      const { data, error } = await db.from("billing_customers").select("stripe_customer_id, livemode").eq("user_id", userId).maybeSingle();
      if (error) throw new Error(error.message);
      return data as { stripe_customer_id: string; livemode: boolean | null } | null;
    },

    async customerIdForUser(userId: string): Promise<string | null> {
      const data = await this.customerRow(userId);
      return data && rowIsForMode(data, live) ? data.stripe_customer_id : null;
    },

    async getSubscription(userId: string) {
      const { data, error } = await db
        .from("subscriptions")
        .select("stripe_subscription_id, status, updated_from_event_at, livemode")
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data && rowIsForMode(data, live) ? data : null;
    },

    /** Remembers which Stripe customer is this person. Never replaces a link that exists, except one that
     *  is no use any more: `gone` (Stripe does not know it), or a test customer once the app is live. */
    async linkCustomer(userId: string, customerId: string, gone: string | null = null): Promise<void> {
      const replace = { stripe_customer_id: customerId, livemode: live };
      if (gone) {
        // With a test key "not found" can also mean "a real customer": only a row marked as test may be replaced then.
        const update = db.from("billing_customers").update(replace).eq("user_id", userId).eq("stripe_customer_id", gone);
        const { error } = await (live ? update : update.eq("livemode", false));
        if (error && error.code !== UNIQUE_VIOLATION) throw new Error(error.message);
      }
      if (live) {
        const { error } = await db.from("billing_customers").update(replace).eq("user_id", userId).eq("livemode", false);
        if (error && error.code !== UNIQUE_VIOLATION) throw new Error(error.message);
      }
      const { error } = await db
        .from("billing_customers")
        .upsert({ user_id: userId, stripe_customer_id: customerId, livemode: live }, { onConflict: "user_id", ignoreDuplicates: true });
      // A customer id that already belongs to someone else is left alone.
      if (error && error.code !== UNIQUE_VIOLATION) throw new Error(error.message);
    },

    /** "ok", "stale" (the stored data is newer) or "no_user" (no such account here). */
    async upsertSubscription(row: SubscriptionRow): Promise<string> {
      const record = {
        plan_id: row.planId,
        status: row.status,
        current_period_end: row.currentPeriodEnd,
        cancel_at_period_end: row.cancelAtPeriodEnd,
        started_at: row.startedAt,
        livemode: live,
        stripe_subscription_id: row.subscriptionId,
        updated_from_event_at: row.eventAt,
        updated_at: new Date().toISOString(),
      };
      const { data: existing, error: readError } = await db.from("subscriptions").select("user_id, livemode").eq("user_id", row.userId).maybeSingle();
      if (readError) throw new Error(readError.message);
      if (!existing) {
        const { error } = await db.from("subscriptions").insert({ user_id: row.userId, ...record });
        if (!error) return "ok";
        if (error.code === FOREIGN_KEY_VIOLATION) return "no_user";
        if (error.code !== UNIQUE_VIOLATION) throw new Error(error.message);
        // Two messages for the same person arrived together: fall through and update.
      }
      // A test payment never touches a real plan. The first real one takes the place of a test one, whatever its date.
      if (!live && existing?.livemode === true) return "stale";
      if (live && existing?.livemode === false) {
        const { error } = await db.from("subscriptions").update(record).eq("user_id", row.userId).eq("livemode", false);
        if (error) throw new Error(error.message);
        return "ok";
      }
      // Only overwrite data that is not newer than this event.
      const { data, error } = await db
        .from("subscriptions")
        .update(record)
        .eq("user_id", row.userId)
        .or(`updated_from_event_at.is.null,updated_from_event_at.lte.${row.eventAt}`)
        .select("user_id");
      if (error) throw new Error(error.message);
      return data && data.length > 0 ? "ok" : "stale";
    },
  };
}

export type BillingStore = ReturnType<typeof supabaseBillingStore>;
