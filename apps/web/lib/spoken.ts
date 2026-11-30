import { buildRows } from "./shared/buildRows";
import type { ParsedScript } from "./shared/types";

/**
 * What of a script is read aloud: how many lines, and how many characters as
 * voicing counts and bills them (dialogue and narration, whitespace collapsed,
 * ends trimmed). Every estimate of credits or of time starts from this figure,
 * so it is counted in one place: the script's page, the casting page and the
 * plans page must not disagree about what a script takes.
 */
export function spokenOf(parsed: ParsedScript | null | undefined): { lines: number; chars: number } {
  const rows = buildRows(parsed);
  return {
    lines: rows.length,
    chars: rows.reduce((n, r) => n + r.text.replace(/\s+/g, " ").trim().length, 0),
  };
}
