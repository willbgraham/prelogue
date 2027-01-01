"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getBrowserClient } from "@/lib/supabase/client";
import { myAccount } from "@/lib/account";
import { pricingHref } from "@/lib/checkoutReturn";
import { refusalBody } from "@/lib/shared/voiceCues";
import { planUnlocks, startScriptUnlock } from "@/lib/unlockCheckout";
import { useReadAccepted } from "@/lib/readAccepted";
import type { ReadCheck } from "@/lib/shared/readCheck";
import {
  PLANS_FROM,
  UNLOCK_MIN_CREDITS,
  UNLOCK_PRICE,
  creditsForPages,
  planLabel,
  readCreditsEstimate,
  unlockCreditsForChars,
} from "@/lib/shared/plans";

type PlanState = {
  plan: string | null;
  status: string | null;
  credits: number;
} | null;

/**
 * Owner-only unlock of a script's full read. Two ways in:
 *   • an active plan — unlocking costs nothing, voicing spends credits, or
 *   • a one-time purchase, which unlocks the script and grants the credits
 *     to voice it (sized to the script; see lib/shared/plans.ts).
 * Unlocking is only access; credits are what meter the actual generation.
 *
 * A writer is offered one of the two, never both. With a plan that unlocks, the
 * one-time purchase is not on the card: a subscriber who saw both paid the
 * one-time price on top of their plan (lib/unlockCheckout.ts).
 */
export function OwnerUnlock({
  scriptId,
  unlocked: initialUnlocked,
  pageCount,
  spokenChars,
  readCheck,
}: {
  scriptId: string;
  unlocked: boolean;
  pageCount?: number | null;
  /** Characters read aloud in this script, when the page has counted them. */
  spokenChars?: number;
  /** What the page made of the read (lib/shared/readCheck.ts), when it has looked. */
  readCheck?: ReadCheck | null;
}) {
  const router = useRouter();
  // A read the check doubts, and the writer has not said is right: said here
  // too, where the money is spent. (One writer unlocked a misread script twice.)
  const [readAccepted] = useReadAccepted(scriptId, readCheck);
  const readDoubted = !!readCheck && readCheck.level !== "ok" && !readAccepted;
  // Unlocked when the page says so, or when this panel has just done it. The
  // page's word counts whenever it changes: a writer back from subscribing has
  // the script unlocked for them further up the page (CheckoutReturn), and this
  // panel must not go on offering to.
  const [unlockedHere, setUnlockedHere] = useState(false);
  const unlocked = initialUnlocked || unlockedHere;
  const [busy, setBusy] = useState<null | "plan" | "once">(null);
  const [error, setError] = useState<string | null>(null);
  const [plan, setPlan] = useState<PlanState>(null);
  // The one-time button was pressed and a plan turned up: say that nothing was charged.
  const [planFound, setPlanFound] = useState(false);
  // The plan's button was pressed and the server found no plan that unlocks.
  const [planRefused, setPlanRefused] = useState(false);

  // Purchase is reported server-side now (stripe-webhook → Conversions API):
  // the browser fire only worked if the buyer landed back here with
  // ?unlocked=1 and no ad-blocker — a real sale went unreported that way.
  // Firing here too would double-count, so the client stays quiet.

  useEffect(() => {
    if (initialUnlocked) return;
    (async () => {
      const supabase = getBrowserClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;
      // Their own plan and balance: lib/account.ts (the table no longer hands these out).
      const data = await myAccount(supabase).catch(() => null);
      if (data) {
        setPlan({
          plan: data.plan ?? null,
          status: data.plan_status ?? null,
          credits: data.credits_balance ?? 0,
        });
      }
    })();
  }, [initialUnlocked]);

  if (unlocked) {
    return (
      <div className="mt-8 inline-flex items-center gap-2 rounded-lg bg-forest/10 px-4 py-2 text-sm font-medium text-forest">
        ✓ Full read unlocked
      </div>
    );
  }

  // On a plan that unlocks (the server's own test), unless the server has just said otherwise.
  const active = !!plan && planUnlocks(plan.plan, plan.status) && !planRefused;
  // What this script takes to voice, and what the one-time unlock includes for
  // it. From the script itself when we have it; pages are a poor guide (a
  // script that is mostly description needs twice what its page count says).
  const counted = typeof spokenChars === "number" && spokenChars > 0;
  const estCredits = counted
    ? readCreditsEstimate(spokenChars)
    : creditsForPages(Math.max(1, pageCount ?? 30));
  const unlockCredits = counted ? unlockCreditsForChars(spokenChars) : UNLOCK_MIN_CREDITS;
  // Said plainly either way: what is left over after a full read, or that the
  // included credits stop short (only a script past the ceiling).
  const spare = unlockCredits - estCredits;
  const roomToRecast = spare >= Math.max(10, Math.round(estCredits * 0.1));

  async function unlockWithPlan() {
    setBusy("plan");
    setError(null);
    const { data, error } = await getBrowserClient().functions.invoke("subscription-unlock", {
      body: { script_id: scriptId },
    });
    // A refusal (no active plan is HTTP 402) arrives as a bare "non-2xx" error
    // with the answer inside it.
    const said = (data as Record<string, unknown> | null) ?? (error ? await refusalBody(error) : null);
    if (error || said?.error) {
      // No plan that unlocks, says the server (it has ended, or its payment is late). Stop
      // offering the plan's button, so the one-time unlock the message names is there to press.
      if (said?.error === "no_active_plan") setPlanRefused(true);
      setError(
        said?.error === "no_active_plan"
          ? "No active plan — subscribe or use a one-time unlock."
          : said?.error === "unreadable_script"
            ? (typeof said?.message === "string"
                ? said.message
                : "We couldn't read any lines from this script yet, so there is nothing to unlock.")
            : typeof said?.error === "string"
              ? said.error
              : (error?.message ?? "Couldn't unlock.")
      );
      setBusy(null);
      return;
    }
    setUnlockedHere(true);
    setBusy(null);
    router.refresh();
  }

  async function unlockOnce() {
    setBusy("once");
    setError(null);
    // The account is read again here, on the press: this button is also what the card shows
    // before it has heard about a plan, and when it could not ask (lib/unlockCheckout.ts).
    const started = await startScriptUnlock(getBrowserClient(), {
      scriptId,
      origin: window.location.origin,
      planRefused,
    });
    if (started.kind === "has-plan") {
      // Their plan includes this. No payment was started: the card becomes the plan's.
      setPlan({ plan: started.plan, status: started.status, credits: started.credits });
      setPlanFound(true);
      setBusy(null);
      return;
    }
    if (started.kind === "error") {
      setError(started.message);
      setBusy(null);
      return;
    }
    window.location.href = started.href;
  }

  // The one-time purchase: only on the card of a writer with no plan that unlocks.
  const onceButton = (
    <button
      data-unlock-once
      onClick={unlockOnce}
      disabled={!!busy}
      className="rounded-lg bg-brick px-5 py-2.5 font-medium text-white disabled:opacity-60"
    >
      {busy === "once" ? "Starting checkout…" : `Unlock full read · ${UNLOCK_PRICE}`}
    </button>
  );

  return (
    <div id="owner-unlock" className="mt-8 rounded-xl border border-tan bg-ivory p-5">
      <div className="font-slab text-lg">Unlock the full read</div>
      {readDoubted && (
        <p className="mt-2 rounded-lg bg-brick/10 px-3 py-2 text-sm text-brick">
          Before you unlock: this read may be missing part of your script. See the note above the
          read, at the top of this page.
        </p>
      )}

      {active ? (
        <>
          {planFound && (
            <p data-plan-found className="mt-2 rounded-lg bg-forest/10 px-3 py-2 text-sm text-forest">
              No payment was started. Your plan already includes unlocking this script.
            </p>
          )}
          <p className="mt-1 text-sm text-taupe">
            Unlocking is included in your {planLabel(plan!.plan)} plan. Voicing this script costs
            about{" "}
            <span className="font-medium text-ink">
              {estCredits} {estCredits === 1 ? "credit" : "credits"}
            </span>{" "}
            — you have {plan!.credits}.
          </p>
          {error && <p className="mt-2 text-sm text-brick">{error}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-4">
            <button
              data-unlock-plan
              onClick={unlockWithPlan}
              disabled={!!busy}
              className="rounded-lg bg-brick px-5 py-2.5 font-medium text-white disabled:opacity-60"
            >
              {busy === "plan" ? "Unlocking…" : "Unlock with your plan"}
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="mt-1 text-sm text-taupe">
            The read is locked. Unlock to voice the entire script with full narration, plus MP4 and
            MP3 downloads. One-time — yours forever, and it includes{" "}
            <span className="font-medium text-ink">{unlockCredits} voice credits</span>
            {spare < 0
              ? `. This script is long enough to need about ${estCredits}, so voicing all of it would take a top-up as well.`
              : roomToRecast
                ? ` (this script needs about ${estCredits}, so there is room to re-cast a role).`
                : ` (this script needs about ${estCredits}).`}
          </p>
          {error && <p className="mt-2 text-sm text-brick">{error}</p>}
          <div className="mt-3">{onceButton}</div>
          <p className="mt-3 text-xs text-muted">
            Voicing more than one script?{" "}
            <Link href={pricingHref(scriptId)} className="text-brick hover:underline">
              {`Plans start at ${PLANS_FROM}/mo →`}
            </Link>
          </p>
        </>
      )}
    </div>
  );
}
