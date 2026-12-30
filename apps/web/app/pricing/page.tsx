import Link from "next/link";
import type { Metadata } from "next";
import { createClient } from "@/lib/supabase/server";
import { SiteHeader } from "@/components/SiteHeader";
import { SubscribeButton } from "@/components/SubscribeButton";
import { ManagePlanButton } from "@/components/ManagePlanButton";
import { scriptIdFrom } from "@/lib/checkoutReturn";
import { UNLOCK_THIS, balanceLine, fitLine, planFits, unlockLine, verdict } from "@/lib/planFit";
import { plansViewer, type PlansViewer } from "@/lib/planSizing";
import {
  CREDITS_IN_PAGES,
  PLANS,
  PLAN_ORDER,
  PLAN_FEATURES,
  PLANS_FROM,
  UNLOCK_PRICE,
  VOICE_COUNT,
  dollars,
} from "@/lib/shared/plans";

export const metadata: Metadata = {
  title: "Pricing - Prelogue Studio",
  description:
    `Plans from ${PLANS_FROM}/mo with monthly voice credits, or unlock a single script for ${UNLOCK_PRICE} one-time. Listening is always free.`,
};

const DEMO_SCRIPT_SLUG = "booth-nine";

const FREE = [
  "Browse and listen to public table reads",
  "Play the full demo scene and try voices, emotions, and casting",
  "Pick voices from the full library and preview them",
  "Record your own reads as an actor by webcam",
];

/**
 * The writer looking at the page, if someone is signed in: the plan they are
 * on, and the script the page sizes itself to (lib/planSizing.ts). A visitor,
 * or anything that can't be read, gets the page as it is for everyone.
 */
async function viewerOf(asked: { [key: string]: string | string[] | undefined }): Promise<PlansViewer | null> {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return null;
    return await plansViewer(supabase, user.id, scriptIdFrom(asked.script));
  } catch {
    return null;
  }
}

export default async function Pricing({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const viewer = await viewerOf(await searchParams);
  const script = viewer?.script ?? null;
  // The plan they are on. For them "Choose" would start a second subscription
  // beside the first, so their cards offer something else (see below).
  const onPlan = viewer?.plan ?? null;
  const fits = script ? planFits(script.read) : null;
  // The one-time unlock is for a script that is still locked, and for a writer
  // whose plan does not already include unlocking.
  const toUnlock = script && !script.unlocked && !onPlan ? script : null;

  return (
    <main className="mx-auto w-full max-w-6xl px-6 py-10">
      <SiteHeader />

      <section className="mt-12 max-w-2xl">
        <h1 className="font-slab text-4xl leading-tight sm:text-5xl">
          Pricing that scales with your writing
        </h1>
        <p className="mt-4 text-taupe">
          Listening is free. Pick a monthly plan and spend credits voicing whatever you like, or
          pay once for a single script. Every plan includes the whole studio: {VOICE_COUNT} voices, per-line
          emotion, scene music, and MP4 export.
        </p>
      </section>

      {/* What THIS writer's script takes, before they pay for anything. */}
      {script && (
        <section className="mt-8 rounded-2xl border border-tan bg-elevated p-6" data-sized-script>
          <div className="font-mono text-xs uppercase tracking-wider text-brick">Sized for your script</div>
          <p className="mt-2 break-words font-slab text-xl">
            {script.title ?? "Your script"}
            {script.pages ? (
              <span className="text-base font-normal text-muted">
                {` · ${script.pages} ${script.pages === 1 ? "page" : "pages"}`}
              </span>
            ) : null}
          </p>
          <p className="mt-2 text-taupe" data-sized-read={script.read}>
            One full read of it takes about{" "}
            <span className="font-medium text-ink">
              {script.read} {script.read === 1 ? "credit" : "credits"}
            </span>
            . {verdict(script.read)}
          </p>
          {onPlan ? (
            <p className="mt-2 text-sm text-taupe" data-sized-plan={onPlan}>
              You&rsquo;re on the {PLANS[onPlan].label} plan ({PLANS[onPlan].credits} credits a month).{" "}
              {script.unlocked ? (
                `You have ${viewer!.credits} credit${viewer!.credits === 1 ? "" : "s"} now.`
              ) : (
                <>
                  {balanceLine(viewer!.credits, script.read)}{" "}
                  {viewer!.credits < script.read && (
                    <>
                      <Link href="/settings/billing" className="text-brick hover:underline">
                        Add credits
                      </Link>
                      {" · "}
                    </>
                  )}
                  <Link href={`${script.path}#owner-unlock`} className="text-brick hover:underline">
                    Unlock it with your plan
                  </Link>
                </>
              )}
            </p>
          ) : (
            !script.unlocked && (
              <p className="mt-2 text-sm text-taupe">
                Choose a plan and you land back on the script, unlocked.
              </p>
            )
          )}
        </section>
      )}

      {/* Subscription tiers */}
      <section className={`${script ? "mt-6" : "mt-10"} grid gap-5 lg:grid-cols-3`}>
        {PLAN_ORDER.map((id, i) => {
          const p = PLANS[id];
          const fit = fits?.[i] ?? null;
          const theirs = onPlan === id;
          return (
            <div
              key={id}
              data-plan={id}
              className={`relative rounded-2xl border bg-ivory p-8 ${
                p.highlight ? "border-2 border-brick bg-elevated" : "border-tan"
              }`}
            >
              {theirs ? (
                <span className="absolute -top-3 left-8 rounded-full bg-forest px-3 py-1 text-xs font-medium text-white">
                  Your plan
                </span>
              ) : (
                p.highlight && (
                  <span className="absolute -top-3 left-8 rounded-full bg-brick px-3 py-1 text-xs font-medium text-white">
                    Most popular
                  </span>
                )
              )}
              <div className="font-mono text-xs uppercase tracking-wider text-muted">{p.label}</div>
              <div className="mt-2 flex items-baseline gap-1">
                <span className="font-slab text-4xl">{dollars(p.price_cents)}</span>
                <span className="text-sm text-muted">/mo</span>
              </div>
              <div className="mt-1 text-sm font-medium text-brick">
                {p.credits} credits / month
              </div>
              <p className="mt-3 text-sm text-taupe">{p.blurb}</p>
              {fit && (
                <p
                  data-fit={fit.cover}
                  className={`mt-3 rounded-lg px-3 py-2 text-sm ${
                    fit.cover === "short" ? "bg-brick/10 text-brick" : "bg-forest/10 text-forest"
                  }`}
                >
                  {fit.cover === "short" ? "" : "✓ "}
                  {fitLine(fit)}
                </p>
              )}
              {!onPlan ? (
                <SubscribeButton
                  plan={id}
                  label={`Choose ${p.label}`}
                  className={`mt-6 w-full rounded-xl px-5 py-3 font-medium ${
                    p.highlight
                      ? "bg-brick text-white"
                      : "border border-brick text-brick hover:bg-brick/5"
                  }`}
                />
              ) : theirs ? (
                <ManagePlanButton
                  label="Manage billing"
                  className="mt-6 w-full rounded-xl border border-brick px-5 py-3 font-medium text-brick hover:bg-brick/5 disabled:opacity-60"
                />
              ) : (
                <p className="mt-6 text-sm text-muted" data-on-another-plan>
                  You&rsquo;re on the {PLANS[onPlan].label} plan. For more credits this month,{" "}
                  <Link href="/settings/billing" className="text-brick hover:underline">
                    add a top-up
                  </Link>
                  .
                </p>
              )}
            </div>
          );
        })}
      </section>

      <section className="mt-6 rounded-2xl border border-tan bg-ivory p-6">
        <div className="font-mono text-xs uppercase tracking-wider text-muted">
          Every plan includes
        </div>
        <ul className="mt-4 grid gap-3 sm:grid-cols-2">
          {PLAN_FEATURES.map((f) => (
            <li key={f} className="flex gap-3 text-sm text-taupe">
              <span className="text-forest">✓</span>
              <span>{f}</span>
            </li>
          ))}
        </ul>
        <p className="mt-4 text-xs text-muted">
          One credit voices about 1,000 characters of speech, and {CREDITS_IN_PAGES}. You only spend
          credits when new audio is generated — replays, edits, re-listening and downloads are
          always free, and re-selecting a voice you&rsquo;ve already used costs nothing. Credits
          refill every billing cycle, and you can add more anytime.
        </p>
      </section>

      {/* Free + one-time */}
      <h2 className="mt-14 font-slab text-2xl">Not ready for a plan?</h2>
      <section className="mt-5 grid gap-5 lg:grid-cols-2">
        <div className="rounded-2xl border border-tan bg-ivory p-8">
          <div className="font-mono text-xs uppercase tracking-wider text-muted">For everyone</div>
          <h3 className="mt-2 font-slab text-2xl">Free</h3>
          <div className="mt-1 font-slab text-4xl">$0</div>
          <ul className="mt-6 space-y-3">
            {FREE.map((f) => (
              <li key={f} className="flex gap-3 text-sm text-taupe">
                <span className="text-forest">✓</span>
                <span>{f}</span>
              </li>
            ))}
          </ul>
          <Link
            href={`/script/${DEMO_SCRIPT_SLUG}`}
            className="mt-7 inline-flex rounded-xl border border-tan px-5 py-3 font-medium text-taupe hover:bg-elevated"
          >
            ▶ Try the demo scene
          </Link>
        </div>

        <div className="rounded-2xl border border-tan bg-ivory p-8">
          <div className="font-mono text-xs uppercase tracking-wider text-muted">
            One script only
          </div>
          <h3 className="mt-2 font-slab text-2xl">Single unlock</h3>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="font-slab text-4xl">{UNLOCK_PRICE}</span>
            <span className="text-sm text-muted">one-time, per script</span>
          </div>
          <p className="mt-4 text-sm text-taupe">
            Just one script to perform? Unlock its full read once and keep it forever, with no
            subscription. Includes MP4 and MP3 downloads and free replays. Private invite sharing
            comes with plans.
          </p>
          {toUnlock && (
            <p
              data-unlock-fit
              className={`mt-3 rounded-lg px-3 py-2 text-sm ${
                toUnlock.unlockCredits < toUnlock.read ? "bg-brick/10 text-brick" : "bg-forest/10 text-forest"
              }`}
            >
              {toUnlock.unlockCredits < toUnlock.read ? "" : "✓ "}
              {unlockLine(toUnlock)}
            </p>
          )}
          {toUnlock ? (
            <Link
              href={`${toUnlock.path}#owner-unlock`}
              className="mt-7 inline-flex rounded-xl bg-brick px-5 py-3 font-medium text-white"
            >
              {UNLOCK_THIS}
            </Link>
          ) : (
            <Link
              href="/studio/upload"
              className="mt-7 inline-flex rounded-xl bg-brick px-5 py-3 font-medium text-white"
            >
              Upload a script
            </Link>
          )}
        </div>
      </section>

      <p className="mt-8 text-center text-sm text-muted">
        Prices in USD. Cancel anytime from your billing settings. One-time unlocks are permanent and
        never count against a plan.
      </p>
    </main>
  );
}
