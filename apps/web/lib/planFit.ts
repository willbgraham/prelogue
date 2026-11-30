// Does a plan cover this script?
//
// The plans page used to say the same thing to everyone: "a 100-page feature
// about 85 credits". Scripts differ by a factor of four in what a page of them
// takes to voice, and of the 31 feature-length scripts on file in Nov 2026 five
// needed more than Growth's 150 for one read (152, 163, 179, 335, 343). Their
// writers would have subscribed, started the read and been asked for a top-up
// part-way: nothing told them before they paid. A writer who arrives with a
// script is now told what THAT script takes, and what each plan does about it.
//
// Pure logic and wording, no I/O: the page (app/pricing) loads the script and
// asks here.
import { PLANS, PLAN_ORDER, UNLOCK_PRICE, readCreditsEstimate, unlockCreditsForChars, type PlanId } from "./shared/plans";

/**
 * How a month of a plan stands against one full read of a script:
 *   roomy  it covers the read with something over to change a role
 *   tight  it covers the read and little or nothing more
 *   short  it stops before the end
 */
export type Cover = "roomy" | "tight" | "short";

export interface PlanFit {
  plan: PlanId;
  /** Credits the plan includes each month. */
  credits: number;
  /** Credits left after one full read; negative when the plan stops short. */
  spare: number;
  cover: Cover;
}

/**
 * Credits to spare that count as room to change something: a tenth of the
 * read, and never fewer than ten. The unlock panel on a script's page draws
 * the same line (components/OwnerUnlock.tsx).
 */
export const roomFor = (read: number): number => Math.max(10, Math.round(read * 0.1));

export function coverOf(credits: number, read: number): Cover {
  const spare = credits - read;
  if (spare < 0) return "short";
  return spare >= roomFor(read) ? "roomy" : "tight";
}

/** Each plan against a read of `read` credits, smallest plan first. */
export function planFits(read: number): PlanFit[] {
  return PLAN_ORDER.map((plan) => {
    const credits = PLANS[plan].credits;
    return { plan, credits, spare: credits - read, cover: coverOf(credits, read) };
  });
}

/** The smallest plan whose month covers one full read, if any does. */
export function smallestCovering(read: number): PlanId | null {
  return planFits(read).find((f) => f.cover !== "short")?.plan ?? null;
}

const credits = (n: number) => `${n} credit${n === 1 ? "" : "s"}`;

/** What a plan's card says about the script. */
export function fitLine(fit: PlanFit): string {
  if (fit.cover === "short") return `Stops ${credits(-fit.spare)} short of a full read of your script.`;
  if (fit.cover === "tight") {
    return fit.spare > 0
      ? `Just covers a full read of your script, with about ${fit.spare} over.`
      : "Just covers a full read of your script, with nothing over.";
  }
  return `Covers a full read of your script, with about ${credits(fit.spare)} over.`;
}

const listed = (names: string[]) =>
  names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** One sentence for the top of the page: which plans cover the script. */
export function verdict(read: number): string {
  const fits = planFits(read);
  const best = fits.findIndex((f) => f.cover !== "short");
  if (best < 0) {
    return "That is more than any plan's month of credits: a plan and a top-up together would voice it.";
  }
  const label = PLANS[fits[best].plan].label;
  if (best === 0) {
    return fits[0].cover === "tight" ? `Every plan covers it, ${label} only just.` : "Every plan covers it.";
  }
  const short = fits.slice(0, best).map((f) => PLANS[f.plan].label);
  return `${listed(short)} ${short.length === 1 ? "stops" : "stop"} short of it; ${label} ${
    fits[best].cover === "tight" ? "just covers" : "covers"
  } it.`;
}

/** What a script takes, worked out once from its spoken characters. */
export interface ScriptSize {
  /** Credits one full read is likely to use. */
  read: number;
  /** Credits the one-time unlock includes for it. */
  unlockCredits: number;
}

export function sizeOf(spokenChars: number): ScriptSize | null {
  const read = readCreditsEstimate(spokenChars);
  return read > 0 ? { read, unlockCredits: unlockCreditsForChars(spokenChars) } : null;
}

/** What the single-unlock card says about the script. */
export function unlockLine(size: ScriptSize): string {
  const spare = size.unlockCredits - size.read;
  if (spare < 0) {
    return `For your script it includes ${size.unlockCredits} voice credits, which stops ${credits(-spare)} short of a full read: voicing all of it would take a top-up as well.`;
  }
  return coverOf(size.unlockCredits, size.read) === "roomy"
    ? `For your script it includes ${size.unlockCredits} voice credits: a full read, and about ${spare} over to re-cast a role.`
    : `For your script it includes ${size.unlockCredits} voice credits: enough for a full read.`;
}

/** The label on the single-unlock card's button once it knows the script. */
export const UNLOCK_THIS = `Unlock this script · ${UNLOCK_PRICE}`;

/**
 * For a writer who is on a plan already: how the credits they HAVE stand
 * against a full read of the script.
 */
export function balanceLine(balance: number, read: number): string {
  if (balance >= read) return `You have ${credits(balance)} now, enough for a full read of it.`;
  return `You have ${credits(balance)} now, ${credits(read - balance)} short of a full read of it: a top-up covers the rest.`;
}
