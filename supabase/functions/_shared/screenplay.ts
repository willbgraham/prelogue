/**
 * Screenplay text → scenes / characters. Pure logic, no I/O and no Deno APIs,
 * so it runs the same in the edge functions and in a plain Node test.
 *
 * Two halves:
 *   1. linesFromItems  — rebuild one PDF page's text lines from pdf.js items
 *                        (used by extract-script-text, page by page).
 *   2. parseLines      — classify the whole document's lines into scenes,
 *                        dialogue, action… (used by parse-script).
 *
 * The split exists because text extraction is the CPU-heavy part and an edge
 * function gets 2 seconds of CPU. Extraction therefore runs in time-boxed
 * slices in its own function; classification is cheap and runs once at the end.
 */

export type ElementType = "character" | "dialogue" | "action" | "parenthetical";
export interface SceneElement {
  type: ElementType;
  character_name?: string;
  text: string;
}
export interface ParsedScene {
  heading: string;
  scene_index: number;
  elements: SceneElement[];
}
export interface Line {
  text: string;
  x: number;
  /**
   * Set on the line (or lines side by side) that sit highest or lowest on a
   * page: the page's number, negative for the lowest. This is where a running
   * head or foot lives; see dropRunningHeads.
   */
  edge?: number;
  /**
   * How far down the page this line sits from the line above it, in points.
   * Unset on a page's first line, on blank separators, and on lines that did
   * not come from a page (pasted text, a scan). It is what tells a wrapped
   * line from the start of a new paragraph; see paragraphLines.
   */
  gap?: number;
}
export interface ParsedCharacter {
  name: string;
  description: string;
  lines: { scene_index: number; text: string }[];
  line_count: number;
}
export type IndentGrid = { actionX: number; dialogueX: number; cueX: number; tol: number };

// Where a line sits in its document, and where the row made from it does: the
// page (pages with text, counted from 1) and how far in from the left margin.
// Kept beside the lines and rows, never in them: what is stored and what the
// page reader sends are exactly what they were. Only a document whose line
// spacing was recorded has pages to count (not a paste, not a scan); see
// numberPages. What it is for: the rest of a title page (restOfTitlePage).
const PAGE_OF_LINE = new WeakMap<Line, number>();
const PLACE_OF_ROW = new WeakMap<SceneElement, { page: number; inset: number }>();
// The rows a reading by layout kept from above the line a script was always
// taken to start at (see openingStart). Kept beside the rows, like the above.
const OPENING_ROWS = new WeakSet<SceneElement>();

/**
 * Number a document's pages on its lines. A page's first line with ink is the
 * one with no distance to a line above it (Line.gap), and that is the only way
 * to tell from the lines alone: a blank line can be a gap within a page.
 */
function numberPages(lines: Line[]): void {
  if (!lines.some((l) => typeof l.gap === "number")) return; // no spacing recorded
  let page = 0;
  for (const l of lines) {
    if (l.text.trim() && typeof l.gap !== "number") page++;
    if (page) PAGE_OF_LINE.set(l, page);
  }
}

/** The left margin text is set at: the leftmost position a fair share of the lines start from. */
function leftMargin(lines: Line[]): number {
  const tally = new Map<number, number>();
  let n = 0;
  for (const l of lines) {
    const t = l.text.trim();
    if (!t || ARTIFACT_RE.test(t)) continue;
    const x = Math.round(l.x / 4) * 4;
    tally.set(x, (tally.get(x) ?? 0) + 1);
    n++;
  }
  const floor = Math.max(3, n * 0.02);
  const common = [...tally.entries()].filter(([, count]) => count >= floor).map(([x]) => x);
  return common.length ? Math.min(...common) : n ? Math.min(...tally.keys()) : 0;
}

/**
 * For a classifier: remembers where each row it makes came from. Call it at
 * the start of each line's turn and once after the last line; the rows added
 * since the call before belong to the line before.
 */
function rowPlacer(lines: Line[]): (current: ParsedScene, i: number) => void {
  const paged = lines.some((l) => PAGE_OF_LINE.has(l));
  const margin = paged ? leftMargin(lines) : 0;
  let scene: ParsedScene | null = null;
  let from = 0;
  let place: { page: number; inset: number } | null = null;
  return (current, i) => {
    if (!paged) return;
    if (scene && place) for (let k = from; k < scene.elements.length; k++) PLACE_OF_ROW.set(scene.elements[k], place);
    scene = current;
    from = current.elements.length;
    const page = i < lines.length ? PAGE_OF_LINE.get(lines[i]) : undefined;
    place = page ? { page, inset: lines[i].x - margin } : null;
  };
}

const HEADING_RE = /^(INT\.|EXT\.|INT\.\/EXT\.|I\/E\.)/;
const TRANSITION_RE = /^(CUT TO|FADE|SMASH|DISSOLVE|MATCH CUT|HARD CUT|BACK TO|TITLE)/;
// Page numbers ("12." / "12") and continuation markers — layout artifacts, never content.
const ARTIFACT_RE = /^(\d{1,4}\.?|\(?(CONTINUED|MORE)\)?:?\.?)$/i;
const CUE_EXCLUDE_RE =
  /^(INT\.|EXT\.|CUT TO|FADE|SMASH|THE |BACK |SOUND|SUPER|CLOSE|ANGLE|CONT|END |TITLE|BEAT|NOW|LATER|MOMENTS?|CONTINUOUS|MEANWHILE|POV|INSERT|OMITTED)/;
// Cue shape: digits/&/# allowed after the first letter ("COP 2", "MAN #1"),
// up to three stacked extensions ("(O.S.) (CONT'D)"), curly apostrophes OK.
const CUE_RE = /^([A-Z][A-Z0-9\s.'’&#-]{0,30}?)(?:\s*\(.{1,24}\)){0,3}$/;
// Legacy (text-only fallback) cue shape — kept as-is for PDFs without geometry.
const LEGACY_CUE_RE =
  /^([A-Z][A-Z\s.'-]{1,28}?)(\s*\((?:V\.O\.|O\.S\.|CONT'D|RADIO|ON RADIO|O\.C\.)\s*\))?$/;
const ALL_CAPS_RE = /^[A-Z][A-Z\s.'-]+$/;
// The width a page turned over is mirrored across: US Letter, in points. Only
// the distances between its margins matter, and mirroring keeps those.
const TURNED_WIDTH = 612;

/**
 * Rebuild one page's text lines (with their left x-position) from pdf.js text
 * items. pdf.js hands back fragments — sometimes whole runs, sometimes one
 * glyph each (PDFs made with macOS "Print → Save as PDF") — so we join
 * fragments and break whenever `hasEOL` is set or the y-coordinate shifts.
 * Large vertical gaps become blank lines (block separators) so dialogue blocks
 * end correctly. Always ends with one blank line: the page boundary.
 *
 * Given the page's number, the lines that sit highest and lowest on the page
 * are marked with it (`edge`), by where they are and not by where the file
 * lists them: a footer is often the first thing in a page's text.
 */
// deno-lint-ignore no-explicit-any
export function linesFromItems(rawItems: any[], page?: number): Line[] {
  // deno-lint-ignore no-explicit-any
  const items = (rawItems as any[]).filter((it) => typeof it.str === "string");
  const out: Line[] = [];

  const pageLines: { text: string; y: number; x: number }[] = [];
  let cur = "";
  let curY: number | null = null;
  let curX: number | null = null;

  for (const it of items) {
    const y = Array.isArray(it.transform) ? (it.transform[5] as number) : null;
    const x = Array.isArray(it.transform) ? (it.transform[4] as number) : null;
    if (curY !== null && y !== null && Math.abs(y - curY) > 2) {
      pageLines.push({ text: cur, y: curY, x: curX ?? 0 });
      cur = "";
      curY = null;
      curX = null;
    }
    if (curY === null && y !== null) {
      curY = y;
      curX = x;
    }
    cur += it.str;
    if (it.hasEOL) {
      pageLines.push({ text: cur, y: curY ?? y ?? 0, x: curX ?? x ?? 0 });
      cur = "";
      curY = null;
      curX = null;
    }
  }
  if (cur) pageLines.push({ text: cur, y: curY ?? 0, x: curX ?? 0 });

  // A page scanned upside down and turned the right way up by its viewer keeps
  // its text where the scan had it: each line HIGHER than the one before, and
  // the left margin on the right. Read as it stands, the indents come out
  // mirrored (action furthest in, names furthest out) and nothing is ever a
  // "line further down". When nearly every step goes up the page, turn it over.
  const steps = pageLines.filter((l) => l.text.trim());
  let up = 0;
  let down = 0;
  for (let i = 1; i < steps.length; i++) {
    const d = steps[i - 1].y - steps[i].y;
    if (d > 2) down++;
    else if (d < -2) up++;
  }
  if (up >= 8 && up >= down * 4) {
    for (const l of pageLines) {
      l.x = TURNED_WIDTH - l.x;
      l.y = -l.y;
    }
  }

  // Typical line gap (median) → anything notably larger is a blank line.
  const gaps: number[] = [];
  for (let i = 1; i < pageLines.length; i++) {
    const g = pageLines[i - 1].y - pageLines[i].y;
    if (g > 0) gaps.push(g);
  }
  gaps.sort((a, b) => a - b);
  const typical = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 12;

  // The highest and the lowest row of text on the page (a row can be two
  // pieces side by side: a title at one margin, the page number at the other).
  let top = -Infinity;
  let bottom = Infinity;
  if (page && page > 0) {
    for (const l of pageLines) {
      if (!l.text.trim()) continue;
      if (l.y > top) top = l.y;
      if (l.y < bottom) bottom = l.y;
    }
  }
  const SAME_ROW = 2; // the tolerance lines are joined by, above
  const edgeOf = (l: { text: string; y: number }): number | undefined => {
    if (!page || page <= 0 || !l.text.trim()) return undefined;
    if (top - l.y <= SAME_ROW) return page;
    // A page with a single row has only a "highest".
    if (l.y - bottom <= SAME_ROW && top - bottom > SAME_ROW) return -page;
    return undefined;
  };

  // The line above, for Line.gap: the last one with ink in it. Some PDFs mark
  // the end of a paragraph with an empty piece of text placed on the NEXT
  // line's row, and measured from that every paragraph would start 0pt down.
  let inkY: number | null = null;
  for (let i = 0; i < pageLines.length; i++) {
    if (i > 0) {
      const gap = pageLines[i - 1].y - pageLines[i].y;
      if (gap > typical * 1.6) out.push({ text: "", x: 0 });
    }
    const edge = edgeOf(pageLines[i]);
    const line: Line = edge
      ? { text: pageLines[i].text, x: pageLines[i].x, edge }
      : { text: pageLines[i].text, x: pageLines[i].x };
    if (pageLines[i].text.trim()) {
      if (inkY !== null) line.gap = Math.round((inkY - pageLines[i].y) * 10) / 10;
      inkY = pageLines[i].y;
    }
    out.push(line);
  }
  out.push({ text: "", x: 0 }); // page boundary
  return out;
}

/**
 * Take a document's running heads and feet out of its lines.
 *
 * A writer's PDF can carry a line on every page that is not script: "MY TITLE
 * • 12", "Draft 3 - 12.", the page number beside the title. A bare page number
 * was always dropped (ARTIFACT_RE); anything with words in it was read as
 * action, and so the narrator spoke it — once a page, sometimes in the middle
 * of a sentence that ran over the page break. (Nov 2026: a 26-page script's
 * footer, "<TITLE> • <page>", was narrated 24 times in the read its writer had
 * just paid for.)
 *
 * What marks such a line: it is the highest or lowest row of text on its page
 * (`edge`, set by linesFromItems), the same words come back on most pages, and
 * a number in it climbs with the page. All three are required. A character's
 * name is the first line of many pages too, and a script may count "ROUND 1",
 * "ROUND 2": neither sits at the edge of most pages with a number that follows
 * the page count, so neither is touched.
 *
 * Not caught: a head with no page number in its row (a title alone). It can't
 * be told from a line of the script without more to go on.
 */
export function dropRunningHeads(lines: Line[]): { lines: Line[]; dropped: number } {
  // The rows at the edges: page and side → the lines that make up the row.
  const rows = new Map<number, number[]>();
  for (let i = 0; i < lines.length; i++) {
    const e = lines[i].edge;
    if (!e || !lines[i].text.trim()) continue;
    if (!rows.has(e)) rows.set(e, []);
    rows.get(e)!.push(i);
  }
  const pagesWithText = new Set([...rows.keys()].map((e) => Math.abs(e))).size;
  if (pagesWithText < 3) return { lines, dropped: 0 };

  // Rows by their wording with the numbers taken out: "MY TITLE • #".
  const byShape = new Map<string, { page: number; nums: number[]; idx: number[] }[]>();
  for (const [e, idx] of rows) {
    // A row that is only a page number is left to the rule that has always
    // dropped it, so a script with nothing but page numbers reads exactly as
    // it did (the older text-only reader looks a few lines ahead, and what it
    // finds there would shift).
    if (idx.every((i) => ARTIFACT_RE.test(lines[i].text.trim()))) continue;
    const text = idx
      .map((i) => lines[i])
      .sort((a, b) => a.x - b.x)
      .map((l) => l.text.trim())
      .join(" ");
    const nums = (text.match(/\d+/g) ?? []).map(Number);
    if (!nums.length || text.length > 120) continue;
    const shape = text.replace(/\d+/g, "#").replace(/\s+/g, " ");
    if (!byShape.has(shape)) byShape.set(shape, []);
    byShape.get(shape)!.push({ page: Math.abs(e), nums, idx });
  }

  const drop = new Set<number>();
  for (const seen of byShape.values()) {
    // On enough pages to be the document's doing, not a coincidence of the text…
    const pages = new Set(seen.map((r) => r.page)).size;
    if (pages < 3 || pages < Math.ceil(pagesWithText * 0.4)) continue;
    // …and one of its numbers keeps step with the page.
    seen.sort((a, b) => a.page - b.page);
    let follows = false;
    for (let k = 0; k < seen[0].nums.length && !follows; k++) {
      let steps = 0;
      let inStep = 0;
      for (let j = 1; j < seen.length; j++) {
        const turned = seen[j].page - seen[j - 1].page;
        if (turned <= 0) continue; // the head and the foot of one page alike
        steps++;
        if (seen[j].nums[k] - seen[j - 1].nums[k] === turned) inStep++;
      }
      follows = steps >= 2 && inStep >= Math.ceil(steps * 0.8);
    }
    if (!follows) continue;
    for (const r of seen) for (const i of r.idx) drop.add(i);
  }
  if (!drop.size) return { lines, dropped: 0 };
  return { lines: lines.filter((_, i) => !drop.has(i)), dropped: drop.size };
}

/**
 * How many readable elements a stored parse holds (pass scripts.parsed_json's
 * `scenes`). Zero means there is nothing to voice, unlock or export — a scan
 * that slipped through before scans were refused, or a parse that never ran.
 */
export function countElements(scenes: unknown): number {
  if (!Array.isArray(scenes)) return 0;
  let n = 0;
  for (const s of scenes) {
    const els = (s as { elements?: unknown } | null)?.elements;
    if (Array.isArray(els)) n += els.length;
  }
  return n;
}

/**
 * Pasted script text → the same lines a PDF page yields.
 *
 * For a writer with no usable PDF: the script lives in Google Docs or Word, or
 * is a Fountain file, or the only PDF is one we can't read. There is no page
 * geometry in pasted text, but where the paste kept its indentation (a "text
 * with layout" export) the leading spaces stand in for it: one space is one
 * tenth of an inch in screenplay Courier, so they convert straight to the
 * x-positions the parser classifies by. Without indentation everything sits
 * at the margin and the parser falls back to reading by shape (a name in
 * capitals on its own line, then what they say).
 *
 * Fountain's markup is taken off, since read aloud it's noise: the title block,
 * [[notes]], boneyard comments, # sections, = synopses, forcing characters and
 * emphasis marks.
 */
export function linesFromText(raw: string): { lines: Line[]; pages: number; inkByPage: number[] } {
  const LEFT = 108; // 1.5" left margin, in points
  const CHAR_W = 7.2; // one character of 12pt Courier
  const TAB = 8;
  const LINES_PER_PAGE = 56;

  let text = raw.replace(/\r\n?/g, "\n").replace(/[\u00a0\u2007\u202f]/g, " ");
  text = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\[\[[\s\S]*?\]\]/g, "");
  let rows = text.split("\n");

  // Fountain title page: "Key: value" lines from the very top to the first blank.
  if (/^\s*(title|credit|author|authors|source|draft date|contact|copyright|notes)\s*:/i.test(rows[0] ?? "")) {
    const end = rows.findIndex((r) => !r.trim());
    rows = end >= 0 ? rows.slice(end + 1) : [];
  }

  const pagesOfLines: Line[][] = [[]];
  const push = (l: Line) => pagesOfLines[pagesOfLines.length - 1].push(l);
  const explicitBreaks = text.includes("\f");
  for (const row of rows) {
    // A form feed is a page break in a text export.
    const parts = row.split("\f");
    parts.forEach((part, i) => {
      if (i > 0) pagesOfLines.push([]);
      const expanded = part.replace(/\t/g, " ".repeat(TAB));
      let body = expanded.trim();
      if (!body) return push({ text: "", x: 0 });
      if (/^#{1,6}\s/.test(body) || /^=(?!=)/.test(body) || /^={3,}$/.test(body)) return; // sections, synopses, page breaks
      const indent = expanded.length - expanded.trimStart().length;
      if (/^>.*<$/.test(body)) body = body.slice(1, -1).trim(); // centred
      else if (body.startsWith(">")) body = body.slice(1).trim(); // forced transition
      if (body.startsWith("@")) body = body.slice(1).trim().toUpperCase(); // forced character
      else if (/^[!~]/.test(body)) body = body.slice(1).trim(); // forced action, lyric
      else if (/^\.(?=[A-Za-z0-9])/.test(body)) body = body.slice(1).trim(); // forced scene heading
      // Emphasis marks around words: **bold**, *italic*, _underline_.
      body = body.replace(/(\*{1,3})(\S(?:.*?\S)?)\1/g, "$2").replace(/(^|\s)_(\S(?:.*?\S)?)_(?=\s|[.,;:!?]|$)/g, "$1$2");
      if (body) push({ text: body, x: LEFT + indent * CHAR_W });
    });
  }

  // No page breaks in the paste: count pages the way a screenplay fills them.
  let pages = pagesOfLines;
  if (!explicitBreaks) {
    const all = pagesOfLines[0];
    pages = [];
    for (let i = 0; i < all.length; i += LINES_PER_PAGE) pages.push(all.slice(i, i + LINES_PER_PAGE));
    if (!pages.length) pages = [[]];
  }
  const lines: Line[] = [];
  const inkByPage: number[] = [];
  for (const pg of pages) {
    for (const l of pg) lines.push(l);
    // A real page break separates blocks. A counted one must not: it falls
    // wherever line 56 happens to be, often between a name and their speech.
    if (explicitBreaks) lines.push({ text: "", x: 0 });
    inkByPage.push(inkChars(pg));
  }
  return { lines, pages: pages.length, inkByPage };
}

// ---- Pasted text without indentation ---------------------------------------
// With no positions to go by, structure has to come from the text itself.
// Three shapes cover what people paste:
//   • blocks separated by blank lines (Fountain, plain-text exports): a line in
//     capitals with text straight under it is a speaker, per the Fountain spec;
//   • one paragraph per line with no blank lines (copied out of Word or Google
//     Docs): a speaker's name, then exactly one paragraph of speech;
//   • "NAME: what they say" on one line (stage and radio scripts, hand-typed).
const TEXT_HEADING_RE = /^(INT\.?\s*\/\s*EXT|EXT\.?\s*\/\s*INT|INT|EXT|EST|I\s*\/\s*E)[.\s]/i;
// Capitals on their own line that are directions, not people.
const TEXT_NOT_A_NAME_RE =
  /^(INT|EXT|FADE|CUT TO|DISSOLVE|SMASH CUT|MATCH CUT|JUMP CUT|THE END|END OF|CONTINUED|MORE|TITLE|SUPER|INSERT|INTERCUT|BACK TO|MONTAGE|SERIES OF|LATER|MOMENTS LATER|CONTINUOUS|MEANWHILE|FLASHBACK|BLACK|OVER BLACK)\b/;
const TEXT_TRANSITION_RE = /^(FADE (IN|OUT|TO)|CUT TO|SMASH CUT|MATCH CUT|JUMP CUT|DISSOLVE TO|BACK TO|THE END)\b|TO:$/;
const INLINE_CUE_RE = /^([A-Z][A-Z0-9 .'’&#-]{1,30}?)(?:\s*\((.{1,24})\))?:\s+(\S.*)$/;
// "WORD: text" lines that are directions or labels, never someone speaking.
const INLINE_NOT_A_NAME_RE =
  /^(NOTE|NOTES|WARNING|TITLE|SUPER|SCENE|ACT|CHAPTER|SETTING|TIME|PLACE|AT RISE|CAST|CHARACTERS|SOUND|MUSIC|LIGHTS|SFX|FX|CUT TO|FADE)\b/;
// The same line with the name written as a name is ("Maeve: …", "Dr. Okafor:
// …", "Old Man 2: …") instead of in capitals: how a script typed in Word or
// Google Docs usually has it. Far more ordinary sentences have this shape than
// have the capitals one ("Remember: he lies."), so it is trusted only on much
// stronger evidence; see classifyPlainText.
const INLINE_CASED_RE =
  /^([A-Z][A-Za-z.'’-]*(?: (?:[A-Z][A-Za-z.'’-]*|#?\d{1,2})){0,2})(?:\s*\((.{1,24})\))?:\s+(\S.*)$/;

/** "MRS. LINDQVIST (V.O.)", "COP 2 ^", "ALEX:" → the name, or null if the line isn't shaped like a cue. */
function textCueName(t: string): string | null {
  const m = t.replace(/\s*\^$/, "").replace(/:$/, "").trim().match(CUE_RE);
  if (!m) return null;
  const name = m[1].trim();
  if (name.length < 2 || !/[A-Z]{2}/.test(name) || /^\d/.test(name) || TEXT_NOT_A_NAME_RE.test(name)) return null;
  return name;
}

/** Classify pasted, unindented text. See the three shapes above. */
export function classifyPlainText(lines: Line[]): ParsedScene[] {
  const rows = lines.map((l) => l.text.trim());
  const filled = rows.filter(Boolean).length;
  // Blank lines between blocks, or one paragraph per line with none?
  const blockStyle = rows.length > 0 && (rows.length - filled) / rows.length > 0.12;
  const blank = (k: number) => k < 0 || k >= rows.length || !rows[k];

  // "NAME: speech" is only trusted once the script shows it's written that
  // way — several such lines, with a name that keeps coming back — so one
  // stray "WARNING: wet floor" in an action line isn't taken for a speaker.
  // Once it is, a name that appears a single time still counts: bit parts.
  const inlineName = (t: string): RegExpMatchArray | null => {
    const m = t.match(INLINE_CUE_RE);
    return m && !TEXT_NOT_A_NAME_RE.test(m[1]) && !INLINE_NOT_A_NAME_RE.test(m[1]) && !TEXT_HEADING_RE.test(t) ? m : null;
  };
  const inlineCounts = new Map<string, number>();
  for (const t of rows) {
    const m = inlineName(t);
    if (m) inlineCounts.set(m[1].trim(), (inlineCounts.get(m[1].trim()) || 0) + 1);
  }
  const inlineStyle =
    [...inlineCounts.values()].reduce((a, b) => a + b, 0) >= 3 && [...inlineCounts.values()].some((n) => n >= 2);

  // "Name: speech" with the name in ordinary case. Trusted only when the page
  // is plainly written that way: at least six such lines, making up at least
  // one line in seven, nearly all of them (four in five) under a name that
  // comes back. A report with a few "Summary: …" lines has none of that.
  const casedName = (t: string): RegExpMatchArray | null => {
    if (inlineName(t)) return null; // in capitals: the rule above has it
    const m = t.match(INLINE_CASED_RE);
    if (!m || m[1].length > 24) return null;
    const upper = m[1].toUpperCase();
    return !TEXT_NOT_A_NAME_RE.test(upper) && !INLINE_NOT_A_NAME_RE.test(upper) && !TEXT_HEADING_RE.test(t) ? m : null;
  };
  const casedCounts = new Map<string, number>();
  for (const t of rows) {
    const m = casedName(t);
    if (m) casedCounts.set(m[1].toUpperCase(), (casedCounts.get(m[1].toUpperCase()) || 0) + 1);
  }
  const casedTotal = [...casedCounts.values()].reduce((a, b) => a + b, 0);
  const casedRecurring = [...casedCounts.values()].filter((n) => n >= 2).reduce((a, b) => a + b, 0);
  const casedStyle = casedTotal >= 6 && casedTotal * 7 >= filled && casedRecurring * 5 >= casedTotal * 4;
  // In a script that writes its names in capitals, the odd "Maeve:" is still Maeve.
  const casedCue = (t: string): RegExpMatchArray | null => {
    const m = casedName(t);
    return m && (casedStyle || (inlineStyle && inlineCounts.has(m[1].toUpperCase()))) ? m : null;
  };

  // Lines broken at the page's width with no blank lines between blocks: text
  // copied out of a PDF viewer. A speech's column is narrow (about 35
  // characters) and action runs to 60, so line length is the only clue to
  // where a speech ends. Best effort; the PDF itself reads better.
  const lengths = rows.filter(Boolean).map((r) => r.length).sort((a, b) => a - b);
  const hardWrapped = !blockStyle && lengths.length >= 30 && lengths[Math.floor(lengths.length * 0.95)] <= 64;
  const SPEECH_WIDTH = 40;

  // Without blank lines a name must recur to count: a single line in capitals
  // could as easily be a sound effect.
  const recurring = new Set<string>();
  if (!blockStyle) {
    const seen = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      const name = rows[i] ? textCueName(rows[i]) : null;
      const next = rows.slice(i + 1).find(Boolean) ?? "";
      if (name && !CUE_EXCLUDE_RE.test(name) && next && !textCueName(next) && !TEXT_HEADING_RE.test(next)) {
        seen.set(name, (seen.get(name) || 0) + 1);
      }
    }
    for (const [name, n] of seen) if (n >= 2) recurring.add(name);
  }

  const scenes: ParsedScene[] = [];
  let current: ParsedScene = { heading: "", scene_index: 0, elements: [] };
  scenes.push(current);
  let speaker: string | null = null;
  let owed = 0; // paragraph style: paragraphs of speech still due to this speaker

  const placed = rowPlacer(lines);
  for (let i = 0; i < rows.length; i++) {
    placed(current, i);
    const t = rows[i];
    if (!t) {
      if (blockStyle) speaker = null; // a blank line ends the speech
      continue;
    }
    if (ARTIFACT_RE.test(t)) continue;

    if (TEXT_HEADING_RE.test(t) && (!speaker || !blockStyle)) {
      current = { heading: t, scene_index: scenes.length, elements: [] };
      scenes.push(current);
      speaker = null;
      owed = 0;
      continue;
    }
    if (TEXT_TRANSITION_RE.test(t) && t === t.toUpperCase() && (!blockStyle || !speaker)) {
      speaker = null;
      owed = 0;
      continue;
    }

    if (inlineStyle || casedStyle) {
      const m = inlineName(t) ?? casedCue(t);
      if (m) {
        // Names are capitals everywhere else in a script: a cast list keyed
        // "MAEVE" and "Maeve" would be two people.
        const name = m[1].trim().toUpperCase();
        current.elements.push({ type: "character", character_name: name, text: name });
        current.elements.push({ type: "dialogue", character_name: name, text: m[3].trim() });
        speaker = blockStyle ? name : null; // wrapped lines under it stay theirs
        owed = 0;
        continue;
      }
    }

    const name = textCueName(t);
    const isCue = !!name && (blockStyle ? blank(i - 1) && !blank(i + 1) : recurring.has(name) && !blank(i + 1));
    if (isCue) {
      speaker = name;
      owed = 1;
      current.elements.push({ type: "character", character_name: name!, text: name! });
      continue;
    }

    if (speaker) {
      if (/^\(.*\)$/.test(t)) {
        current.elements.push({ type: "parenthetical", character_name: speaker, text: t });
        owed = 1; // a direction mid-speech is followed by more speech
        continue;
      }
      if (blockStyle || owed > 0 || (hardWrapped && t.length <= SPEECH_WIDTH)) {
        current.elements.push({ type: "dialogue", character_name: speaker, text: t });
        owed = 0;
        continue;
      }
      speaker = null; // their speech is said; this is something else
    }
    current.elements.push({ type: "action", text: t });
  }
  placed(current, rows.length);
  return scenes;
}

/**
 * A document's lines, joined back into the paragraphs they were typed as: one
 * line out per paragraph, no blank lines, the shape classifyPlainText reads a
 * paste in.
 *
 * A script typed in Word or Google Docs has no screenplay indentation to read
 * by. What it has is paragraphs: "MAEVE: I told you." wrapping onto a second
 * and third line, then a stage direction, then the next speech. In the PDF
 * those are just lines at one margin, so read line by line the first line of a
 * speech is the character's and the rest of it is narration. The space between
 * lines is what still shows where a paragraph ends: lines of one paragraph sit
 * a line's pitch apart (15pt, say), paragraphs a little further (18pt, 25pt,
 * 29pt in the files seen). The first clear step up from the pitch is taken as
 * the break.
 *
 * Also a new paragraph: a line far to the left or right of the one above (a
 * centred name over a speech at the margin), a line that is wholly a
 * (direction), and the top of a page unless the line above the break was left
 * in mid-sentence.
 *
 * Returns null when it has nothing to go by: lines with no spacing recorded (a
 * page reader from before this, a scan, a paste), or a document whose
 * paragraphs are no further apart than its lines.
 */
export function paragraphLines(lines: Line[]): Line[] | null {
  const body = lines.filter((l) => l.text.trim() && !ARTIFACT_RE.test(l.text.trim()));
  const gaps = body.map((l) => l.gap).filter((g): g is number => typeof g === "number" && g >= 6);
  if (body.length < 8 || gaps.length * 2 < body.length) return null;

  // Spacings that are common (at least one line in twenty), smallest first.
  // The smallest is the pitch of ordinary lines; the first one at least 15%
  // larger than its neighbour below is the smallest paragraph break.
  const tally = new Map<number, number>();
  for (const g of gaps) tally.set(Math.round(g), (tally.get(Math.round(g)) ?? 0) + 1);
  const floor = Math.max(4, gaps.length * 0.05);
  const common = [...tally.entries()].filter(([, n]) => n >= floor).map(([g]) => g).sort((a, b) => a - b);
  let breakAt = 0;
  for (let i = 1; i < common.length; i++) {
    if (common[i] >= common[i - 1] * 1.15) {
      breakAt = (common[i] + common[i - 1]) / 2;
      break;
    }
  }
  if (!breakAt) return null;

  const SHIFT = 48; // two thirds of an inch: more than any indent inside a paragraph
  const whole = /^[(\[].*[)\]]$/; // "(She exits.)", "[Lights down.]"
  const opensSpeech = /^[A-Z][A-Za-z0-9 .'’&#-]{0,30}(?:\s*\(.{1,24}\))?:\s+\S/;
  const out: Line[] = [];
  let cur: { text: string; x: number; lastX: number; last: string; page?: number } | null = null;
  let topOfPage = true;
  const close = () => {
    if (cur) {
      const paragraph: Line = { text: cur.text, x: cur.x };
      if (cur.page) PAGE_OF_LINE.set(paragraph, cur.page); // where it starts
      out.push(paragraph);
    }
    cur = null;
  };
  for (const l of lines) {
    const t = l.text.trim();
    if (!t) continue; // separators say nothing the spacing doesn't
    if (typeof l.gap !== "number") topOfPage = true; // a page's first line
    if (ARTIFACT_RE.test(t)) continue; // page numbers, (MORE): not part of any paragraph
    let joins: boolean;
    if (!cur) joins = false;
    else if (whole.test(t) || whole.test(cur.last)) joins = false;
    else if (Math.abs(l.x - cur.lastX) > SHIFT) joins = false;
    else if (topOfPage) joins = !/[.!?…:;"”’')\]]$/.test(cur.last) && !opensSpeech.test(t);
    else joins = (l.gap as number) > 1 && (l.gap as number) <= breakAt;
    if (joins && cur) {
      cur.text = `${cur.text} ${t}`;
      cur.lastX = l.x;
      cur.last = t;
    } else {
      close();
      cur = { text: t, x: l.x, lastX: l.x, last: t, page: PAGE_OF_LINE.get(l) };
    }
    topOfPage = false;
  }
  close();
  return out;
}

/**
 * Whether a document read as its paragraphs is a script, with people speaking
 * in it: at least five speeches, and at least one paragraph in six a speech.
 * Counted on the paragraphs as classified, before runs of narration are joined
 * into blocks: a 186-page manuscript on file has twenty lines shaped like
 * "NAME: speech" among 3,382 paragraphs, and is not a script.
 */
export function readsAsScript(scenes: ParsedScene[]): boolean {
  let speeches = 0;
  let narration = 0;
  for (const scene of scenes) {
    for (const el of scene.elements) {
      if (el.type === "dialogue") speeches++;
      else if (el.type === "action") narration++;
    }
  }
  return speeches >= 5 && speeches * 6 >= speeches + narration;
}

// ---- What comes before the script --------------------------------------------
//
// A title page is not part of a read. A screenplay read by its layout leaves
// its own out by position (classifyGeometric), unless the title sits where a
// character's name would, when it and the lines under it come through. A play,
// or a script typed in Word or Google Docs, has no such positions at all: its
// title, byline, copyright line, notes and cast list were all narration. One
// play's read opened with four and a half minutes of them. Its writer pressed
// Play, was read the title page, and left.
//
// Nothing here guesses. Only a line that is unmistakably front matter counts
// as a sign of it: a byline or a credit for the source, a copyright line,
// contact details or the last line of an address, a draft or registration
// line, the heading of a page of notes, a cast list under its heading. The read starts after the LAST such line, and everything above
// that line goes with it (the title, an address, a paragraph of notes between
// two signs). What follows the last sign stays, whatever it is: a setting,
// an opening stage direction, "ACT ONE". A document with no such line reads
// exactly as it did; so does everything from the first scene heading, and
// from the first speech, in every document.

/** How far down a title page, its notes and a cast list are looked for. */
const FRONT_ROWS = 60;
const FRONT_CHARS = 6000;

// "by", "Written by", "A play by", "Book and lyrics by": the start of a byline.
const BYLINE_LEAD_RE =
  /^(?:(?:(?:written|adapted|devised|created|translated|conceived|composed|directed|edited)(?:\s+(?:and|&)\s+[a-z]+)?|(?:an?\s+)?(?:new\s+)?(?:original\s+)?(?:play|screenplay|teleplay|musical|comedy|drama|farce|tragedy|pilot|film|script|story|adaptation|book(?:\s+(?:and|&)\s+lyrics)?|music(?:\s+(?:and|&)\s+lyrics)?|lyrics|words))\s+)?by\b\s*:?\s*/i;
// What a byline ends with: names, and nothing but names ("Jo Smith & Zoë van der Kowałska").
// A word in capitals or with a capital, or one of the little words names are joined by.
const NAMES_RE = /^\p{Lu}[\p{L}\p{M}\d.'’-]*(?:,?\s+(?:\p{Lu}[\p{L}\p{M}\d.'’-]*|&|\p{Ll}{1,3}|della))*\.?$/u;
const NAME_JOIN_RE = /^(?:&|and|with|\+)$/i;
const COPYRIGHT_RE = /©|\(c\)\s*(?:19|20)\d{2}|\bcopyright\b|\ball rights reserved\b/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const PHONE_RE = /(?:^|[^\d])(?:\+?\d{1,2}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\d)/;
const WEB_RE = /\b(?:https?:\/\/|www\.)\S+/i;
// "First Draft", "Draft 3 – March 2024", "Revised draft: 3/12/24". Not "Draft beer on tap."
const DRAFT_RE =
  /^(?:(?:first|second|third|fourth|fifth|final|revised|working|rehearsal|production|shooting|reading|current|latest|white|blue|pink|yellow|green)\s+)?(?:draft|revision|rewrite|polish)(?:\s*(?:#|no\.?|number)?\s*\d+\b.*|\s*[:–—(-].*|\s+(?:of|dated?)\b.*|,.*)?$/i;
// "WGAw Registered #1234567", "Registration no. 1234567". Not "Maeve registered 3 complaints."
const REGISTRATION_RE = /\bWGA(?:[we]|\s+(?:east|west))?\b|^regist(?:ered|ration)\b.{0,40}\d/i;
// "February 3, 2026 Rehearsal Draft", "3/12/2026 reading script": a dated line that names itself a draft.
const DATED_DRAFT_RE = /\b(?:19|20)\d{2}\b.*\b(?:draft|revision|rewrite|version|script)\s*\.?$/i;
// The last line of a postal address: "Portland, ME 04101", "London SW1A 1AA", "Toronto, ON M5V 2T6".
const POSTCODE_RE =
  /,\s*[A-Z]{2}\.?\s+\d{5}(?:-\d{4})?\s*$|\b[A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2}\s*$|\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\s*$/;
// A credit for the work a script comes from: "Based on the novel by …", "Adapted from “Persuasion”".
// Not "Based on a true story", which is a card in the film itself.
const SOURCE_CREDIT_RE =
  /^(?:based\s+(?:up)?on|adapted\s+from|inspired\s+by|from)\s+(?:(?:the|a|an)\s+(?:[\p{L}'’-]+\s+){0,2}(?:novel|novella|play|book|film|screenplay|memoir|poem|musical|opera|series|characters?|works?|writings?|life|article|comic|short\s+story|graphic\s+novel|radio\s+play)\b|[“"‘'])/iu;
// The heading of a cast list, alone on its line or leading it ("CHARACTERS: …", "Cast (in order of appearance)").
const CAST_HEADING_RE =
  /^(?:the\s+)?(?:characters?|cast|cast\s+of\s+characters|cast\s+list|list\s+of\s+characters|character\s+(?:list|breakdown|descriptions?)|dramatis\s+person(?:ae|æ)|persons\s+of\s+the\s+play|people\s+of\s+the\s+play|players|roles)\s*(?:[:(–—-].*)?$/i;
// The heading of a page that is about the script, not in it. Always the whole line.
const NOTES_HEADING_RE =
  /^(?:(?:an?|the)\s+)?(?:(?:author|playwright|writer|director|composer|translator|editor)(?:['’]s)?\s+|production\s+|casting\s+|staging\s+|performance\s+|program(?:me)?\s+|historical\s+|general\s+)?(?:notes?(?:\s+(?:on|about|for|to)\s+.{1,50})?|production\s+history|performance\s+history|synopsis|logline|acknowledge?ments|dedication|contents|table\s+of\s+contents|running\s+time|doubling|special\s+thanks|foreword|preface|introduction|about\s+the\s+(?:play|author|playwright|writer|show|script|musical))\s*:?$/i;

const isNames = (t: string) => t.length <= 60 && NAMES_RE.test(t) && t.split(/\s+/).length <= 8;

/** "by", or "by" and then names only. Not "By the window." */
function byline(t: string): "names" | "dangling" | null {
  if (t.length > 90) return null;
  const lead = t.match(BYLINE_LEAD_RE);
  if (!lead) return null;
  const rest = t.slice(lead[0].length).trim();
  if (!rest) return "dangling";
  return isNames(rest) ? "names" : null;
}

/** Does the line name, as a word of its own, someone who speaks in the script? */
function namesSomeone(upper: string, speakers: string[]): boolean {
  for (const name of speakers) {
    if (name.length < 3) continue;
    for (let at = upper.indexOf(name); at >= 0; at = upper.indexOf(name, at + 1)) {
      const before = at === 0 ? "" : upper[at - 1];
      const after = upper[at + name.length] ?? "";
      if (!/[A-Z0-9]/.test(before) && !/[A-Z0-9]/.test(after)) return true;
    }
  }
  return false;
}

/**
 * Is this line an entry in a cast list? Either it begins with a name the
 * script speaks under, one the list hasn't had yet, and goes on with anything
 * but a sentence about them ("MAEVE, a nurse", "Maeve Doyle – thirties"; not
 * "MAEVE sits at the table."). Or it is a line in capitals that names someone
 * who speaks ("THE DOYLE SISTERS: MAEVE AND ANN").
 */
function castEntry(t: string, speakers: string[], had: Set<string>): boolean {
  if (t.length > 160) return false;
  const upper = t.toUpperCase();
  for (const name of speakers) {
    if (name.length < 2 || !upper.startsWith(name)) continue;
    const after = t.slice(name.length);
    if (/^[A-Za-z0-9]/.test(after)) continue; // a longer word that starts the same way
    if (/^\s+[a-z]/.test(after)) break; // a sentence about them
    if (had.has(name)) break; // their second line is not another entry
    had.add(name);
    return true;
  }
  const letters = t.replace(/[^A-Za-z]/g, "");
  const capitals = letters.replace(/[^A-Z]/g, "");
  return letters.length >= 3 && capitals.length >= letters.length * 0.8 && namesSomeone(upper, speakers);
}

/**
 * How many lines at the top of a script are front matter: none, unless one of
 * them is unmistakably that (see above); otherwise all of them down to the
 * last such line. Looked for only before the first scene heading and before
 * the first speech, and only so far down. `scenes` holds the classified lines
 * before runs are joined; `speakers` is everyone who speaks, in capitals.
 *
 * `byLayout`: the document was read by its layout, which leaves a title page
 * out by position. One only comes through when its title sat where a
 * character's name would and was taken for one. So there, nothing is looked
 * for unless the opening starts with a name nobody then speaks under; an
 * opening that starts with narration is the film's own, whatever it mentions.
 */
export function frontMatterRows(scenes: ParsedScene[], speakers: string[], byLayout = false): number {
  const opening = scenes[0];
  if (!opening || opening.heading || speakers.length === 0) return 0;
  const els = opening.elements;
  if (byLayout && !(els[0]?.type === "character" && els[1]?.type !== "dialogue" && els[1]?.type !== "parenthetical")) return 0;
  // The script is certainly under way at its first speech.
  let end = els.findIndex(
    (el, i) =>
      el.type === "dialogue" ||
      el.type === "parenthetical" ||
      (el.type === "character" && (els[i + 1]?.type === "dialogue" || els[i + 1]?.type === "parenthetical"))
  );
  if (end < 0) end = els.length;
  let limit = 0;
  for (let chars = 0; limit < end && limit < FRONT_ROWS; limit++) {
    chars += els[limit].text.length;
    if (chars > FRONT_CHARS) break;
  }
  const names = [...speakers].sort((a, b) => b.length - a.length);
  const row = (i: number) => els[i].text.trim();

  let last = -1;
  for (let i = 0; i < limit; i++) {
    const t = row(i);
    const by = byline(t);
    if (by) {
      last = Math.max(last, i);
      if (by === "dangling" && i + 1 < limit && isNames(row(i + 1))) {
        // "Written by" / "Jo Smith" / "&" / "Al Jones", each on its own line.
        let j = i + 1;
        while (j + 2 < limit && NAME_JOIN_RE.test(row(j + 1)) && isNames(row(j + 2))) j += 2;
        last = Math.max(last, j);
      }
    } else if (
      (t.length <= 200 && COPYRIGHT_RE.test(t)) ||
      // Contact details stand alone on a title page; a sentence that mentions a web address is the story's.
      (t.length <= 60 && t.split(/\s+/).length <= 6 && (EMAIL_RE.test(t) || PHONE_RE.test(t) || WEB_RE.test(t))) ||
      (t.length <= 120 && SOURCE_CREDIT_RE.test(t)) ||
      (t.length <= 80 && (DRAFT_RE.test(t) || REGISTRATION_RE.test(t) || NOTES_HEADING_RE.test(t) || POSTCODE_RE.test(t))) ||
      (t.length <= 60 && DATED_DRAFT_RE.test(t))
    ) {
      last = Math.max(last, i);
    } else if (t.length <= 120 && CAST_HEADING_RE.test(t)) {
      // The list under it: entries, with up to two other lines between any two
      // of them (a sub-heading, a note on doubling).
      let endOfList = i;
      const had = new Set<string>();
      for (let j = i + 1, misses = 0; j < limit && misses < 3; j++) {
        if (castEntry(row(j), names, had)) {
          endOfList = j;
          misses = 0;
        } else misses++;
      }
      last = Math.max(last, endOfList);
    }
  }
  return (last >= 0 ? restOfTitlePage(scenes, last, end) : last) + 1;
}

// The rest of a title page. A title page holds more than the lines that give
// it away: the date of the draft, "Shooting Script", a notice at its foot. By
// their wording none of those can be told from a line of the script (a date
// opens many a first scene), so the signs above leave them in, and a read
// that had lost its title and byline still opened "March 3, 2026. Second
// revision. Not for circulation." What can be told is the page: where the
// last sign sits on a page with little on it, on which nobody speaks, the
// script starts on the next page. Then the short lines that follow the sign
// on that page, set in from the margin the way a title page is set, go too.
//
// At the margin, where a script's own first words would stand, only a short
// line that is not a sentence goes (the name, company and street of a contact
// block: "Harbour Pictures", "12 Quay Road").
//
// Left in, as before: a sentence or a paragraph at the margin (an opening
// under the title), a stage direction in brackets, a line that says where the
// script starts or is set ("ACT ONE", "SETTING: …"), anything on a page where
// someone speaks or that runs long, and every document whose pages can't be
// counted (a paste, a scan). The rule stops at the first such line and takes
// nothing after it.
const TITLE_PAGE_CHARS = 600; // all the page holds; a page of script runs to 1,500 and more
const TITLE_PAGE_LINE = 120; // one of its lines
const TITLE_PAGE_INSET = 36; // half an inch in from the margin: centred, or set to the right
const TITLE_PAGE_NAME = 60; // a line of a contact block
const ENDS_A_SENTENCE_RE = /[.!?…]["”’')\]]*$/;
const SCRIPT_STARTS_RE =
  /^(?:act|scene|prologue|epilogue|overture|part|episode|chapter|setting|set|time|place|scene\s*:|at rise|lights up|curtain|fade in|teaser|cold open|int\.|ext\.)(?![a-z])/i;
const WHOLE_DIRECTION_RE = /^[(\[].*[)\]]$/;

function restOfTitlePage(scenes: ParsedScene[], last: number, end: number): number {
  const els = scenes[0].elements;
  const sign = PLACE_OF_ROW.get(els[last]);
  if (!sign) return last;
  // Everything the page holds, and the first row past it.
  let chars = 0;
  for (let i = 0; i <= last; i++) if (PLACE_OF_ROW.get(els[i])?.page === sign.page) chars += els[i].text.length;
  let next = last + 1;
  for (; next < end; next++) {
    const place = PLACE_OF_ROW.get(els[next]);
    if (!place) return last;
    if (place.page !== sign.page) break;
    chars += els[next].text.length;
  }
  // Nobody speaks on it and no scene starts on it: the next row of the read,
  // whether the first speech, more of the opening or the first row under a
  // scene heading, is on a later page.
  let following: SceneElement | undefined = els[next];
  for (let s = 1; !following && s < scenes.length; s++) following = scenes[s].elements[0];
  const after = following ? PLACE_OF_ROW.get(following) : undefined;
  if (!after || after.page <= sign.page || chars > TITLE_PAGE_CHARS) return last;
  // The lines after the sign, as far as they are a title page's.
  let rest = last;
  for (let i = last + 1; i < next; i++) {
    const t = els[i].text.trim();
    const place = PLACE_OF_ROW.get(els[i])!;
    if (t.length > TITLE_PAGE_LINE || SCRIPT_STARTS_RE.test(t) || WHOLE_DIRECTION_RE.test(t)) break;
    if (place.inset < TITLE_PAGE_INSET && (t.length > TITLE_PAGE_NAME || ENDS_A_SENTENCE_RE.test(t))) break;
    rest = i;
  }
  return rest;
}

/** Letters, digits and punctuation on a set of lines — whitespace doesn't count. */
export function inkChars(lines: Line[]): number {
  let n = 0;
  for (const l of lines) n += l.text.replace(/\s+/g, "").length;
  return n;
}

/**
 * Infer the document's indent grid. Standard screenplay format encodes element
 * type in indentation: action at the left margin, dialogue ~1" deeper, cues
 * deeper still. When these three columns are detectable we classify by
 * position (far more reliable than text shape); otherwise return null and the
 * caller falls back to the legacy text-only heuristics.
 */
export function inferIndents(lines: Line[]): IndentGrid | null {
  const buckets = new Map<number, { n: number; cueish: number }>();
  for (const l of lines) {
    const t = l.text.trim();
    if (!t || ARTIFACT_RE.test(t)) continue;
    const x = Math.round(l.x / 4) * 4;
    if (!buckets.has(x)) buckets.set(x, { n: 0, cueish: 0 });
    const b = buckets.get(x)!;
    b.n++;
    if (CUE_RE.test(t) && t.length <= 34 && !CUE_EXCLUDE_RE.test(t)) b.cueish++;
  }
  const sig = [...buckets.entries()].filter(([, b]) => b.n >= 8);
  if (sig.length < 3) return null;
  sig.sort((a, b) => a[0] - b[0]);
  const actionX = sig[0][0];
  const cueCand = sig
    .filter(([x, b]) => x > actionX + 48 && b.cueish / b.n > 0.6)
    .sort((a, b) => b[1].n - a[1].n)[0];
  if (!cueCand) return null;
  const cueX = cueCand[0];
  const diaCand = sig
    .filter(([x]) => x > actionX + 24 && x < cueX - 24)
    .sort((a, b) => b[1].n - a[1].n)[0];
  if (!diaCand) return null;
  return { actionX, dialogueX: diaCand[0], cueX, tol: 14 };
}

// ---- An opening above the first scene heading --------------------------------
// A document read by its layout is taken to start at its first scene heading,
// FADE IN, or name where names stand, and everything above that line is left
// out: that is how a title page goes (classifyGeometric). But a script can open
// on narration with no FADE IN over it ("Rain hammers the empty quay." and then
// "INT. HARBOUR OFFICE - NIGHT"; "Over black, we hear:" and then a voice), and
// that went with the title page. (Dec 2026: seen when a made-up script's PDF
// was set beside its Final Draft file, which kept the opening.)
//
// What tells the two apart is the page and the margin. A title page is a page
// of its own, and what is on it is centred or is a block of short lines (a
// name, a street, a date). A script's opening is on the page its first scene
// heading or first speech is on, at the margin narration is set at, in
// paragraphs that end the way sentences do. So on that page, and no other, the
// read now starts at the first paragraph above that line which is set at the
// margin and ends like a sentence (or on a colon: "Over black, we hear:").
// From there every line is read as it would be anywhere else in the script.
//
// Left out, as before: everything on the pages before (an opening that runs to
// more than a page is kept from the first heading's page only); what stands
// above that paragraph on the page (a title repeated over the script, a name
// and a date in the corner); every line of a page on which no scene starts and
// nobody speaks (a title page whose title sat where a name would); and every
// document whose pages can't be counted (a paste, a scan). What is kept still
// answers to the signs of front matter: see assemble.

/** How a paragraph of a script ends: as a sentence does, or leading in to what follows it. */
const ENDS_A_PARAGRAPH_RE = /[.!?…:]["”’')\]]*$/;
/** A step down the page this much greater than the line pitch is a new paragraph. */
const NEW_PARAGRAPH = 1.15;

/**
 * The distance from one line of a paragraph to the next: the smallest spacing
 * that is common in the document (one line in twenty, as paragraphLines counts
 * it). 0 when no spacing was recorded or none is common.
 */
function linePitch(lines: Line[]): number {
  const tally = new Map<number, number>();
  let n = 0;
  for (const l of lines) {
    if (typeof l.gap !== "number" || l.gap < 6 || !l.text.trim()) continue;
    const g = Math.round(l.gap);
    tally.set(g, (tally.get(g) ?? 0) + 1);
    n++;
  }
  const floor = Math.max(4, n * 0.05);
  const common = [...tally.entries()].filter(([, count]) => count >= floor).map(([g]) => g);
  return common.length ? Math.min(...common) : 0;
}

/**
 * Where the read of a document starts, given the line it was always taken to
 * start at (`start`: its first scene heading, FADE IN or name): that line, or
 * the first line of the script's own opening above it on its page (see above).
 */
function openingStart(lines: Line[], start: number, columnsOf: (l: Line) => IndentGrid): number {
  const page = PAGE_OF_LINE.get(lines[start]);
  const pitch = page ? linePitch(lines) : 0;
  if (!pitch) return start; // no pages or no paragraphs to go by: a paste, a scan
  let top = start;
  while (top > 0 && PAGE_OF_LINE.get(lines[top - 1]) === page) top--;
  const atMargin = (l: Line) => {
    const { actionX, tol } = columnsOf(l);
    return Math.abs(l.x - actionX) <= tol;
  };
  for (let i = top; i < start; i++) {
    const t = lines[i].text.trim();
    if (!t || ARTIFACT_RE.test(t) || !atMargin(lines[i])) continue;
    // The paragraph this line starts: the lines straight under it at the margin.
    let last = i;
    for (let j = i + 1; j < start; j++) {
      const l = lines[j];
      const u = l.text.trim();
      if (!u || ARTIFACT_RE.test(u) || !atMargin(l)) break;
      if (!(typeof l.gap === "number" && l.gap <= pitch * NEW_PARAGRAPH)) break; // space above it: the next paragraph
      last = j;
    }
    if (ENDS_A_PARAGRAPH_RE.test(lines[last].text.trim())) return i;
    i = last; // a title, a block of short lines: not the script's yet
  }
  return start;
}

/**
 * Indent-aware classification (used when the PDF's geometry is clean).
 *
 * `byPage` is given for a document whose layout changes part-way: the columns
 * each page is to be read by, in place of the document's (see columnsByPage).
 */
export function classifyGeometric(lines: Line[], grid: IndentGrid, byPage?: Map<number, IndentGrid>): ParsedScene[] {
  const columnsOf = (l: Line): IndentGrid => (byPage && byPage.get(PAGE_OF_LINE.get(l) ?? 0)) || grid;
  const scenes: ParsedScene[] = [];
  let current: ParsedScene = { heading: "", scene_index: 0, elements: [] };
  scenes.push(current);
  let currentChar: string | null = null;

  // Title page ends at the first real screenplay content — a slugline, FADE
  // IN, or a character cue at the cue indent (cold opens can precede sluglines).
  // Narration above that line, on its page, is the script's too: see openingStart.
  const contentStart = lines.findIndex((l) => {
    const t = l.text.trim();
    if (HEADING_RE.test(t) || /^FADE IN/.test(t)) return true;
    const { cueX, tol } = columnsOf(l);
    return l.x >= cueX - tol && CUE_RE.test(t) && t.length <= 40 && !CUE_EXCLUDE_RE.test(t);
  });
  // The script's own opening above that line, if it has one on that page.
  const readFrom = contentStart > 0 ? openingStart(lines, contentStart, columnsOf) : contentStart;
  let opening = 0; // rows made from the lines above contentStart

  const placed = rowPlacer(lines);
  for (let i = 0; i < lines.length; i++) {
    placed(current, i);
    if (i === contentStart) {
      // From here on, exactly as if the read had started here.
      opening = current.elements.length;
      currentChar = null;
    }
    const raw = lines[i];
    const line = raw.text.trim();
    if (!line) continue;
    if (ARTIFACT_RE.test(line)) continue; // page numbers, (CONTINUED), (MORE)
    if (contentStart >= 0 && i < readFrom) continue; // title page
    const { dialogueX, cueX, tol } = columnsOf(raw);
    const near = (x: number, target: number) => Math.abs(x - target) <= tol;
    // A page number occasionally glues onto the next line's text when a PDF
    // item carries no transform; strip a leading "NN. " header artifact.
    const deglued = line.replace(/^\d{1,3}\.\s+(?=[A-Z"'(])/, "");
    const clean = deglued.length >= 2 ? deglued : line;

    if (HEADING_RE.test(line)) {
      current = { heading: line, scene_index: scenes.length, elements: [] };
      scenes.push(current);
      currentChar = null;
      continue;
    }
    if (TRANSITION_RE.test(line) && !near(raw.x, dialogueX)) {
      currentChar = null;
      continue;
    }

    // Character cue: cue indent + cue shape. No repeat-count requirement —
    // the indent is strong evidence, so one-scene characters register too.
    if (raw.x >= cueX - tol && clean.length <= 40) {
      const m = clean.match(CUE_RE);
      if (m && !CUE_EXCLUDE_RE.test(m[1].trim()) && !/^\d/.test(m[1].trim()) && m[1].trim().length >= 2) {
        currentChar = m[1].trim();
        current.elements.push({ type: "character", character_name: currentChar, text: currentChar });
        continue;
      }
    }
    // Parenthetical: starts with ( at dialogue-or-deeper indent.
    if (clean.startsWith("(") && raw.x > dialogueX - tol && currentChar) {
      current.elements.push({ type: "parenthetical", character_name: currentChar, text: clean });
      continue;
    }
    // Dialogue: dialogue indent with a live speaker. Page breaks don't end the
    // block — artifacts/blanks are skipped, the indent carries the attribution.
    if (near(raw.x, dialogueX) && currentChar) {
      current.elements.push({ type: "dialogue", character_name: currentChar, text: clean });
      continue;
    }
    // Everything else is action; action ends any dialogue block.
    currentChar = null;
    current.elements.push({ type: "action", text: clean });
  }
  placed(current, lines.length);

  // An opening is kept only where the script is plainly under way: on a page
  // with a scene heading, FADE IN or a speech on it. And only as narration: a
  // name among its rows means the lines were not what they were taken for.
  if (opening > 0) {
    const els = scenes[0].elements;
    const page = PAGE_OF_LINE.get(lines[contentStart]);
    const onPage = (l: Line) => PAGE_OF_LINE.get(l) === page;
    const underWay =
      lines.some((l) => onPage(l) && (HEADING_RE.test(l.text.trim()) || /^FADE IN/.test(l.text.trim()))) ||
      els.some((el) => el.type === "dialogue" && PLACE_OF_ROW.get(el)?.page === page);
    if (underWay && els.slice(0, opening).every((el) => el.type === "action")) {
      for (let k = 0; k < opening; k++) OPENING_ROWS.add(els[k]);
    } else els.splice(0, opening);
  }
  return scenes;
}

// ---- Columns that change part-way through a document -------------------------
// One set of columns is worked out for a whole document (inferIndents). A file
// put together from two sources, or typed with tab stops its writer moved along
// the way, has more than one: names four tabs in and speech two tabs in for
// forty pages, then both half an inch further over. Read by the commonest set
// alone, a page laid out the other way has no names and no speech on it, and
// comes out as narration, in blocks of up to 2,500 characters. (Dec 2026: a
// 116-page script whose first 53 pages were set differently from the rest. 355
// of its 861 speeches were read as narration, in the read its writer had just
// paid for.)
//
// So after the usual reading, the pages it found no speech on are looked at
// again, a stretch of them at a time. If a stretch has columns of its own (the
// same test, on its lines alone) and they find speech there, they join the
// sets a page can be read by. Each page is then read by the set that finds the
// most speech on it. The document's own set keeps every page it finds speech
// on unless another finds clearly more there (twice as many lines, and three
// more), and a page nothing is heard on (action only, a title page) is read
// like the page before it.
//
// One kind of stretch is not believed however much its columns find: a list.
// A cast list is often set the way dialogue is, each name over a line or two
// about the character, on a page before the script that nobody speaks on. So
// are captions over a line each. What tells them from a conversation is that
// in a list no name comes twice. Such a page is left out or narrated today,
// and it still is.
//
// A document with one layout has no such stretch and is read exactly as it
// was: for it, nothing here goes further than looking for one. (Of the 65 files
// on record that were read by layout when this was written, four had a stretch
// with columns of its own. In three it was a change of layout, with 661, 64
// and 28 lines of speech to find; in the fourth, 7 lines under names typed a
// little left of where that script puts them. The bar below sits between.)
//
// Not handled: a page that mixes two layouts (it goes to the set that hears
// more of it), and a document the usual reading hears nobody in at all (there
// is no page to start from: its one silent stretch is the whole document, and
// that has the document's own columns).
const STRETCH_SPEECH = 12; // lines of speech a stretch's own columns must find where no other set found one
const LIST_NAMES = 5; // this many names with speech under them in a stretch, and none of them twice: a list
const STRETCH_ROUNDS = 3; // a stretch read by new columns can itself hold pages set a third way
const COLUMN_SETS = 5; // the most sets a document is read by
const COLUMN_TRIES = 12; // and the most it is read through to try one (each try is a pass over every line)

/** What a reading hears on each page, from rows as a classifier left them (before runs are joined). */
interface Heard {
  /** Lines of speech on the page. */
  lines: Map<number, number>;
  /** The name over each speech that starts on the page, in order. */
  names: Map<number, string[]>;
}
function heardByPage(scenes: ParsedScene[]): Heard {
  const lines = new Map<number, number>();
  const names = new Map<number, string[]>();
  for (const scene of scenes) {
    let cue: string | null = null; // a name, until something is said under it
    for (const el of scene.elements) {
      if (el.type === "character") cue = el.text;
      if (el.type !== "dialogue") continue;
      const page = PLACE_OF_ROW.get(el)?.page;
      if (!page) continue;
      lines.set(page, (lines.get(page) ?? 0) + 1);
      if (cue !== null) {
        if (!names.has(page)) names.set(page, []);
        names.get(page)!.push(cue);
        cue = null;
      }
    }
  }
  return { lines, names };
}

/**
 * The columns each page is to be read by, for a document that one set does not
 * serve; null for a document that one set does (see above). `read` is the
 * document as its own columns, `whole`, classified it.
 */
function columnsByPage(lines: Line[], whole: IndentGrid, read: ParsedScene[]): Map<number, IndentGrid> | null {
  const linesOf = new Map<number, Line[]>();
  for (const l of lines) {
    const page = PAGE_OF_LINE.get(l);
    if (!page) continue;
    if (!linesOf.has(page)) linesOf.set(page, []);
    linesOf.get(page)!.push(l);
  }
  const pages = [...linesOf.keys()].sort((a, b) => a - b);
  if (pages.length < 2) return null; // no pages to tell apart: a paste, a scan, a single sheet

  const sets: IndentGrid[] = [whole];
  const heard: Map<number, number>[] = [heardByPage(read).lines];
  // What each set tried finds, page by page: several stretches often share one.
  const tried = new Map<string, Heard>();
  for (let round = 0; round < STRETCH_ROUNDS; round++) {
    // Stretches of pages in a row that no set so far finds speech on.
    const stretches: number[][] = [];
    let stretch: number[] = [];
    for (const page of pages) {
      if (heard.every((h) => !h.get(page))) stretch.push(page);
      else if (stretch.length) {
        stretches.push(stretch);
        stretch = [];
      }
    }
    if (stretch.length) stretches.push(stretch);

    let found = false;
    for (const s of stretches) {
      if (sets.length >= COLUMN_SETS) break;
      const own = inferIndents(s.flatMap((page) => linesOf.get(page)!));
      if (!own || sets.some((g) => g.dialogueX === own.dialogueX && g.cueX === own.cueX)) continue;
      const key = `${own.dialogueX}/${own.cueX}`;
      if (!tried.has(key)) {
        if (tried.size >= COLUMN_TRIES) continue;
        tried.set(key, heardByPage(classifyGeometric(lines, own)));
      }
      const finds = tried.get(key)!;
      let there = 0;
      const names: string[] = [];
      for (const page of s) {
        there += finds.lines.get(page) ?? 0;
        for (const name of finds.names.get(page) ?? []) names.push(name);
      }
      if (there < STRETCH_SPEECH) continue;
      if (names.length >= LIST_NAMES && new Set(names).size === names.length) continue; // a list
      sets.push(own);
      heard.push(finds.lines);
      found = true;
    }
    if (!found) break;
  }
  if (sets.length === 1) return null;

  const byPage = new Map<number, IndentGrid>();
  const waiting: number[] = []; // pages before the first one anything is heard on
  let last: IndentGrid | null = null;
  for (const page of pages) {
    // What the document's own set finds here, and what another has to beat.
    const own = heard[0].get(page) ?? 0;
    let pick: IndentGrid | null = own ? whole : null;
    let most = own ? Math.max(own * 2, own + 3) - 1 : 0;
    for (let k = 1; k < sets.length; k++) {
      const n = heard[k].get(page) ?? 0;
      if (n > most) {
        most = n; // strictly more: between two other sets, the one found first keeps a tie
        pick = sets[k];
      }
    }
    if (!pick) {
      if (last) byPage.set(page, last);
      else waiting.push(page);
      continue;
    }
    last = pick;
    byPage.set(page, pick);
    for (const early of waiting.splice(0)) byPage.set(early, pick);
  }
  return byPage;
}

/** Legacy text-only classification (fallback for PDFs without usable geometry). */
export function classifyLegacy(lines: Line[]): ParsedScene[] {
  const texts = lines.map((l) => l.text);
  const potentialChars = new Map<string, number>();
  for (let i = 0; i < texts.length; i++) {
    const line = texts[i].trim();
    const match = line.match(LEGACY_CUE_RE);
    if (!match) continue;
    const name = match[1].trim();
    if (name.length < 2 || CUE_EXCLUDE_RE.test(name) || /^\d/.test(name)) continue;
    let nextLine = "";
    for (let j = i + 1; j < Math.min(i + 4, texts.length); j++) {
      nextLine = texts[j].trim();
      if (nextLine) break;
    }
    if (nextLine && !/^(INT\.|EXT\.)/.test(nextLine)) {
      potentialChars.set(name, (potentialChars.get(name) || 0) + 1);
    }
  }
  const confirmedChars = new Set<string>();
  for (const [name, count] of potentialChars) {
    if (count >= 2) confirmedChars.add(name);
  }

  const scenes: ParsedScene[] = [];
  let current: ParsedScene = { heading: "", scene_index: 0, elements: [] };
  scenes.push(current);
  let currentChar: string | null = null;
  let inDialogue = false;
  let dialogueCount = 0;

  const placed = rowPlacer(lines);
  for (let i = 0; i < texts.length; i++) {
    placed(current, i);
    const line = texts[i].trim();

    if (HEADING_RE.test(line)) {
      current = { heading: line, scene_index: scenes.length, elements: [] };
      scenes.push(current);
      currentChar = null;
      inDialogue = false;
      continue;
    }
    if (!line) {
      if (inDialogue && dialogueCount > 0) {
        inDialogue = false;
        currentChar = null;
      }
      continue;
    }
    if (ARTIFACT_RE.test(line)) continue; // page numbers etc. — never content
    if (TRANSITION_RE.test(line)) {
      inDialogue = false;
      currentChar = null;
      continue;
    }

    const cue = line.match(LEGACY_CUE_RE);
    if (cue && confirmedChars.has(cue[1].trim())) {
      currentChar = cue[1].trim();
      inDialogue = true;
      dialogueCount = 0;
      current.elements.push({ type: "character", character_name: currentChar, text: currentChar });
      continue;
    }

    if (inDialogue && currentChar) {
      if (line.startsWith("(")) {
        current.elements.push({ type: "parenthetical", character_name: currentChar, text: line });
        continue;
      }
      if (ALL_CAPS_RE.test(line)) {
        inDialogue = false;
        currentChar = null;
        current.elements.push({ type: "action", text: line });
        continue;
      }
      current.elements.push({ type: "dialogue", character_name: currentChar, text: line });
      dialogueCount++;
      continue;
    }

    current.elements.push({ type: "action", text: line });
  }
  placed(current, texts.length);
  return scenes;
}

export interface ParseResult {
  /**
   * "paragraphs": a PDF with no screenplay layout, read as its paragraphs (see parseLines).
   * "marked": a file that says itself what each paragraph is (Final Draft; see fdx.ts).
   */
  mode: "geometric" | "legacy" | "text" | "paragraphs" | "marked";
  /** Lines taken out as running heads or feet before reading (see dropRunningHeads). */
  runningHeads?: number;
  /**
   * Lines left out from before the script starts: a title page, notes, a cast
   * list (see frontMatterRows). `cues` is how many of them had been taken for
   * a character's name. Unset when nothing was left out.
   */
  frontMatter?: { rows: number; cues: number };
  /**
   * Lines of narration kept from above the script's first scene heading, FADE
   * IN or name, which is where a read by layout used to start (see
   * openingStart). Counted as classified, before runs are joined. Unset when
   * there are none.
   */
  opening?: number;
  grid: IndentGrid | null;
  /**
   * Set when the layout changes part-way and the document was read by more
   * than one set of columns (see columnsByPage): each stretch of pages and the
   * columns it was read by. Pages are counted as the reader counts them, the
   * ones with text only. `grid` is still the document's commonest set.
   */
  columns?: { from: number; to: number; dialogueX: number; cueX: number }[];
  scenes: ParsedScene[];
  /** Every speaking character, most lines first. */
  characters: ParsedCharacter[];
  totalElements: number;
  counts: Record<ElementType, number>;
}

/** Classify a whole document's lines into the shape stored in scripts.parsed_json. */
export function parseLines(all: Line[]): ParseResult {
  // Which page each line is on, noted before any line is taken out.
  numberPages(all);
  // What the pages carry that isn't script comes out first.
  const { lines, dropped } = dropRunningHeads(all);
  // Prefer indent-aware classification (standard screenplay format encodes
  // element type in indentation); fall back to text heuristics otherwise.
  const grid = inferIndents(lines);
  const scenes = grid ? classifyGeometric(lines, grid) : classifyLegacy(lines);
  // A layout that changes part-way: which columns each page should be read by.
  // Worked out here, from the rows as classified (assemble joins them up).
  const byPage = grid ? columnsByPage(lines, grid, scenes) : null;
  let result = assemble(grid ? "geometric" : "legacy", grid, scenes);

  // A script that isn't laid out as a screenplay: typed in Word or Google Docs
  // as "MAEVE: I told you." (or "Maeve: …"), or as a play, the name centred
  // over a speech that starts at the margin. Read by position, the first comes
  // out as narration with no characters, and the second as hundreds of names
  // nobody answers to (one 123-page play: 733 names, ten speeches). Only then,
  // with next to nobody speaking, is the document read a second way, as its
  // paragraphs, and that reading kept only if people speak in it. A script
  // that reads as one today is never read differently.
  // (Names counted as the lines were classified: a title that was taken for a
  // name and then left out as front matter still counts here, so that leaving
  // it out never changes which way a document is read.)
  const cues = result.counts.character + (result.frontMatter?.cues ?? 0);
  const silent = result.counts.dialogue < 5 || result.counts.dialogue * 4 < cues;
  if (silent) {
    const paragraphs = paragraphLines(lines);
    if (paragraphs) {
      const scenesByShape = classifyPlainText(paragraphs);
      if (readsAsScript(scenesByShape)) {
        const byShape = assemble("paragraphs", null, scenesByShape);
        if (byShape.counts.dialogue >= result.counts.dialogue * 3) result = byShape;
      }
    }
  }
  // Read by layout, and some stretch of pages has columns of its own: each page
  // by the columns that suit it. Kept only if more is spoken that way. Which
  // way a document is read (above) was settled on the usual reading, so that is
  // never changed by this.
  if (byPage && grid && result.mode === "geometric") {
    const byStretch = assemble("geometric", grid, classifyGeometric(lines, grid, byPage));
    if (byStretch.counts.dialogue > result.counts.dialogue) {
      result = byStretch;
      result.columns = [];
      for (const page of [...byPage.keys()].sort((a, b) => a - b)) {
        const { dialogueX, cueX } = byPage.get(page)!;
        const last = result.columns[result.columns.length - 1];
        if (last && last.to === page - 1 && last.dialogueX === dialogueX && last.cueX === cueX) last.to = page;
        else result.columns.push({ from: page, to: page, dialogueX, cueX });
      }
    }
  }
  if (dropped) result.runningHeads = dropped;
  return result;
}

/**
 * The same, for lines that came from pasted text (linesFromText). A paste that
 * kept its indentation is read by position like a PDF; one that didn't is read
 * by the shapes pasted text actually takes, not by the PDF fallback rules.
 */
export function parseText(lines: Line[]): ParseResult {
  const grid = inferIndents(lines);
  return grid ? assemble("geometric", grid, classifyGeometric(lines, grid)) : assemble("text", null, classifyPlainText(lines));
}

/**
 * The same, for a file that says itself what each of its paragraphs is (a
 * Final Draft document: see fdx.ts, which builds the scenes). Nothing is left
 * to classify; what remains is what every read gets (see assemble).
 */
export function parseMarked(scenes: ParsedScene[]): ParseResult {
  return assemble("marked", null, scenes);
}

/** Everything after classification: who says what, runs joined up, the tallies. */
function assemble(mode: ParseResult["mode"], grid: IndentGrid | null, scenes: ParsedScene[]): ParseResult {

  // Per-character dialogue index (built uniformly from the classified stream).
  const charDialogue: Record<string, { scene_index: number; text: string }[]> = {};
  const charLineCount: Record<string, number> = {};
  for (const scene of scenes) {
    for (const el of scene.elements) {
      if (el.type !== "dialogue" || !el.character_name) continue;
      charLineCount[el.character_name] = (charLineCount[el.character_name] || 0) + 1;
      (charDialogue[el.character_name] ??= []).push({
        scene_index: scene.scene_index,
        text: el.text,
      });
    }
  }

  const speakers = Object.keys(charLineCount).map((name) => name.toUpperCase());
  const byLayout = mode === "geometric";

  // An opening kept from above the line the read used to start at (see
  // openingStart) answers to the same signs as any other. First, what the read
  // started with before is judged exactly as it was: if that turns out to be
  // front matter (a title that sat where a name would), the lines above it
  // were the top of the same title page and go with it. If not, they are the
  // script's from after the last sign of front matter among them (a byline, a
  // contact line), like the opening of a document read any other way.
  let opening = 0;
  if (scenes[0]) while (opening < scenes[0].elements.length && OPENING_ROWS.has(scenes[0].elements[opening])) opening++;
  if (opening > 0) {
    const above = scenes[0].elements.slice(0, opening);
    const from = scenes[0].elements.slice(opening);
    const below = frontMatterRows([{ ...scenes[0], elements: from }, ...scenes.slice(1)], speakers, byLayout);
    const gone = below > 0 ? opening : frontMatterRows([{ ...scenes[0], elements: above }], speakers);
    scenes[0].elements = scenes[0].elements.slice(gone);
    opening -= gone;
  }

  // What comes before the script is left out of it: a title page, a cast list
  // (see frontMatterRows). Done on the lines as classified, before runs are
  // joined, and never past the first speech.
  const front = frontMatterRows(scenes, speakers, byLayout);
  let frontCues = 0;
  if (front > 0) {
    frontCues = scenes[0].elements.slice(0, front).filter((el) => el.type === "character").length;
    scenes[0].elements = scenes[0].elements.slice(front);
  }

  // Merge consecutive same-speaker lines into one chunk so the narrator (and
  // each character) reads a continuous block instead of pausing/hard-cutting
  // on every wrapped line. Capped so a single TTS stays reasonable.
  const MERGE_CAP = 2500;
  for (const scene of scenes) {
    const merged: SceneElement[] = [];
    for (const el of scene.elements) {
      const last = merged[merged.length - 1];
      const sameRun =
        !!last &&
        last.type === el.type &&
        (el.type === "action" ||
          (el.type === "dialogue" && last.character_name === el.character_name));
      if (sameRun && last!.text.length + el.text.length + 1 <= MERGE_CAP) {
        last!.text = `${last!.text} ${el.text}`;
      } else {
        merged.push({ ...el });
      }
    }
    scene.elements = merged;
  }

  const counts: Record<ElementType, number> = { dialogue: 0, action: 0, character: 0, parenthetical: 0 };
  let totalElements = 0;
  for (const s of scenes) {
    for (const el of s.elements) {
      counts[el.type] = (counts[el.type] || 0) + 1;
      totalElements++;
    }
  }

  const characters: ParsedCharacter[] = Object.entries(charLineCount)
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => ({
      name,
      description: "",
      lines: charDialogue[name] || [],
      line_count: count,
    }));

  const result: ParseResult = { mode, grid, scenes, characters, totalElements, counts };
  if (front > 0) result.frontMatter = { rows: front, cues: frontCues };
  if (opening > 0) result.opening = opening;
  return result;
}
