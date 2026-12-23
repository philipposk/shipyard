import Link from "next/link";
import { getSessionUser } from "@/lib/session";
import { inPhoneApp } from "@/lib/billing/phone-app";
import { getPlan, isPaidPlan } from "@/lib/billing/entitlement";

/**
 * Wrap a part of a page that needs a paid plan:
 *   <UpgradeGate title="Export to PDF">...the paid feature...</UpgradeGate>
 * People on the free plan see a short note and a link to the pricing page instead of the content.
 */
export async function UpgradeGate({ title, children }: { title: string; children: React.ReactNode }) {
  const user = await getSessionUser();
  let plan = null;
  try {
    plan = user ? await getPlan(user.id) : null;
  } catch {
    return (
      <div className="card card-pad">
        <p role="alert">We could not check your plan. Reload the page in a minute.</p>
      </div>
    );
  }
  if (plan && isPaidPlan(plan)) return <>{children}</>;
  const phoneApp = await inPhoneApp();
  return (
    <div className="card card-pad space-y-3">
      <h2>{title}</h2>
      <p className="muted">This is part of the paid plan.</p>
      {!phoneApp && (
        <Link href={user ? "/pricing" : "/sign-in?next=/pricing"} className="btn btn-primary">
          {user ? "See plans" : "Sign in to see plans"}
        </Link>
      )}
    </div>
  );
}
