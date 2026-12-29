// Text the voice provider's content rules refused, remembered so that it is
// never sent again.
//
// Found on Dec 28, 2026. A writer's read held 17 passages the provider blocked
// ("content_against_policy"). Nothing remembered that: each blocked passage was
// sent again on a house voice, and both again on every later run of the same
// voicing. 17 passages became 52 requests in three minutes, 44 of them refused,
// and the provider wrote to warn that repeated violations can end in the
// studio's account being suspended, which would silence every writer's read.
// The page meanwhile told the writer that choosing another voice would fix it.
//
// The rules now:
//   1. A passage refused for its content is final. It is not tried on another
//      voice or another model, in that run or any later one, by this script or
//      any other. What is kept is the passage's hash, never its text.
//   2. A writer whose reads have had HOLD_AT passages refused, which nobody
//      has looked at yet, is put on hold: nothing more of theirs is sent until
//      someone has (reviewed_at is set). The team is told the moment it happens.
//   3. Both hold wherever a writer's words go to the provider, not only in a
//      read: one line heard in the voice picker (preview-voice-line), the
//      description of a voice to design (design-voice) and of a scene's music
//      or sound (generate-scene-ambience). A refused line is the first thing a
//      writer tries again, one voice after another, and the pages used to
//      invite it ("choosing another voice will fix it", "Try again").

import { inBackground, raiseAlert } from "./opsAlert.ts";

// deno-lint-ignore no-explicit-any
type Client = any;

/** Unreviewed refusals at which a writer's voicing stops until someone has looked. */
export const HOLD_AT = 5;

const TABLE = "voice_refusals";
// Hashes asked about per request: 80 forty-character names stay under 4 KB of
// query (the API repeats a GET's query in a reply header; see the cache lookup
// in generate-voice-cues for what happens past about 16 KB).
const CHUNK = 80;

/**
 * True when the provider refused the TEXT itself, under its content rules, as
 * opposed to refusing the voice ("its owner restricts it", "it has left the
 * library") or the moment (busy, out of credits). `reason` is the provider's
 * own code and words as reasonOf() gives them.
 */
export function textRefused(status: number, reason: string): boolean {
  if (status !== 400 && status !== 403 && status !== 422) return false;
  return /content_against_policy|may violate our terms|violates? our (terms|polic)|prohibited (use|content)/i.test(
    reason,
  );
}

/**
 * What a writer on hold is told. The site says the same of a read (heldMessage
 * in apps/web/lib/shared/voiceCues.ts); the pages that call the other three
 * functions show the function's own words, so they are kept here.
 */
export const HELD_WORDS =
  "Voicing is paused on your account. The voice service refused several passages under its content rules, and we look at them before sending it anything more. Write to hello@prelogue.studio if you need it sooner.";

/** A line the provider refused. No advice to try another voice: the words were refused, not the voice. */
export const REFUSED_LINE_WORDS =
  "The voice service refused this line’s text under its content rules, so it can’t be voiced as written.";

/** A description (of a voice, of a scene's music or sound) the provider refused. */
export const REFUSED_DESCRIPTION_WORDS = "The voice service refused this description under its content rules.";

/**
 * The provider's code and words from an error body already parsed, read the
 * way generate-voice-cues reads them (reasonOf there): the code and the
 * message, nothing else. A list of validation errors can carry the submitted
 * text back, and that is never read or logged.
 */
export function reasonFrom(body: unknown): string {
  try {
    // deno-lint-ignore no-explicit-any
    const j = body as any;
    const d = Array.isArray(j?.detail) ? j.detail[0] : j?.detail;
    const code = typeof d === "string" ? d : d?.status ?? d?.code ?? d?.type ?? "";
    const message = d && typeof d === "object" && !Array.isArray(j?.detail) ? d.message ?? "" : "";
    return `${code} ${message}`.replace(/\s+/g, " ").trim().slice(0, 140);
  } catch {
    return "";
  }
}

/**
 * The name a text that is not a script passage is remembered by: a voice's
 * description, a scene's music. The kind is part of it, so that such a text
 * can never stand for a line of a script (whose name is the hash its clip has).
 */
export async function refusalKey(kind: string, text: string): Promise<string> {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(`${kind}|${clean}`));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Where the provider was being asked when it refused: the alert says which. */
export type RefusedIn = "read" | "preview" | "design" | "ambience";

export type Refusal = {
  text_hash: string;
  /** Null when there is no script: a voice described before it is saved onto one. */
  script_id: string | null;
  writer_id: string;
  voice_id: string;
  chars: number;
  reason: string;
};

/**
 * Which of these passages (by hash) have been refused before. If the memory
 * can't be read, says so (`read: false`) and answers "none": voicing goes on,
 * and a passage refused before costs one more refusal at most.
 */
export async function refusedBefore(
  supabase: Client,
  hashes: string[],
): Promise<{ known: Set<string>; read: boolean }> {
  const known = new Set<string>();
  const wanted = [...new Set(hashes)];
  try {
    for (let i = 0; i < wanted.length; i += CHUNK) {
      const { data, error } = await supabase
        .from(TABLE)
        .select("text_hash")
        .in("text_hash", wanted.slice(i, i + CHUNK));
      if (error) {
        console.error(`voice refusals: couldn't read what was refused before: ${error.message}`);
        return { known: new Set(), read: false };
      }
      for (const row of data ?? []) known.add((row as { text_hash: string }).text_hash);
    }
    return { known, read: true };
  } catch (err) {
    console.error("voice refusals: couldn't read what was refused before:", err);
    return { known: new Set(), read: false };
  }
}

/**
 * How many of this writer's refused passages nobody has looked at yet. 0 when
 * it can't be counted (the hold is a brake, not a dependency).
 */
export async function unreviewedFor(supabase: Client, writerId: string): Promise<number> {
  try {
    const { count, error } = await supabase
      .from(TABLE)
      .select("text_hash", { count: "exact", head: true })
      .eq("writer_id", writerId)
      .is("reviewed_at", null);
    if (error) {
      console.error(`voice refusals: couldn't count a writer's refusals: ${error.message}`);
      return 0;
    }
    return count ?? 0;
  } catch (err) {
    console.error("voice refusals: couldn't count a writer's refusals:", err);
    return 0;
  }
}

/**
 * Remember refusals. A passage already remembered keeps its first record.
 * Returns false if it couldn't be stored (the run goes on; the passage will be
 * refused once more before it is remembered).
 */
export async function remember(supabase: Client, refusals: Refusal[]): Promise<boolean> {
  if (!refusals.length) return true;
  const rows = [...new Map(refusals.map((r) => [r.text_hash, r])).values()].map((r) => ({
    ...r,
    reason: r.reason.slice(0, 140),
  }));
  try {
    const { error } = await supabase
      .from(TABLE)
      .upsert(rows, { onConflict: "text_hash", ignoreDuplicates: true });
    if (error) {
      console.error(`voice refusals: couldn't remember ${rows.length} refused: ${error.message}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`voice refusals: couldn't remember ${rows.length} refused:`, err);
    return false;
  }
}

/**
 * Outside a read: may this text of this writer's be sent to the provider?
 *   "held"     the writer is on hold: nothing of theirs is sent
 *   "refused"  this very text was refused before: it is not sent again
 * `writerId` null: nobody to hold (the public demo, which is the studio's).
 * `hash` null: there is no text to look up, only the hold to ask about.
 * If the memory can't be read the answer is "yes", as in a read.
 */
export async function maySend(
  supabase: Client,
  writerId: string | null,
  hash: string | null,
): Promise<"yes" | "held" | "refused"> {
  if (writerId && (await unreviewedFor(supabase, writerId)) >= HOLD_AT) return "held";
  if (hash && (await refusedBefore(supabase, [hash])).known.has(hash)) return "refused";
  return "yes";
}

/**
 * Outside a read, the provider has refused a text for its content: remember
 * it and tell the team (at most one alert an hour for a writer, and one more
 * when a hold begins). Returns whether the writer is now on hold.
 */
export async function noteRefusal(
  supabase: Client,
  refusal: Refusal,
  where: RefusedIn,
  opts: { canHold?: boolean } = {},
): Promise<boolean> {
  await remember(supabase, [refusal]);
  // At least this one, even where the count can't be made.
  const unreviewed = Math.max(1, await unreviewedFor(supabase, refusal.writer_id));
  const held = opts.canHold !== false && unreviewed >= HOLD_AT;
  const at = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
  inBackground(
    raiseAlert(supabase, {
      name: `Voice content ${held ? "hold" : "refused"} ${refusal.writer_id.slice(0, 8)}`,
      quietMinutes: 60,
      message: refusalAlert({
        at,
        scriptId: refusal.script_id,
        writerId: refusal.writer_id,
        refusedNow: 1,
        unreviewed,
        held,
        reason: refusal.reason,
        where,
      }),
    }),
  );
  return held;
}

/** The words of the alert the team gets when passages are refused. */
export function refusalAlert(o: {
  at: string; // the time in words, Eastern
  scriptId: string | null;
  writerId: string;
  refusedNow: number;
  unreviewed: number;
  held: boolean;
  reason: string;
  where?: RefusedIn; // a read, unless said
}): string {
  const passages = (n: number) => `${n} passage${n === 1 ? "" : "s"}`;
  const where = o.where ?? "read";
  // A description is not a passage of a script, and it is kept nowhere.
  const described = where === "design" || where === "ambience";
  const waiting = described
    ? `${o.unreviewed} refusal${o.unreviewed === 1 ? "" : "s"} that nobody has reviewed`
    : `${passages(o.unreviewed)} refused that nobody has reviewed`;
  return [
    {
      read: `ElevenLabs refused to voice ${passages(o.refusedNow)} of a read: its content rules blocked the text.`,
      preview:
        "ElevenLabs refused to voice a line a writer asked to hear in the voice picker: its content rules blocked the text.",
      design: "ElevenLabs refused a writer's description of a voice to design: its content rules blocked the text.",
      ambience:
        "ElevenLabs refused a writer's description of a scene's music or sound: its content rules blocked the text.",
    }[where],
    "",
    `At ${o.at} ET, ${o.scriptId ? `script ${o.scriptId}` : "no script (the voice designer)"}, writer ${o.writerId}. That writer now has ${waiting}.` +
      (o.reason ? ` ElevenLabs said: "${o.reason}"` : ""),
    "",
    o.held
      ? `Voicing is now ON HOLD for this writer: nothing more of theirs is sent to ElevenLabs until the refusals have been reviewed (the hold starts at ${HOLD_AT}).`
      : `Voicing goes on for this writer. It stops by itself if ${HOLD_AT} of their passages are refused.`,
    "",
    described
      ? "A refused description is remembered by its hash and never sent again. The description itself is kept nowhere, so it can't be read afterwards. Repeated refusals put the studio's own ElevenLabs account at risk (it warned us on Dec 28, 2026)."
      : "A refused passage is remembered and never sent again, on any voice. Repeated refusals put the studio's own ElevenLabs account at risk (it warned us on Dec 28, 2026).",
    "",
    described
      ? "To see them (hashes and sizes only: a description's words are not kept):"
      : "To see them (hashes and sizes; the passages themselves are in the script):",
    `  select * from public.voice_refusals where writer_id = '${o.writerId}' and reviewed_at is null order by refused_at;`,
    "To let this writer's voicing go on, once you have looked (the refused passages stay unvoiced):",
    `  update public.voice_refusals set reviewed_at = now() where writer_id = '${o.writerId}' and reviewed_at is null;`,
  ].join("\n");
}
