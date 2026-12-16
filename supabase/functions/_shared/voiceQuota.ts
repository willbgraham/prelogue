// How many ElevenLabs credits the studio has left, and whether that is enough.
//
// Exists because of Dec 15, 2026: the account ran out at 5:46 PM ET and every
// writer's voicing failed ("the studio has run out of voice capacity") until it
// was topped up hours later, and nothing told us. The canary never voices
// anything, so it never saw the quota. This asks ElevenLabs for the account's
// own figures (GET /v1/user/subscription: free, voices nothing) so the canary
// can warn while there is still time to top up.

/** Fewer credits left than this: warn. A feature-length read can use about 100,000. */
export const LOW_CREDITS = 100_000;
/** Fewer than this: as good as out; most lines will be refused. */
export const OUT_CREDITS = 2_000;

export type VoiceCredits = {
  ok: true;
  /** "billing": the subscription isn't active or trialing (lapsed, unpaid, or free). */
  level: "ok" | "low" | "out" | "billing";
  tier: string | null;
  status: string | null;
  used: number;
  limit: number;
  /** Credits ElevenLabs allows past the limit (usage-based billing): 0 when off, null when uncapped. */
  beyond: number | null;
  /** Credits left before lines are refused; null when usage-based billing has no cap. */
  left: number | null;
  resetsAt: string | null;
  /** One line for a person: what is left, and what to do about it. */
  summary: string;
};
export type VoiceCreditsUnread = { ok: false; status: number; reason: string };

const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
};
const count = (n: number) => Math.round(n).toLocaleString("en-US");
const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/New_York" });

/** Judges the subscription ElevenLabs sent back. */
export function judgeVoiceCredits(sub: Record<string, unknown>): VoiceCredits | VoiceCreditsUnread {
  const used = num(sub.character_count);
  const limit = num(sub.character_limit);
  if (used === null || limit === null) {
    return { ok: false, status: 200, reason: "ElevenLabs' answer had no character_count or character_limit" };
  }
  // Usage-based billing lets the account go past its limit. max_credit_limit_extension
  // is how far: a number of credits, "unlimited", or 0 (off). The older
  // max_character_limit_extension is read if the newer field is missing.
  const canExtend = sub.can_extend_character_limit === true;
  const extension = sub.max_credit_limit_extension ?? sub.max_character_limit_extension;
  const beyond = !canExtend ? 0 : extension === "unlimited" ? null : Math.max(0, num(extension) ?? 0);
  const left = beyond === null ? null : Math.max(0, limit + beyond - used);
  const status = typeof sub.status === "string" ? sub.status : null;
  const tier = typeof sub.tier === "string" ? sub.tier : null;
  const resetUnix = num(sub.next_character_count_reset_unix);
  const resetsAt = resetUnix ? new Date(resetUnix * 1000).toISOString() : null;

  const level: VoiceCredits["level"] =
    status !== null && status !== "active" && status !== "trialing"
      ? "billing"
      : left === null
        ? "ok"
        : left < OUT_CREDITS
          ? "out"
          : left < LOW_CREDITS
            ? "low"
            : "ok";

  const asides = [
    beyond ? `${count(beyond)} of them usage-based billing` : "",
    resetsAt ? `the allowance renews ${day(resetsAt)}` : "",
  ].filter(Boolean);
  const standing =
    left === null
      ? `${count(used)} credits used of ${count(limit)}; usage-based billing is on with no cap`
      : `${count(left)} credits left of ${count(limit + (beyond ?? 0))}${asides.length ? ` (${asides.join("; ")})` : ""}`;
  const summary =
    level === "billing"
      ? `ElevenLabs says the subscription is "${status}": voicing stops when it lapses. ${standing}.`
      : level === "out"
        ? `ElevenLabs is out: ${standing}. Writers' lines are being refused now; top up the account.`
        : level === "low"
          ? `ElevenLabs is running low: ${standing}. A full read can use about ${count(LOW_CREDITS)}; top up before lines start failing.`
          : standing;
  return { ok: true, level, tier, status, used, limit, beyond, left, resetsAt, summary };
}

/** Asks ElevenLabs for the account's figures. Never throws. */
export async function readVoiceCredits(apiKey: string | undefined): Promise<VoiceCredits | VoiceCreditsUnread> {
  if (!apiKey) return { ok: false, status: 0, reason: "ELEVENLABS_API_KEY is not set" };
  let res: Response;
  try {
    res = await fetch("https://api.elevenlabs.io/v1/user/subscription", {
      headers: { "xi-api-key": apiKey },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return { ok: false, status: 0, reason: `no answer from ElevenLabs: ${String(err).slice(0, 120)}` };
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    let said = "";
    try {
      const j = JSON.parse(text);
      const d = j?.detail;
      said = typeof d === "string" ? d : [d?.status, d?.message].filter(Boolean).join(" ");
    } catch {
      said = text;
    }
    // A key made with restricted permissions can voice lines and still be refused this read.
    const hint =
      res.status === 401 || res.status === 403
        ? " — if the API key has restricted permissions, let it read the user/account in ElevenLabs"
        : "";
    return {
      ok: false,
      status: res.status,
      reason: `ElevenLabs answered HTTP ${res.status}${said ? `: ${said.replace(/\s+/g, " ").trim().slice(0, 160)}` : ""}${hint}`,
    };
  }
  let sub: unknown;
  try {
    sub = JSON.parse(text);
  } catch {
    return { ok: false, status: res.status, reason: "ElevenLabs' answer wasn't JSON" };
  }
  if (!sub || typeof sub !== "object") return { ok: false, status: res.status, reason: "ElevenLabs' answer was empty" };
  return judgeVoiceCredits(sub as Record<string, unknown>);
}
