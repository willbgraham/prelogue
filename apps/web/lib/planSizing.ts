// What the plans page knows about the writer looking at it: the plan they are
// on, the credits they have, and the script it should size itself to.
//
// The script is the one a plan checkout returns to and unlocks: the script the
// writer came from (`/pricing?script=<id>`) if it is theirs, else the one they
// uploaded last that is still locked (lib/checkoutReturn.ts). So what the page
// says a plan covers is the script they land back on.
//
// Everything here is a kindness, not a gate: whatever can't be read is left
// out and the page shows what it shows a stranger. The one thing that must not
// go wrong, starting a second subscription for someone who has one, is checked
// again on the press (startPlanCheckout).
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ParsedScript } from "./shared/types";
import { scriptToReturnTo } from "./checkoutReturn";
import { sizeOf, type ScriptSize } from "./planFit";
import { hasLivePlan, type PlanId } from "./shared/plans";
import { spokenOf } from "./spoken";

export interface SizedScript extends ScriptSize {
  id: string;
  /** Its page on the site. */
  path: string;
  /** Its title, if it has one. */
  title: string | null;
  pages: number | null;
  unlocked: boolean;
}

export interface PlansViewer {
  /** The plan they are on, when they have a subscription that has not ended. */
  plan: PlanId | null;
  /** Their credit balance now (0 when it couldn't be read). */
  credits: number;
  /** The script the page is sized to, when they have one that can be read aloud. */
  script: SizedScript | null;
}

export async function plansViewer(
  client: SupabaseClient,
  userId: string,
  carried: string | null
): Promise<PlansViewer> {
  const [plan, script] = await Promise.all([planOf(client, userId), scriptOf(client, userId, carried)]);
  return { ...plan, script };
}

async function planOf(client: SupabaseClient, userId: string): Promise<{ plan: PlanId | null; credits: number }> {
  try {
    const { data } = await client
      .from("users")
      .select("plan, plan_status, credits_balance")
      .eq("id", userId)
      .maybeSingle();
    const row = data as { plan: string | null; plan_status: string | null; credits_balance: number | null } | null;
    return {
      plan: row && hasLivePlan(row.plan, row.plan_status) ? (row.plan as PlanId) : null,
      credits: typeof row?.credits_balance === "number" ? row.credits_balance : 0,
    };
  } catch {
    return { plan: null, credits: 0 };
  }
}

async function scriptOf(client: SupabaseClient, userId: string, carried: string | null): Promise<SizedScript | null> {
  try {
    const id = await scriptToReturnTo(client, userId, carried);
    if (!id) return null;
    const { data } = await client
      .from("scripts")
      .select("id, slug, title, page_count, full_read_unlocked, parsed_json")
      .eq("id", id)
      .eq("writer_id", userId)
      .maybeSingle();
    const s = data as {
      id: string;
      slug: string | null;
      title: string | null;
      page_count: number | null;
      full_read_unlocked: boolean | null;
      parsed_json: ParsedScript | null;
    } | null;
    if (!s) return null;
    // A script with nothing to read aloud (a scan not yet read, a failed read)
    // has no size to speak of.
    const size = sizeOf(spokenOf(s.parsed_json).chars);
    if (!size) return null;
    return {
      ...size,
      id: s.id,
      path: `/script/${s.slug || s.id}`,
      title: (s.title ?? "").trim() || null,
      pages: typeof s.page_count === "number" && s.page_count > 0 ? s.page_count : null,
      unlocked: s.full_read_unlocked === true,
    };
  } catch {
    return null;
  }
}
