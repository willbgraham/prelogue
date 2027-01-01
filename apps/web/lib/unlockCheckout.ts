// The one-time unlock's checkout, as a script's unlock card starts it.
//
// A subscriber's plan already includes unlocking, so the card gives them "Unlock
// with your plan" and no payment. One subscriber paid the one-time price on top
// of their plan all the same: beside the plan's button the card had a small
// "or pay … once" link, and they took it. That link is gone
// (components/OwnerUnlock.tsx). What is here closes the other way to the same
// payment. The card draws the one-time button whenever it does not KNOW of a
// plan, and that includes the moment before the account has been read and any
// page view in which that read failed. So the account is read again on the
// press, and a plan that unlocks starts no payment.
import type { SupabaseClient } from "@supabase/supabase-js";
import { isActiveStatus, isPlanId, type PlanId } from "./shared/plans";
import { myAccount } from "./account";

/**
 * Does this plan unlock a script today? The test the server applies when the
 * plan's button is pressed (supabase/functions/subscription-unlock: a plan we
 * sell, active or in its trial). Narrower than hasLivePlan, and meant to be: a
 * subscription whose payment is late, or which is paused, is refused there, so
 * its holder must still be able to pay once.
 */
export const planUnlocks = (
  plan: string | null | undefined,
  status: string | null | undefined
): boolean => isPlanId(plan) && isActiveStatus(status);

/** How long a press waits for the account before it goes on without the answer. */
export const ACCOUNT_WAIT_MS = 4000;

export type ScriptUnlockStart =
  | { kind: "checkout"; href: string }
  /** Their plan includes unlocking: no payment is started. */
  | { kind: "has-plan"; plan: PlanId; status: string; credits: number }
  | { kind: "error"; message: string };

/**
 * Start the one-time unlock's checkout for a script, unless the writer's plan
 * unlocks it already.
 *
 * If the account cannot be read, or takes too long, the checkout starts as it
 * always has. That is the opposite of startPlanCheckout (lib/checkoutReturn.ts),
 * which starts nothing when it cannot check, and it is meant: there the button
 * is only ever offered to people with no plan and the harm is a second
 * subscription charged every month; here nearly everyone who presses has no
 * plan, the button is how they buy, and the harm is one payment that can be
 * given back. A check that cannot answer must not be what stops a sale.
 *
 * `planRefused`: the server has already refused this writer's plan in this page
 * view (its button answered "no active plan"). Its word stands over another
 * read of the account, so the check is skipped and they are never sent back to
 * a button that does not work.
 */
export async function startScriptUnlock(
  client: SupabaseClient,
  {
    scriptId,
    origin,
    planRefused = false,
    wait = ACCOUNT_WAIT_MS,
  }: { scriptId: string; origin: string; planRefused?: boolean; wait?: number }
): Promise<ScriptUnlockStart> {
  if (!planRefused) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const me = await Promise.race([
      myAccount(client),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), wait);
      }),
    ])
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    if (me && planUnlocks(me.plan, me.plan_status)) {
      return {
        kind: "has-plan",
        plan: me.plan as PlanId,
        status: me.plan_status as string,
        credits: me.credits_balance ?? 0,
      };
    }
  }
  const { data, error } = await client.functions.invoke("create-checkout-session", {
    body: {
      script_id: scriptId,
      success_url: `${origin}/script/${scriptId}?unlocked=1`,
      cancel_url: `${origin}/script/${scriptId}`,
    },
  });
  if (error || data?.error || !data?.url) {
    return { kind: "error", message: data?.error ?? error?.message ?? "Couldn't start checkout." };
  }
  return { kind: "checkout", href: data.url as string };
}
