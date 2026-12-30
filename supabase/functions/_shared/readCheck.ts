// What a read holds, and whether it looks as if the script was read properly.
//
// A file can be read into something that plays and is still wrong: the
// dialogue taken for narration (one 135-page script came out with 21 speeches,
// and a third of its text as one stretch nobody speaks in), a manuscript that
// is not a script at all, a PDF whose pages are mostly pictures. Nothing told
// the writer. They found out by listening, after paying.
//
// Nothing here reads the file again, or looks at anything but the read as it
// is stored (scripts.parsed_json) and the page count beside it, so the reader
// that makes a read and the page that shows it reach the same answer.
//
// The limits come from the reads on file (Dec 2026: 87 scripts of five pages
// or more). The ordinary ones hold 3.4 to 24 speeches a page (most of them 5
// to 10), 370 to 2,060 characters a page, and never more than 5,400
// characters of narration between two speeches. The ones known to be wrong:
// 0.1 and 0.2 speeches a page with 49,000 characters nobody speaks in; three
// manuscripts with no speech at all; 183 and 213 characters a page.
//
// THIS FILE IS IN TWO PLACES and must be the same in both, byte for byte (the
// functions can't import from the site, nor the site from them):
//   supabase/functions/_shared/readCheck.ts
//   apps/web/lib/shared/readCheck.ts

export const READ_LIMITS = {
  /** Below this many pages a count per page says little. */
  MIN_PAGES: 5,
  /** Fewer speeches a page than this: most of the dialogue is missing. */
  WRONG_SPEECHES_A_PAGE: 1,
  /** Fewer than this, in a script of DOUBT_MIN_PAGES or more: worth a look. */
  DOUBT_SPEECHES_A_PAGE: 2.5,
  DOUBT_MIN_PAGES: 10,
  /**
   * Few speeches are no sign when they are most of what is read: that is people
   * speaking at length (a monologue, a solo show), not dialogue gone missing.
   * In the reads known to be wrong, dialogue is under a twentieth of the text.
   */
  SPEECH_IS_MOST: 0.5,
  /** Narration with nobody speaking, in characters. A page of nothing but narration holds about 1,500. */
  DOUBT_SILENT_CHARS: 10_000,
  WRONG_SILENT_CHARS: 25_000,
  /** Fewer characters read a page than this: most pages have little on them that could be read. */
  DOUBT_CHARS_A_PAGE: 300,
} as const;

export type ReadSign = "no_speech" | "little_speech" | "silent_stretch" | "little_text";
/**
 * What a read came from. Only a PDF has pages of its own, which can hold less
 * than was read from them (a page that is a picture of its text). A Final
 * Draft file and pasted text have none: their pages are our layout of the text
 * that was read, so how much there is to a page says nothing about them.
 */
export type ReadSource = "pdf" | "fdx" | "text";
/** "wrong": the read is missing most of what is spoken. "doubtful": worth the writer's look. */
export type ReadLevel = "ok" | "doubtful" | "wrong";

export interface ReadFacts {
  /** Pages in the file, when counted. */
  pages: number | null;
  /** Scenes with anything to them (the reader keeps an empty place before the first heading: not one). */
  scenes: number;
  /** People who speak. */
  speakers: number;
  /** Lines of dialogue, as the read holds them. */
  speeches: number;
  /** Blocks of narration. */
  narration: number;
  /** Characters of dialogue, counted as voicing counts them (spaces collapsed, ends trimmed). */
  dialogueChars: number;
  /** Characters read aloud: dialogue and narration. */
  spokenChars: number;
  /** The same, in words (for saying it to a writer: "characters" are people, to them). */
  spokenWords: number;
  /**
   * The longest stretch of narration with nobody speaking: its characters, the
   * scenes it starts and ends in (counted from 1), and, when the pages were
   * counted, about how many pages it comes to and about which pages they are.
   * A read keeps no page numbers, so the pages are worked out from where the
   * stretch lies in the text: near enough to find it by, and said as "around".
   */
  silent: {
    chars: number;
    fromScene: number;
    toScene: number;
    pages: number | null;
    fromPage: number | null;
    toPage: number | null;
  };
}

export interface ReadCheck {
  level: ReadLevel;
  signs: ReadSign[];
  facts: ReadFacts;
}

const tidy = (text: unknown) => (typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "");

/** Counts what a stored read holds. Anything that is not a read counts as an empty one. */
export function readFacts(parsed: unknown, pageCount?: number | null): ReadFacts {
  const pages = typeof pageCount === "number" && Number.isFinite(pageCount) && pageCount >= 1 ? Math.floor(pageCount) : null;
  const scenes = Array.isArray((parsed as { scenes?: unknown } | null | undefined)?.scenes)
    ? ((parsed as { scenes: unknown[] }).scenes)
    : [];
  const names = new Set<string>();
  let speeches = 0;
  let narration = 0;
  let dialogueChars = 0;
  let narrationChars = 0;
  let spokenWords = 0;
  let sceneNo = 0;
  // The stretch being counted, and the longest one so far. `before`: the characters read aloud ahead of it.
  let run = { chars: 0, fromScene: 0, toScene: 0, before: 0 };
  let longest = run;
  for (const scene of scenes) {
    const elements = Array.isArray((scene as { elements?: unknown } | null)?.elements)
      ? ((scene as { elements: unknown[] }).elements)
      : [];
    const heading = (scene as { heading?: unknown } | null)?.heading;
    if (elements.length === 0 && !(typeof heading === "string" && heading.trim())) continue;
    sceneNo++;
    for (const raw of elements) {
      const el = raw as { type?: unknown; text?: unknown; character_name?: unknown } | null;
      if (el?.type === "dialogue") {
        const text = tidy(el.text);
        speeches++;
        dialogueChars += text.length;
        if (text) spokenWords += text.split(" ").length;
        if (typeof el.character_name === "string" && el.character_name.trim()) names.add(el.character_name.trim().toUpperCase());
        run = { chars: 0, fromScene: 0, toScene: 0, before: 0 };
      } else if (el?.type === "action") {
        const text = tidy(el.text);
        const length = text.length;
        narration++;
        if (text) spokenWords += text.split(" ").length;
        if (length > 0) {
          run =
            run.chars > 0
              ? { ...run, chars: run.chars + length, toScene: sceneNo }
              : { chars: length, fromScene: sceneNo, toScene: sceneNo, before: dialogueChars + narrationChars };
          if (run.chars > longest.chars) longest = run;
        }
        narrationChars += length;
      }
      // A name or a direction is not read aloud: it neither adds to a stretch nor ends one.
    }
  }
  const spokenChars = dialogueChars + narrationChars;
  // By its share of what is read: a stretch that holds a third of the text is about a third of the pages.
  const silentPages = pages !== null && spokenChars > 0 ? Math.round((longest.chars / spokenChars) * pages) : null;
  let fromPage: number | null = null;
  let toPage: number | null = null;
  if (pages !== null && silentPages !== null && longest.chars > 0) {
    const span = Math.max(1, silentPages);
    fromPage = Math.max(1, Math.min(Math.floor((longest.before / spokenChars) * pages) + 1, pages - span + 1));
    toPage = Math.min(pages, fromPage + span - 1);
  }
  return {
    pages,
    scenes: sceneNo,
    speakers: names.size,
    speeches,
    narration,
    dialogueChars,
    spokenChars,
    spokenWords,
    silent: {
      chars: longest.chars,
      fromScene: longest.fromScene,
      toScene: longest.toScene,
      pages: silentPages,
      fromPage,
      toPage,
    },
  };
}

/** Whether what a read holds looks like a script read properly, and what says it does not. */
export function judgeRead(facts: ReadFacts, source?: ReadSource | null): { level: ReadLevel; signs: ReadSign[] } {
  const L = READ_LIMITS;
  const signs: ReadSign[] = [];
  let wrong = false;
  // Nothing to read at all is not a doubt about a read: there is none (the page says so its own way).
  if (facts.spokenChars <= 0) return { level: "ok", signs };

  if (facts.speeches === 0) {
    signs.push("no_speech");
    wrong = true;
  } else {
    if (facts.pages !== null && facts.pages >= L.MIN_PAGES && facts.dialogueChars < facts.spokenChars * L.SPEECH_IS_MOST) {
      const aPage = facts.speeches / facts.pages;
      if (aPage < L.WRONG_SPEECHES_A_PAGE) {
        signs.push("little_speech");
        wrong = true;
      } else if (aPage < L.DOUBT_SPEECHES_A_PAGE && facts.pages >= L.DOUBT_MIN_PAGES) {
        signs.push("little_speech");
      }
    }
    if (facts.silent.chars >= L.DOUBT_SILENT_CHARS) {
      signs.push("silent_stretch");
      if (facts.silent.chars >= L.WRONG_SILENT_CHARS) wrong = true;
    }
  }
  const ownPages = source !== "fdx" && source !== "text";
  if (ownPages && facts.pages !== null && facts.pages >= L.MIN_PAGES && facts.spokenChars / facts.pages < L.DOUBT_CHARS_A_PAGE) {
    signs.push("little_text");
  }
  return { level: signs.length === 0 ? "ok" : wrong ? "wrong" : "doubtful", signs };
}

/** The two together: a stored read, its page count and what it came from in; the facts and the verdict out. */
export function checkRead(parsed: unknown, pageCount?: number | null, source?: ReadSource | null): ReadCheck {
  const facts = readFacts(parsed, pageCount);
  return { ...judgeRead(facts, source), facts };
}

const n = (value: number) => value.toLocaleString("en-US");
const many = (value: number, one: string, more: string) => `${n(value)} ${value === 1 ? one : more}`;

/** What was read, in a line: "135 pages · 162 scenes · 4 characters · 21 lines of dialogue". */
export function readSummary(facts: ReadFacts): string {
  const parts: string[] = [];
  if (facts.pages !== null) parts.push(many(facts.pages, "page", "pages"));
  // A play, or a script with no scene headings, is one scene to the reader: not worth saying.
  if (facts.scenes > 1) parts.push(many(facts.scenes, "scene", "scenes"));
  parts.push(many(facts.speakers, "character", "characters"));
  parts.push(many(facts.speeches, "line of dialogue", "lines of dialogue"));
  return parts.join(" · ");
}

/**
 * What the writer is told about a read that looks wrong: a heading and a
 * sentence for each sign. The same words go in the notice to the team, so it
 * says what the writer saw. Empty for a read with no sign against it.
 */
export function readCheckWords(check: ReadCheck): { heading: string; reasons: string[] } {
  const { facts } = check;
  const reasons: string[] = [];
  for (const sign of check.signs) {
    if (sign === "no_speech") {
      reasons.push(
        `Nobody speaks in what we read${facts.pages !== null ? ` of ${facts.pages === 1 ? "this page" : `these ${n(facts.pages)} pages`}` : ""}, so the narrator would read every line.`
      );
    } else if (sign === "little_speech") {
      reasons.push(
        `We found ${many(facts.speeches, "line of dialogue", "lines of dialogue")} in ${n(facts.pages ?? 0)} pages. A screenplay usually has five or more a page.`
      );
    } else if (sign === "silent_stretch") {
      const { silent } = facts;
      if (silent.pages !== null && silent.pages >= 2 && silent.fromPage !== null && silent.toPage !== null) {
        // Where to look, in the writer's own file.
        reasons.push(
          `About ${n(silent.pages)} pages in a row have no dialogue in our read (around pages ${n(silent.fromPage)} to ${n(silent.toPage)}).`
        );
      } else {
        const where =
          facts.scenes > 1
            ? silent.fromScene === silent.toScene
              ? ` (in scene ${n(silent.fromScene)})`
              : ` (scene ${n(silent.fromScene)} to scene ${n(silent.toScene)})`
            : "";
        reasons.push(`A long stretch has no dialogue in our read${where}.`);
      }
    } else if (sign === "little_text") {
      reasons.push(
        `We found very little text: about ${n(Math.round(facts.spokenWords / (facts.pages ?? 1)))} words a page, where a script page usually has 100 or more. A page that is a picture of the text can't be read.`
      );
    }
  }
  if (reasons.length === 0) return { heading: "", reasons };
  // Said as what was found, never as a verdict on the script: a film with nobody speaking in it is a script too.
  return {
    heading: check.signs.includes("no_speech") ? "We found no dialogue in this file" : "This read may be missing part of your script",
    reasons,
  };
}

/** For a log line: counts only, nothing of the script. */
export function readCheckLine(check: ReadCheck): string {
  const f = check.facts;
  return `level=${check.level} signs=${check.signs.join(",") || "none"} pages=${f.pages ?? "?"} scenes=${f.scenes} speakers=${f.speakers} speeches=${f.speeches} narration=${f.narration} spoken_chars=${f.spokenChars} spoken_words=${f.spokenWords} silent_chars=${f.silent.chars}`;
}
