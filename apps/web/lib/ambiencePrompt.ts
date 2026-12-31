/**
 * The description a scene's music or ambience is made from: how long it may be,
 * and the one the page suggests.
 *
 * ElevenLabs takes at most 450 characters for a sound effect and refuses a
 * longer one ("text_too_long"). The page used to suggest, and accept, 500 for
 * both kinds, so an ambience for any scene that opens on a long paragraph
 * failed. Music takes far more than we allow; 500 is what its box has always
 * held.
 *
 * KEEP IN SYNC with supabase/functions/generate-scene-ambience/index.ts
 * (PROMPT_MAX, SFX_PROMPT_MAX and fitDescription there). The function makes a
 * longer ambience description from its first 450 rather than fail, for a page
 * loaded before this one; this page does not send one.
 */
export type BedKind = "music" | "sfx";

export const PROMPT_MAX: Record<BedKind, number> = { music: 500, sfx: 450 };

/** A description as the function reads it: no space at either end, one space between words. */
export const cleanDescription = (text: string) => text.replace(/\s+/g, " ").trim();

/** Its length the way ElevenLabs counts it: by character, an emoji as one. */
export const descriptionLength = (text: string) => Array.from(cleanDescription(text)).length;

/** True when a description is longer than its kind takes. */
export const descriptionTooLong = (kind: BedKind, text: string) => descriptionLength(text) > PROMPT_MAX[kind];

/**
 * The first `max` characters of a clean description, ending on a whole word
 * when one ends within the last forty; a description that fits is returned as
 * it is. Counted by character, so a pair that makes one character is never split.
 */
export function fitDescription(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max);
  if (chars[max] === " ") return head.join("").trimEnd();
  const lastSpace = head.lastIndexOf(" ");
  return (lastSpace > 0 && lastSpace >= max - 40 ? head.slice(0, lastSpace) : head).join("").trimEnd();
}

/**
 * A saved description as its bed was made. An ambience saved from a page
 * loaded before the limit can be longer than ElevenLabs takes; the function
 * made that bed from the description's first part (the same cut), so that is
 * what the box shows for it. Any other description is returned as it is.
 */
export const descriptionAsMade = (kind: BedKind, text: string) =>
  kind === "sfx" && descriptionTooLong(kind, text) ? fitDescription(cleanDescription(text), PROMPT_MAX.sfx) : text;

/** The description the page puts in a scene's box, from the scene's own text. */
export function templatePrompt(
  kind: BedKind,
  heading: string | undefined,
  firstAction: string | undefined,
  genre: string | undefined
): string {
  const h = (heading ?? "").trim();
  const place = h
    .replace(/^(INT\.\/EXT\.|INT\.|EXT\.)\s*/i, "")
    .replace(/\s*[-–—].*$/, "")
    .toLowerCase();
  const time = h.match(/[-–—]\s*(.+)$/)?.[1]?.toLowerCase() ?? "";
  const setting = [place || "the scene", time].filter(Boolean).join(", ");
  const action = (firstAction ?? "").trim();
  const text =
    kind === "music"
      ? `Low-volume instrumental background score for a ${(genre || "drama").toLowerCase()} scene: ${setting}. ${action} Sparse, moody, cinematic underscore, no vocals.`
      : `Ambient sound bed, seamless loop, no music: ${setting}. ${action}`;
  // Music is cut where it always was. An ambience is cut to what ElevenLabs
  // takes, on a whole word: the cut is what the writer reads in the box.
  return kind === "music"
    ? text.replace(/\s+/g, " ").trim().slice(0, PROMPT_MAX.music)
    : fitDescription(cleanDescription(text), PROMPT_MAX.sfx);
}
