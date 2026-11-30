"use client";

import { useState } from "react";
import Link from "next/link";
import { getBrowserClient } from "@/lib/supabase/client";

/**
 * For a writer who is on a plan: opens the billing portal (their card, their
 * invoices, cancelling), and brings them back to the plans page afterwards.
 * The plans page shows this on their own plan's card in place of "Choose",
 * which for them would start a second subscription.
 */
export function ManagePlanButton({ label, className }: { label: string; className?: string }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function open() {
    setBusy(true);
    setFailed(false);
    let url: string | null = null;
    try {
      const { data, error } = await getBrowserClient().functions.invoke("create-portal-session", {
        body: { return_url: `${window.location.origin}/pricing` },
      });
      if (!error && !data?.error && typeof data?.url === "string") url = data.url;
    } catch {
      url = null;
    }
    if (!url) {
      setFailed(true);
      setBusy(false);
      return;
    }
    window.location.href = url;
  }

  return (
    <div>
      <button onClick={open} disabled={busy} className={className}>
        {busy ? "Opening…" : label}
      </button>
      {failed && (
        <p className="mt-2 text-sm text-brick">
          That didn&rsquo;t open.{" "}
          <Link href="/settings/billing" className="underline">
            Go to billing
          </Link>{" "}
          instead.
        </p>
      )}
    </div>
  );
}
