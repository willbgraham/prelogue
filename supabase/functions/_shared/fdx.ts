/**
 * A Final Draft document (.fdx) → the same scenes and lines a PDF of it gives.
 * Pure logic, no I/O and no Deno APIs, like screenplay.ts beside it.
 *
 * A PDF has to be read by where its words sit on the page, and a page can be
 * laid out a hundred ways. A Final Draft file says what every paragraph is: a
 * scene heading, a character, their dialogue. So nothing here is worked out
 * from position or from capitals; a paragraph is what the file calls it. Most
 * writing apps save this format (Final Draft, Fade In, WriterDuet, Highland,
 * Arc Studio, Celtx, Scrivener…), which makes it the way in for a writer
 * whose PDF we read badly.
 *
 * What comes out is what parseLines gives for a PDF of the same script, so
 * that everything after the read (voices, credits, the editor, exports) need
 * not know which kind of file it was:
 *   • a scene heading starts a scene; what comes before the first one sits in
 *     an opening scene with no heading;
 *   • a character's name is kept in capitals, without "(V.O.)" or "(CONT'D)";
 *   • dialogue and parentheticals belong to the name above them, and dialogue
 *     with no name above it is narration, as it is in a PDF;
 *   • transitions ("CUT TO:") are left out, as they are from a PDF;
 *   • two characters speaking at once are read one after the other, left first;
 *   • no line of the read is longer than a PDF's can be (a longer paragraph is
 *     taken in pieces).
 * One thing differs: a speech is one row here however long it is, where a PDF
 * gives a row for each line of it on the page. So the count beside a character
 * is of speeches, and comes out lower than the same script's PDF would give.
 *
 * What is never read: the title page (Final Draft keeps it apart from the
 * script), headers and footers, script notes, scene summaries, alternate
 * lines, the beat board. They sit elsewhere in the file's structure, and only
 * a paragraph that is a direct part of the script's own content is taken.
 * That is why the file is walked as XML and not searched for tags: a note
 * holds paragraphs of its own, and so does a title page. Some of what a writer
 * keeps to themselves does sit among the script's paragraphs, marked as
 * hidden: the outline, and the "Note" and "Summary" paragraphs of Final Draft
 * 13. Those are left out by their kind, with the cast list an app prints under
 * a scene heading.
 *
 * Capitals: a file keeps what was typed, and the capitals of a name or a
 * heading are often only how the app shows it ("edward (v.O.)" is a real
 * character line, shown as EDWARD (V.O.)). So words are put in capitals where
 * the file says they are shown so, and names and headings always.
 *
 * The file is XML, read here by a small scanner of its own: the edge runtime
 * has no XML parser, and this needs none of what a full one brings (it reads
 * no DTD and expands nothing but the five standard entities and numbered
 * characters, so a hostile file has nothing to work with).
 */
import { type ParsedScene, type ParseResult, parseMarked } from "./screenplay.ts";

// ---- The XML, as far as it is needed -----------------------------------------

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  // Not XML's, but an exporter that writes HTML's names means these by them.
  nbsp: " ", ndash: "–", mdash: "—", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
};

/** `&amp;`, `&#8217;`, `&#x2019;` → the characters they stand for. Anything else is left as written. */
export function decodeEntities(s: string): string {
  if (s.indexOf("&") < 0) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{1,8});/g, (whole, body: string) => {
    if (body[0] !== "#") return NAMED[body] ?? whole;
    const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    // A control character has no place in a line of script; a tab or a line end is a space.
    if (code < 0x20) return code === 9 || code === 10 || code === 13 ? " " : "";
    return String.fromCodePoint(code);
  });
}

const ATTR_RES = new Map<string, RegExp>();
/** One attribute of a start tag, from the text between the tag's name and its end. */
function attr(raw: string, name: string): string | null {
  if (!raw) return null;
  let re = ATTR_RES.get(name);
  if (!re) ATTR_RES.set(name, (re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`)));
  const m = re.exec(raw);
  return m ? decodeEntities(m[1] ?? m[2] ?? "") : null;
}

interface Events {
  /** A start tag. Answering false ends the walk there. */
  open(name: string, rawAttrs: string): boolean | void;
  close(name: string): void;
  /** Character data. `literal` for a CDATA section, whose `&` are just `&`. */
  text(chars: string, literal: boolean): void;
}

/**
 * Walk a document's tags and text, in order. Forgiving: a file cut short, a
 * stray "<", a tag never closed all leave a walk that ends, having reported
 * what it could (the caller keeps its own account of what is open).
 */
function scan(xml: string, on: Events): void {
  const n = xml.length;
  let i = 0;
  while (i < n) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      on.text(xml.slice(i), false);
      return;
    }
    if (lt > i) on.text(xml.slice(i, lt), false);
    const next = xml.charCodeAt(lt + 1);
    if (next === 33 /* ! */) {
      if (xml.startsWith("<!--", lt)) {
        const end = xml.indexOf("-->", lt + 4);
        i = end < 0 ? n : end + 3;
      } else if (xml.startsWith("<![CDATA[", lt)) {
        const end = xml.indexOf("]]>", lt + 9);
        on.text(xml.slice(lt + 9, end < 0 ? n : end), true);
        i = end < 0 ? n : end + 3;
      } else {
        // <!DOCTYPE …>, with whatever it declares between [ and ]. Passed over whole.
        let end = lt + 2;
        for (let depth = 0; end < n; end++) {
          const c = xml.charCodeAt(end);
          if (c === 91) depth++;
          else if (c === 93) depth--;
          else if (c === 62 && depth <= 0) break;
        }
        i = end + 1;
      }
      continue;
    }
    if (next === 63 /* ? */) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    const closing = next === 47; /* / */
    const first = xml.charCodeAt(closing ? lt + 2 : lt + 1);
    const startsAName = (first >= 65 && first <= 90) || (first >= 97 && first <= 122) || first === 95 || first === 58 || first > 127;
    if (!startsAName) {
      // "<" that opens no tag ("I <3 you" in a file some tool wrote carelessly): it is a character.
      on.text("<", true);
      i = lt + 1;
      continue;
    }
    // The tag's end: the first ">" outside a quoted value.
    let end = lt + 1;
    for (let quote = 0; end < n; end++) {
      const c = xml.charCodeAt(end);
      if (quote) {
        if (c === quote) quote = 0;
      } else if (c === 34 || c === 39) quote = c;
      else if (c === 62) break;
    }
    if (end >= n) return; // the file stops inside a tag
    i = end + 1;
    if (closing) {
      on.close(xml.slice(lt + 2, end).trim());
      continue;
    }
    const selfClosing = xml.charCodeAt(end - 1) === 47;
    const body = xml.slice(lt + 1, selfClosing ? end - 1 : end);
    let cut = 0;
    while (cut < body.length) {
      const c = body.charCodeAt(cut);
      if (c === 32 || c === 9 || c === 10 || c === 13) break;
      cut++;
    }
    const name = body.slice(0, cut);
    if (on.open(name, body.slice(cut)) === false) return;
    if (selfClosing) on.close(name);
  }
}

/**
 * A file's bytes as text. XML says what it is written in, by its first bytes
 * or in its first line. Final Draft has always written UTF-8; the rest is for
 * whatever another tool may write.
 */
export function decodeXml(bytes: Uint8Array): string {
  const decode = (label: string, from = 0) => new TextDecoder(label).decode(from ? bytes.subarray(from) : bytes);
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode("utf-8", 3);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return decode("utf-16le", 2);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return decode("utf-16be", 2);
  // No mark, but "<?" with a zero byte after each character: UTF-16 all the same.
  if (bytes.length >= 4 && bytes[0] === 0x3c && bytes[1] === 0 && bytes[2] === 0x3f && bytes[3] === 0) return decode("utf-16le");
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0x3c && bytes[2] === 0 && bytes[3] === 0x3f) return decode("utf-16be");
  let head = "";
  for (let k = 0; k < Math.min(bytes.length, 200); k++) head += String.fromCharCode(bytes[k]);
  const named = /^\s*<\?xml[^>]*\sencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1];
  if (named && !/^utf-?8$/i.test(named)) {
    try {
      return decode(named.toLowerCase());
    } catch {
      // A name the runtime doesn't know: read it as UTF-8, which is the likeliest truth.
    }
  }
  return decode("utf-8");
}

// ---- What each paragraph is -------------------------------------------------

// "leave": on the page, but not read out (a transition). "unseen": not on the
// page at all (a writer's outline or note), so it is as if it were not there.
type Role = "heading" | "name" | "speech" | "aside" | "tell" | "leave" | "unseen";

/**
 * What a paragraph is, by the name Final Draft gives its kind. The standard
 * names are English in every file, whatever language the script is in.
 */
function standardRole(kind: string): Role | null {
  switch (kind) {
    case "scene heading":
      return "heading";
    case "character":
      return "name";
    case "dialogue":
    case "lyrics": // sung by whoever is speaking (not Final Draft's own kind; several apps write it)
      return "speech";
    case "parenthetical":
      return "aside";
    case "transition":
    case "cast list": // the names an app prints under a scene heading
    case "image": // a picture set into the script
      return "leave";
    case "summary": // Final Draft 13: what a writer notes among the scenes, never printed
    case "note":
      return "unseen";
    case "":
    case "action":
    case "general":
    case "shot":
    case "new act":
    case "end of act":
    case "sequence":
      return "tell";
  }
  // The outline a writer keeps among the script's paragraphs (Final Draft 12 on).
  if (kind.startsWith("outline")) return "unseen";
  return null;
}

/**
 * A kind a template or a writer added ("Chyron", "Text Message", "Dialogue
 * 2"), in a file that doesn't say what it behaves as: gone by what its name
 * says, and otherwise narrated, since a paragraph left out of a read is a
 * worse fault than one read by the narrator.
 */
function guessRole(kind: string): Role {
  if (/dialog|lyric|singing/.test(kind)) return "speech";
  if (/parenthetical/.test(kind)) return "aside";
  if (/^character\b|\bcharacter( name| cue)?$|speaker/.test(kind)) return "name";
  if (/scene heading|slug ?line/.test(kind)) return "heading";
  if (/transition/.test(kind)) return "leave";
  return "tell";
}

/** What the file says of one kind of paragraph (its ElementSettings). */
interface KindSettings {
  /** Shown in capitals. */
  caps: boolean;
  /** Hidden text: the writer's own, never printed. */
  hidden: boolean;
  /** The standard kind it is laid out as, for one a template added. */
  as: string;
  /** Each one starts a page ("New Act" in a television template). */
  startsPage: boolean;
}
// Shown in capitals by every standard template: used for a file that carries no settings.
const CAPS_BY_DEFAULT = new Set(["scene heading", "character", "transition", "shot"]);

function roleFor(kind: string, says: KindSettings | undefined): Role {
  if (says?.hidden) return "unseen";
  const named = standardRole(kind);
  if (named) return named;
  // What the file lays it out as. "General" and "Action" are what a new kind
  // is given until someone says otherwise, so they tell nothing its name doesn't.
  const as = says?.as ? standardRole(says.as) : null;
  if (as && as !== "tell") return as;
  return guessRole(kind);
}

// As in a pasted script: a line of narration that is only a transition is not read out.
const TRANSITION_RE = /^(FADE (IN|OUT|TO)|CUT TO|SMASH CUT|MATCH CUT|JUMP CUT|HARD CUT|DISSOLVE TO|BACK TO|THE END)\b|TO:$/;
// What an app prints at a page break. Final Draft doesn't store them; a writer
// may have typed them, and an import from an old file brings them along.
// Narrow on purpose: "More." is something a character can say.
const BREAK_MARK_RE = /^\((?:MORE|CONTINUED|CONT['’]D)\)$/i;
const CONTINUED_RE = /^CONTINUED:$/;

/** A character's name as the cast list keys it: capitals, no extension. "Maeve (V.O.) (CONT'D)" → "MAEVE". */
export function fdxName(text: string): string {
  let name = text;
  // Extensions come last, in brackets, and there can be two.
  for (let k = 0; k < 4; k++) {
    const cut = name.replace(/\s*[(（][^()（）]*[)）]\s*$/, "");
    if (cut === name) break;
    name = cut;
  }
  // An extension left open ("MAEVE (V.O." in a file cut off or typed in haste).
  name = name.replace(/\s*\([^()]*$/, "");
  return name.replace(/[:：]\s*$/, "").replace(/\s+/g, " ").trim().toUpperCase();
}

/**
 * The most one line of a read holds. Runs of a PDF's lines are joined up to
 * this (MERGE_CAP in screenplay.ts), so nothing after the read has ever met a
 * longer one; a paragraph that is longer is taken in pieces.
 */
const LONGEST = 2500;
const SENTENCE_END_RE = /[.!?…]["”’')\]]*\s/g;

/** A paragraph in pieces of at most LONGEST characters, each ending where a sentence does if one ends in reach. */
function pieces(text: string): string[] {
  if (text.length <= LONGEST) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > LONGEST) {
    // A piece may end at the space just past the limit.
    const reach = rest.slice(0, LONGEST + 1);
    let cut = -1;
    SENTENCE_END_RE.lastIndex = 0;
    for (let m = SENTENCE_END_RE.exec(reach); m; m = SENTENCE_END_RE.exec(reach)) cut = m.index + m[0].length - 1;
    if (cut <= 0) cut = reach.lastIndexOf(" ");
    if (cut <= 0) {
      // One unbroken run of letters: cut it at the limit.
      out.push(rest.slice(0, LONGEST));
      rest = rest.slice(LONGEST);
      continue;
    }
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut + 1).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

// ---- Pages -------------------------------------------------------------------
// A Final Draft file has no pages in it: the app lays them out when it opens
// the file. The count shown beside a script is worked out the way the app fills
// a page: twelve-point Courier, 54 lines to a page, each kind of paragraph as
// wide as the standard screenplay sets it and as far below the one before.
const PAGE_LINES = 54;
const WIDTH: Record<Role, number> = { heading: 60, tell: 60, name: 36, speech: 35, aside: 24, leave: 20, unseen: 60 };
const SPACE_ABOVE: Record<Role, number> = { heading: 2, tell: 1, name: 1, speech: 0, aside: 0, leave: 1, unseen: 0 };

/** How many lines a paragraph fills at a width, breaking between words. */
function linesAt(text: string, width: number): number {
  if (text.length <= width) return 1;
  let lines = 1;
  let used = 0;
  for (const word of text.split(" ")) {
    const need = used ? used + 1 + word.length : word.length;
    if (need <= width) used = need;
    else {
      // A word longer than the line runs on to the next ones.
      lines += used ? 1 : 0;
      lines += Math.floor((word.length - 1) / width);
      used = ((word.length - 1) % width) + 1;
    }
  }
  return lines;
}

// ---- The read ----------------------------------------------------------------

export type FdxRead =
  | {
      ok: true;
      parsed: ParseResult;
      /** Pages, counted as above (or as the file itself numbers its scenes, when it does). */
      pages: number;
      /** Characters of script text read, spaces apart. */
      chars: number;
      /** Paragraphs of the script's own content, by the kind the file gives them (for the report). */
      kinds: Record<string, number>;
      /** How many of them were left out of the read (transitions, outline, notes, cast lists, empty ones). */
      left: number;
    }
  | {
      ok: false;
      /** "not_fdx": not a Final Draft document at all. "empty": one with no script in it. "too_long": more than any script holds. */
      why: "not_fdx" | "empty" | "too_long";
      detail: string;
    };

/** Fewer characters than this is not a script (the same floor a PDF's text has to clear). */
const LEAST_CHARS = 200;
/** The most paragraphs taken from one file: a 400-page script has about 12,000. */
const MOST_PARAGRAPHS = 60_000;
/** The most kinds of paragraph tallied for the report. */
const MOST_KINDS = 60;
/** How deep a file's elements may sit inside one another before the walk stops: a real one goes a dozen deep. */
const DEEPEST = 200;
const SPACES_RE = /[\s\u00a0\u2007\u202f\u2028\u2029]+/g;

export function readFdx(xml: string): FdxRead {
  // ---- 1. The walk: every paragraph of the script, and what the file says of each kind.
  // `open` is every element we are inside, outermost first. A paragraph of the
  // script is a Paragraph directly inside the document's own Content, or
  // directly inside the DualDialogue such a paragraph holds; its words are in
  // the Text elements directly inside it, a line break typed inside one being
  // a line end in the file. What each kind of paragraph is shown as stands
  // later in the file than the script does, so nothing is decided on the way.
  interface Raw {
    type: string;
    parts: string[];
    depth: number;
    /** Starts a page: as the paragraph itself says, or null where it leaves that to its kind. */
    startsPage: boolean | null;
    /** The page the file puts a scene heading on, or 0. */
    scenePage: number;
  }
  const raws: Raw[] = [];
  const settings = new Map<string, KindSettings>();
  const open: string[] = [];
  let root: string | null = null;
  let reading: Raw | null = null;
  let textDepth = -1; // how deep the Text being read sits, or -1
  let runCaps = false; // the run being read is shown in capitals
  let runHidden = false; // …or is not shown at all
  let setting: KindSettings | null = null; // the ElementSettings we are inside
  let sawContent = false;
  let tooMany = false;

  const finish = () => {
    if (!reading) return;
    if (raws.length >= MOST_PARAGRAPHS) tooMany = true;
    else raws.push(reading);
    reading = null;
    textDepth = -1;
  };

  scan(xml, {
    open(name, raw) {
      if (root === null) root = name;
      // Anything else than a Final Draft document needs no reading; nor does one made to exhaust the walk.
      if (root !== "FinalDraft" || open.length >= DEEPEST) return false;
      open.push(name);
      const depth = open.length;
      if (depth === 2) {
        if (name === "Content") sawContent = true;
        else if (name === "ElementSettings") {
          const kind = (attr(raw, "Type") ?? "").trim().toLowerCase();
          setting = { caps: false, hidden: false, as: "", startsPage: false };
          if (kind && settings.size < MOST_KINDS * 4) settings.set(kind, setting);
        }
        return;
      }
      if (setting) {
        if (depth !== 3) return;
        if (name === "FontSpec") {
          const style = attr(raw, "Style") ?? "";
          setting.caps = /AllCaps/i.test(style);
          setting.hidden = /HiddenText/i.test(style);
        } else if (name === "ParagraphSpec") setting.startsPage = /^yes$/i.test((attr(raw, "StartsNewPage") ?? "").trim());
        else if (name === "Behavior") setting.as = (attr(raw, "PaginateAs") ?? "").trim().toLowerCase();
        return;
      }
      if (name === "Paragraph" && open[1] === "Content") {
        const inScript = depth === 3;
        const inDual = depth === 5 && open[2] === "Paragraph" && open[3] === "DualDialogue";
        if (inScript || inDual) {
          const starts = attr(raw, "StartsNewPage");
          reading = { type: attr(raw, "Type") ?? "", parts: [], depth, startsPage: starts === null ? null : /^yes$/i.test(starts.trim()), scenePage: 0 };
          textDepth = -1;
        }
        return;
      }
      if (!reading) return;
      if (name === "DualDialogue" && depth === reading.depth + 1 && reading.depth === 3) {
        // The paragraph that holds two speakers side by side has no words of its own.
        reading = null;
        textDepth = -1;
      } else if (name === "Text" && depth === reading.depth + 1) {
        textDepth = depth;
        const style = attr(raw, "Style") ?? "";
        runCaps = /AllCaps/i.test(style);
        runHidden = /HiddenText/i.test(style);
      } else if (name === "SceneProperties" && depth === reading.depth + 1) {
        const page = parseInt(attr(raw, "Page") ?? "", 10);
        if (Number.isFinite(page) && page > 0 && page < 10_000) reading.scenePage = page;
      }
    },
    close(name) {
      // Close what this tag closes, and anything left open inside it. A closing
      // tag for something that isn't open is ignored.
      const at = open.lastIndexOf(name);
      if (at < 0) return;
      while (open.length > at) {
        const depth = open.length;
        const leaving = open.pop()!;
        if (depth === textDepth) textDepth = -1;
        if (depth === 2) setting = null;
        if (reading && depth === reading.depth && leaving === "Paragraph") finish();
      }
    },
    text(chars, literal) {
      if (!reading || textDepth !== open.length || runHidden) return;
      const t = literal ? chars : decodeEntities(chars);
      reading.parts.push(runCaps ? t.toUpperCase() : t);
    },
  });
  finish(); // a file cut off inside its last paragraph

  if (root !== "FinalDraft") {
    return { ok: false, why: "not_fdx", detail: root ? `the document is a <${String(root).slice(0, 40)}>, not a Final Draft script` : "no XML in the file" };
  }
  if (!sawContent || raws.length === 0) return { ok: false, why: "empty", detail: sawContent ? "no paragraphs in its content" : "it has no script content" };
  if (tooMany) return { ok: false, why: "too_long", detail: `more than ${MOST_PARAGRAPHS} paragraphs` };

  // ---- 2. What each paragraph is, and its words as the page shows them.
  interface Item {
    role: Role;
    text: string;
    startsPage: boolean;
    scenePage: number;
  }
  const items: Item[] = [];
  // Keyed by names the file chose, so it has no prototype for one of them to land on.
  const kinds: Record<string, number> = Object.create(null);
  let kindsSeen = 0;
  let left = 0;
  for (const p of raws) {
    const label = p.type.trim().slice(0, 40) || "(none)";
    if (label in kinds || kindsSeen < MOST_KINDS) {
      if (!(label in kinds)) kindsSeen++;
      kinds[label] = (kinds[label] ?? 0) + 1;
    }
    let text = p.parts.join("").replace(SPACES_RE, " ").trim();
    const kind = p.type.trim().toLowerCase();
    const says = settings.get(kind);
    const role = roleFor(kind, says);
    if (!text || role === "unseen") {
      left++;
      continue;
    }
    // A file keeps what was typed; the capitals of a name, a heading or a shot are how its kind is shown.
    if (says ? says.caps : CAPS_BY_DEFAULT.has(kind)) text = text.toUpperCase();
    // "(MORE)" typed by hand sits in the middle of a speech and must not end it.
    if (BREAK_MARK_RE.test(text) || CONTINUED_RE.test(text)) {
      left++;
      continue;
    }
    items.push({ role, text, startsPage: p.startsPage ?? says?.startsPage ?? false, scenePage: p.scenePage });
  }

  // ---- 3. The read.
  const scenes: ParsedScene[] = [];
  let current: ParsedScene = { heading: "", scene_index: 0, elements: [] };
  scenes.push(current);
  let speaker: string | null = null;
  let chars = 0;
  // For the page count.
  let lineNo = 0; // lines laid out so far
  let lastScenePage = 0; // the page the file gives the last scene heading, if it gives one
  let lineAtLastScene = 0;
  let pagesAsNumbered = true; // the file's scene pages only ever climb

  for (let i = 0; i < items.length; i++) {
    const { text, startsPage, scenePage } = items[i];
    let role = items[i].role;
    let name = "";
    if (role === "name") {
      name = fdxName(text);
      if (!name) {
        // Only an extension: it names nobody, and whoever was speaking still is.
        left++;
        continue;
      }
      // A name nobody then speaks under is a line the writer centred that way
      // ("SUPER: TEN YEARS ON"). Narrated, where a name alone would be dropped.
      const next = items[i + 1]?.role;
      if (next !== "speech" && next !== "aside") role = "tell";
    }
    // A line of narration that is only a transition is not read out, as in a pasted script.
    if (role === "tell" && text.length <= 40 && text === text.toUpperCase() && TRANSITION_RE.test(text)) role = "leave";

    // Where on its page it falls (see PAGE_LINES).
    if (startsPage && lineNo % PAGE_LINES) lineNo += PAGE_LINES - (lineNo % PAGE_LINES);
    lineNo += (lineNo % PAGE_LINES ? SPACE_ABOVE[role] : 0) + linesAt(text, WIDTH[role]);
    if (role === "heading" && scenePage > 0) {
      if (scenePage < lastScenePage) pagesAsNumbered = false;
      lastScenePage = scenePage;
      lineAtLastScene = lineNo;
    }

    switch (role) {
      case "leave":
        left++;
        speaker = null; // a transition ends a speech, as it does on the page
        continue;
      case "heading":
        current = { heading: text.toUpperCase(), scene_index: scenes.length, elements: [] };
        scenes.push(current);
        speaker = null;
        break;
      case "name":
        speaker = name;
        current.elements.push({ type: "character", character_name: name, text: name });
        break;
      case "aside":
        // Under a name it is a direction to the actor; anywhere else it is narration.
        if (speaker) current.elements.push({ type: "parenthetical", character_name: speaker, text: /^[(（]/.test(text) ? text : `(${text})` });
        else current.elements.push({ type: "action", text });
        break;
      case "speech":
        // Under a name it is theirs; with no name above it, it is narration, as on the page.
        for (const piece of pieces(text)) {
          if (speaker) current.elements.push({ type: "dialogue", character_name: speaker, text: piece });
          else current.elements.push({ type: "action", text: piece });
        }
        break;
      case "tell":
        speaker = null;
        for (const piece of pieces(text)) current.elements.push({ type: "action", text: piece });
        break;
    }
    chars += text.length;
  }

  const parsed = parseMarked(scenes);
  if (chars < LEAST_CHARS || parsed.totalElements === 0) {
    return { ok: false, why: "empty", detail: `${raws.length} paragraphs, ${chars} characters of script in them` };
  }

  // Pages: laid out as above. Where the file numbers the page each scene starts
  // on (Final Draft does, as it last laid the script out, and that knows the
  // writer's own margins and spacing), the last of those and what follows it is
  // the better count. It is believed unless it is far from anything the script
  // could fill: some apps write page 1 on every scene.
  const laidOut = Math.max(1, Math.ceil(lineNo / PAGE_LINES));
  let pages = laidOut;
  if (lastScenePage > 0 && pagesAsNumbered) {
    const numbered = lastScenePage + Math.floor(Math.max(0, lineNo - lineAtLastScene) / PAGE_LINES);
    if (numbered >= laidOut * 0.6 && numbered <= laidOut * 2.5 + 1) pages = numbered;
  }
  return { ok: true, parsed, pages, chars, kinds, left };
}
