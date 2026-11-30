import Stripe from "https://esm.sh/stripe@16.12.0?target=deno";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendCapiEvent } from "../_shared/metaCapi.ts";
import {
  UNLOCK_MIN_CREDITS,
  unlockCreditsForScenes,
  unlockCreditsFromMetadata,
} from "../_shared/credits.ts";

// NOTE: deploy this function with JWT verification DISABLED — Stripe calls it
// directly (no Supabase auth). e.g. `supabase functions deploy stripe-webhook
// --no-verify-jwt`, or set verify_jwt = false for it in config.toml.

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY") ?? "", {
  httpClient: Stripe.createFetchHttpClient(),
  apiVersion: "2024-06-20",
});
const cryptoProvider = Stripe.createSubtleCryptoProvider();

const admin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

// Subscription tiers. KEEP IN SYNC with apps/web/lib/shared/plans.ts.
const PLANS: Record<string, { price_cents: number; credits: number }> = {
  growth: { price_cents: 1900, credits: 150 },
  pro: { price_cents: 3900, credits: 225 },
  studio: { price_cents: 5900, credits: 375 },
};
const TOPUPS: Record<string, number> = { small: 100, medium: 250, large: 600 };

/** Grant credits (service role → the SECURITY DEFINER helper). */
async function grantCredits(
  userId: string,
  credits: number,
  reason: string,
  ref: string | null,
  topUpTo = false
) {
  if (!userId || credits <= 0) return;
  await admin.rpc("grant_credits", {
    p_user: userId,
    p_credits: credits,
    p_reason: reason,
    p_ref: ref,
    p_set_to_at_least: topUpTo,
  });
}

/** Mark a script's full read as unlocked (idempotent). */
async function unlockScript(scriptId: string) {
  if (!scriptId) return;
  await admin
    .from("scripts")
    .update({ full_read_unlocked: true, unlocked_at: new Date().toISOString() })
    .eq("id", scriptId);
}

/**
 * Credits a one-time unlock includes: the figure the buyer was shown at
 * checkout (create-checkout-session carries it in the session), or, for a
 * session that has none, the same rule worked out from the script. If neither
 * can be had, the least an unlock ever includes — the buyer is never left with
 * fewer than the flat grant this replaced.
 */
async function unlockCreditsFor(scriptId: string, fromSession: unknown): Promise<number> {
  const shown = unlockCreditsFromMetadata(fromSession);
  if (shown !== null) return shown;
  try {
    const { data } = await admin
      .from("scripts")
      .select("scenes:parsed_json->scenes")
      .eq("id", scriptId)
      .maybeSingle();
    return data ? unlockCreditsForScenes(data.scenes) : UNLOCK_MIN_CREDITS;
  } catch (_) {
    return UNLOCK_MIN_CREDITS;
  }
}

/**
 * Grant an unlock's credits once per script, however often Stripe delivers the
 * event. A script is unlocked once, so a grant already in the ledger for it
 * means this one has been made (a redelivery, or an earlier try whose answer
 * was lost). A grant that cannot be made after three tries is thrown: the
 * handler then answers 500 and Stripe sends the event again, instead of a buyer
 * being left with an unlocked script and no credits to voice it.
 */
async function grantUnlockCredits(userId: string, scriptId: string, credits: number) {
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 400 * attempt));
    const { data: prior, error: lookupError } = await admin
      .from("credit_ledger")
      .select("id")
      .eq("user_id", userId)
      .eq("reason", "unlock_grant")
      .eq("ref", scriptId)
      .limit(1);
    if (lookupError) {
      lastError = `ledger lookup: ${lookupError.message}`;
      continue;
    }
    if (prior && prior.length > 0) return;
    const { error } = await admin.rpc("grant_credits", {
      p_user: userId,
      p_credits: credits,
      p_reason: "unlock_grant",
      p_ref: scriptId,
      p_set_to_at_least: false,
    });
    if (!error) return;
    lastError = error.message;
  }
  throw new Error(`unlock grant failed: ${lastError}`);
}

/** Resolve our user id from a subscription/invoice: prefer stashed metadata,
 *  fall back to the Stripe customer id we saved on the user row. */
async function findUserId(
  metaUserId: string | undefined | null,
  customer: string | Stripe.Customer | Stripe.DeletedCustomer | null
): Promise<string | null> {
  if (metaUserId) return metaUserId;
  const custId = typeof customer === "string" ? customer : customer?.id;
  if (!custId) return null;
  const { data } = await admin
    .from("users")
    .select("id")
    .eq("stripe_customer_id", custId)
    .single();
  return data?.id ?? null;
}

/** Which tier is this subscription — from metadata, else matched by price. */
function planFromSub(sub: Stripe.Subscription): string | null {
  const m = sub.metadata?.plan;
  if (m && PLANS[m]) return m;
  const amt = sub.items?.data?.[0]?.price?.unit_amount ?? null;
  const hit = Object.entries(PLANS).find(([, p]) => p.price_cents === amt);
  return hit ? hit[0] : null;
}

// ---- Subscriptions ---------------------------------------------------------
//
// Stripe tells us about one checkout in a burst: the subscription created, its
// first invoice paid, the subscription updated, all inside a second, delivered
// side by side and in no promised order. Each notice carries the subscription
// as it stood when the notice was made, laid out the way the endpoint's API
// version lays it out (newer versions keep the end of the paid period on the
// subscription's items, not on the subscription).
//
// Taking those copies at their word meant the last notice to be handled won.
// A subscriber's renewal date was wiped by a copy that had none (Nov 2026: the
// billing page said "225 refill on —"), and a copy from before the payment
// went through could have left a paid plan marked unpaid, with nothing to
// correct it until the next month's invoice.
//
// So a notice is only ever a reason to look. The subscription is fetched from
// Stripe as it stands now, and that is what goes on the user's row: however
// many notices arrive, in whatever order, they all write the same thing.

/** When the paid period ends (seconds), wherever this API version keeps it. */
function periodEnd(sub: Stripe.Subscription): number | null {
  // deno-lint-ignore no-explicit-any
  const s = sub as any;
  if (typeof s.current_period_end === "number" && s.current_period_end > 0) return s.current_period_end;
  const onItem = s.items?.data?.[0]?.current_period_end;
  return typeof onItem === "number" && onItem > 0 ? onItem : null;
}

/** The subscriber has paid for the period: the month's credits are theirs. */
const PAID_UP = new Set(["active", "trialing"]);
/** The subscription is over. */
const OVER = new Set(["canceled", "incomplete_expired"]);

/**
 * The plan's credits for a new period: the balance is brought up TO the
 * allowance (not stacked, so idle months don't pile up a liability). Safe to
 * repeat, so a grant that fails is thrown: the handler answers 500 and Stripe
 * sends the notice again, instead of a subscriber being left without credits.
 */
async function grantPlanCredits(userId: string, credits: number, subId: string) {
  const { error } = await admin.rpc("grant_credits", {
    p_user: userId,
    p_credits: credits,
    p_reason: "plan_grant",
    p_ref: subId,
    p_set_to_at_least: true,
  });
  if (error) throw new Error(`plan grant failed: ${error.message}`);
}

/**
 * Take the plan off a user's row because this subscription has ended. Only if
 * it is the subscription on the row: a late notice about an old subscription
 * must not end the one that replaced it.
 */
async function endPlan(userId: string, subId: string) {
  const { data, error } = await admin
    .from("users")
    .select("stripe_subscription_id")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw new Error(`plan lookup failed: ${error.message}`);
  const onRow = (data?.stripe_subscription_id as string | null | undefined) ?? null;
  if (onRow && onRow !== subId) return;
  const { error: updateError } = await admin
    .from("users")
    .update({ plan: "free", plan_status: "canceled", stripe_subscription_id: null })
    .eq("id", userId);
  if (updateError) throw new Error(`plan update failed: ${updateError.message}`);
}

/**
 * Put a subscription on its user's row as Stripe has it NOW (see above).
 * newPeriod: a period has just started (the subscription was created, or an
 * invoice was paid), so the monthly page budget starts clean and, once the
 * subscription is paid up, the balance is brought up to the plan's allowance.
 *
 * Anything that goes wrong is thrown, so the notice is sent again; the one
 * exception is a subscription Stripe has no record of, which nothing can be
 * done about and no retry would change.
 */
async function applySubscription(
  subId: string,
  newPeriod: boolean
): Promise<{ sub: Stripe.Subscription; userId: string; planId: string | null } | null> {
  let sub: Stripe.Subscription;
  try {
    sub = await stripe.subscriptions.retrieve(subId);
  } catch (err) {
    // deno-lint-ignore no-explicit-any
    const e = err as any;
    if (e?.code === "resource_missing" || e?.statusCode === 404) {
      console.error("stripe-webhook: a notice about a subscription Stripe does not have", subId);
      return null;
    }
    throw err;
  }
  const userId = await findUserId(sub.metadata?.user_id, sub.customer);
  if (!userId) return null;
  const planId = planFromSub(sub);

  if (OVER.has(sub.status)) {
    await endPlan(userId, sub.id);
    return { sub, userId, planId };
  }

  const patch: Record<string, unknown> = {
    plan: planId ?? "free",
    plan_status: sub.status,
    stripe_subscription_id: sub.id,
  };
  // A date is only ever replaced by a date: one that can't be read leaves the
  // one on the row alone.
  const end = periodEnd(sub);
  if (end) patch.plan_renews_at = new Date(end * 1000).toISOString();
  if (newPeriod) patch.plan_pages_used = 0;
  const { error } = await admin.from("users").update(patch).eq("id", userId);
  if (error) throw new Error(`plan update failed: ${error.message}`);

  if (newPeriod && planId && PLANS[planId] && PAID_UP.has(sub.status)) {
    await grantPlanCredits(userId, PLANS[planId].credits, sub.id);
  }
  return { sub, userId, planId };
}

Deno.serve(async (req) => {
  const sig = req.headers.get("stripe-signature");
  const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  if (!sig || !secret) return new Response("Missing signature/secret", { status: 400 });

  const body = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig, secret, undefined, cryptoProvider);
  } catch (err: any) {
    return new Response(`Webhook signature error: ${String(err?.message ?? err)}`, { status: 400 });
  }

  try {
    switch (event.type) {
      // One-time per-script unlock. Subscription checkouts also fire this event
      // but carry no script_id, so they're ignored here (handled below).
      case "checkout.session.completed": {
        const s = event.data.object as Stripe.Checkout.Session;
        if (s.mode === "subscription") break;
        const paid = s.payment_status === "paid" || s.payment_status === "no_payment_required";
        if (!paid) break;

        // Paid amount in whole currency units. 100%-off coupons complete with
        // amount 0 — those must NOT reach Meta as Purchases, or delivery would
        // optimize toward people who convert on freebies.
        const paidValue = (s.amount_total ?? 0) / 100;
        const buyerEmail = s.customer_details?.email ?? null;

        // Credit top-up pack.
        const topup = s.metadata?.topup as string | undefined;
        if (topup && TOPUPS[topup]) {
          const uid = await findUserId(s.metadata?.user_id, s.customer);
          if (uid) await grantCredits(uid, TOPUPS[topup], "topup", s.id);
          if (paidValue > 0) {
            await sendCapiEvent({
              eventName: "Purchase",
              eventId: s.id, // stable across Stripe retries → Meta dedups
              email: buyerEmail,
              userId: uid,
              value: paidValue,
              currency: s.currency ?? "USD",
              contentName: "credit_topup",
            });
          }
          break;
        }

        // One-time per-script unlock: unlocks the script AND grants the credits
        // needed to actually voice it (otherwise they'd have paid for access
        // with no way to generate).
        const scriptId = s.metadata?.script_id as string | undefined;
        if (scriptId) {
          await unlockScript(scriptId);
          const uid = await findUserId(s.metadata?.user_id, s.customer);
          if (uid) {
            const credits = await unlockCreditsFor(scriptId, s.metadata?.unlock_credits);
            await grantUnlockCredits(uid, scriptId, credits);
          } else {
            // Paid and unlocked, but we could not tell whose balance to credit.
            console.error("stripe-webhook: unlock paid with no user to credit", s.id);
          }
          if (paidValue > 0) {
            await sendCapiEvent({
              eventName: "Purchase",
              eventId: s.id,
              email: buyerEmail,
              userId: uid,
              value: paidValue,
              currency: s.currency ?? "USD",
              contentName: "script_unlock",
            });
          }
        }
        break;
      }
      // Belt-and-suspenders for async one-time payment methods.
      case "payment_intent.succeeded": {
        const pi = event.data.object as Stripe.PaymentIntent;
        const scriptId = pi.metadata?.script_id as string | undefined;
        if (scriptId) await unlockScript(scriptId);
        break;
      }

      // Subscription lifecycle → users.plan / plan_status / budget.
      case "customer.subscription.created": {
        const noticed = event.data.object as Stripe.Subscription;
        const applied = await applySubscription(noticed.id, true);
        // Once per subscription (sub.id dedups retries). Value = tier price.
        const sub = applied?.sub ?? noticed;
        const planId = planFromSub(sub);
        if (planId && PLANS[planId]) {
          const uid = applied?.userId ?? (await findUserId(sub.metadata?.user_id, sub.customer));
          let email: string | null = null;
          if (uid) {
            const { data: au } = await admin.auth.admin.getUserById(uid);
            email = au?.user?.email ?? null;
          }
          await sendCapiEvent({
            eventName: "Subscribe",
            eventId: sub.id,
            email,
            userId: uid,
            value: PLANS[planId].price_cents / 100,
            currency: "USD",
            contentName: planId,
          });
        }
        break;
      }
      case "customer.subscription.updated":
        // Status / tier / renewal-date change; don't wipe mid-cycle usage.
        await applySubscription((event.data.object as Stripe.Subscription).id, false);
        break;
      case "customer.subscription.deleted": {
        // Stripe still has an ended subscription on record, marked canceled, and
        // that is what takes the plan off the row. If it truly has none, the
        // notice itself is all there is to go on.
        const noticed = event.data.object as Stripe.Subscription;
        const applied = await applySubscription(noticed.id, false);
        if (!applied) {
          const userId = await findUserId(noticed.metadata?.user_id, noticed.customer);
          if (userId) await endPlan(userId, noticed.id);
        }
        break;
      }
      // Renewal (and first) payment → reset the monthly page budget.
      case "invoice.paid": {
        const inv = event.data.object as Stripe.Invoice;
        // `invoice.subscription` on API 2024-06-20; newer versions nest it under
        // `parent.subscription_details.subscription`. Handle both.
        const rawSub =
          (inv as any).subscription ??
          (inv as any).parent?.subscription_details?.subscription ??
          null;
        const subId = typeof rawSub === "string" ? rawSub : rawSub?.id;
        if (subId) await applySubscription(subId, true);
        break;
      }
      case "invoice.payment_failed": {
        const inv = event.data.object as Stripe.Invoice;
        const userId = await findUserId(undefined, inv.customer);
        if (userId) await admin.from("users").update({ plan_status: "past_due" }).eq("id", userId);
        break;
      }
      default:
        break;
    }
    return new Response(JSON.stringify({ received: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  } catch (err: any) {
    console.error("stripe-webhook handler error:", err);
    return new Response("handler error", { status: 500 });
  }
});
