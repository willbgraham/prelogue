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

export type Refusal = {
  text_hash: string;
  script_id: string;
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

/** The words of the alert the team gets when passages are refused. */
export function refusalAlert(o: {
  at: string; // the time in words, Eastern
  scriptId: string;
  writerId: string;
  refusedNow: number;
  unreviewed: number;
  held: boolean;
  reason: string;
}): string {
  const passages = (n: number) => `${n} passage${n === 1 ? "" : "s"}`;
  return [
    `ElevenLabs refused to voice ${passages(o.refusedNow)} of a read: its content rules blocked the text.`,
    "",
    `At ${o.at} ET, script ${o.scriptId}, writer ${o.writerId}. That writer now has ${passages(o.unreviewed)} refused that nobody has reviewed.` +
      (o.reason ? ` ElevenLabs said: "${o.reason}"` : ""),
    "",
    o.held
      ? `Voicing is now ON HOLD for this writer: nothing more of theirs is sent to ElevenLabs until the refusals have been reviewed (the hold starts at ${HOLD_AT}).`
      : `Voicing goes on for this writer. It stops by itself if ${HOLD_AT} of their passages are refused.`,
    "",
    "A refused passage is remembered and never sent again, on any voice. Repeated refusals put the studio's own ElevenLabs account at risk (it warned us on Dec 28, 2026).",
    "",
    "To see them (hashes and sizes; the passages themselves are in the script):",
    `  select * from public.voice_refusals where writer_id = '${o.writerId}' and reviewed_at is null order by refused_at;`,
    "To let this writer's voicing go on, once you have looked (the refused passages stay unvoiced):",
    `  update public.voice_refusals set reviewed_at = now() where writer_id = '${o.writerId}' and reviewed_at is null;`,
  ].join("\n");
}
