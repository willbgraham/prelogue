"use client";

import { useState } from "react";
import Link from "next/link";
import { getBrowserClient } from "@/lib/supabase/client";
import { startPlanCheckout } from "@/lib/checkoutReturn";
import { planLabel, type PlanId } from "@/lib/shared/plans";

/** Starts a monthly subscription checkout for one tier. Signed-out visitors are
 *  routed to sign-in first, then back to pricing. After paying, the writer is
 *  returned to their script (the one they came from, named in the address as
 *  `?script=`, else the one they uploaded last) with it unlocked: see
 *  lib/checkoutReturn.ts.
 *
 *  The plans page does not show this to a writer who is on a plan (it would
 *  start a second subscription). If one presses it all the same, on a page
 *  left open since before they subscribed, nothing is started and they are
 *  told why. */
export function SubscribeButton({
  plan,
  label,
  className,
}: {
  plan: PlanId;
  label: string;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [onPlan, setOnPlan] = useState<string | null>(null);

  async function subscribe() {
    setBusy(true);
    setError(null);
    setOnPlan(null);
    const started = await startPlanCheckout(getBrowserClient(), {
      plan,
      origin: window.location.origin,
      // Read on the press: the address the visitor is at now.
      search: window.location.search,
    });
    if (started.kind === "has-plan") {
      setOnPlan(planLabel(started.plan));
      setBusy(false);
      return;
    }
    if (started.kind === "error") {
      setError(started.message);
      setBusy(false);
      return;
    }
    window.location.href = started.href;
  }

  return (
    <div>
      <button onClick={subscribe} disabled={busy} className={className}>
        {busy ? "Starting checkout…" : label}
      </button>
      {error && <p className="mt-2 text-sm text-brick">{error}</p>}
      {onPlan && (
        <p role="status" className="mt-2 text-sm text-taupe">
          You&rsquo;re on the {onPlan} plan already, so nothing was started and nothing was charged.{" "}
          <Link href="/settings/billing" className="text-brick hover:underline">
            Open billing
          </Link>{" "}
          to manage it or add credits.
        </p>
      )}
    </div>
  );
}
