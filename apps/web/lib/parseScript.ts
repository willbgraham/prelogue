import type { SupabaseClient } from "@supabase/supabase-js";

/** Largest file the scripts bucket accepts. */
export const MAX_SCRIPT_BYTES = 50 * 1024 * 1024;
/**
 * Largest Final Draft file we read. One is a few hundred kilobytes; with
 * pictures set into it, a few megabytes. KEEP IN STEP with MAX_FDX_BYTES in
 * supabase/functions/parse-script/index.ts, which refuses a larger one.
 */
export const MAX_FDX_BYTES = 12 * 1024 * 1024;

export const HELP_EMAIL = "hello@prelogue.studio";

export type ParseFailure = {
  ok: false;
  code: string;
  /** Plain-English reason, ready to show the writer. */
  message: string;
  /** True when the failure is on our side: the writer's file is fine. */
  ours: boolean;
  /** True when the server already removed the unusable upload. */
  discarded: boolean;
  /**
   * True when the PDF is a scan and is being read in the background: not a
   * failure to report, a wait. The writer is emailed when it's ready.
   */
  reading?: boolean;
};
export type ParseOutcome =
  | { ok: true; pages: number | null; imagePages: number }
  | ParseFailure;

// What a writer can fix themselves, by failure code. KEEP IN STEP with FAILS in
// supabase/functions/parse-script/index.ts — the codes are the contract; the
// wording here is the site's (it can say more than the function's fallback).
const FIXABLE: Record<string, string> = {
  scanned_pdf: `This PDF is a scan: pictures of the pages, with no text in it for the voices to read. Open the script in the app you wrote it in (Final Draft, Fade In, WriterDuet, Highland and so on), export it as a PDF or save it as a Final Draft file (.fdx), and upload that. If a scan is all you have, email ${HELP_EMAIL} and we'll help.`,
  password_protected:
    "This PDF is password-protected, so we can't open it. Save a copy without the password and upload that.",
  not_a_pdf:
    "That file isn't a PDF we can open. Export your script as a PDF from your writing app, or save it as a Final Draft file (.fdx), and try again.",
  too_long: `That file is longer than 400 pages, which is more than we can read as one script. If it really is one script, email ${HELP_EMAIL} and we'll sort it out.`,
  empty_script:
    "We opened the PDF but couldn't find any script text in it. Check it's the right file, then export it again from your writing app, as a PDF or as a Final Draft file (.fdx).",
  empty_text:
    "We couldn't find a script in that text. Paste the whole script, with each character's name in capitals on its own line and what they say underneath.",
  not_fdx:
    "That file isn't a Final Draft document we can open. In your writing app, save or export the script as Final Draft (.fdx), or export a PDF, and upload that.",
  empty_fdx:
    "We opened the Final Draft file but couldn't find a script in it. Check it's the right file, or export the script as a PDF from your writing app and upload that.",
};

const READING =
  "This PDF is a scan, so we're reading the pages with text recognition. It usually takes about five minutes. We'll email you when your script is ready.";

const OUR_SIDE =
  "Something went wrong on our side while reading this file. Your file is fine, and we've been alerted. Please try again in a few minutes.";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Ask the server to read a stored screenplay (a PDF, a Final Draft document
 * or pasted text) into scenes and lines.
 *
 * Two kinds of failure, and they need different handling:
 *   • the file (a scan, a password, not a script): told plainly, once — trying
 *     again can't help, a different file can;
 *   • us (a crashed worker, a dropped connection): retried here, quietly,
 *     because the writer did nothing wrong and a second go usually works.
 *
 * `discardIfUnreadable` asks the server to remove an upload that turned out to
 * be unusable, so it doesn't sit in the studio as a script that never plays.
 * Use it only for a brand-new upload.
 */
export async function parseScript(
  supabase: SupabaseClient,
  scriptId: string,
  opts: { discardIfUnreadable?: boolean } = {}
): Promise<ParseOutcome> {
  const ATTEMPTS = 3;
  let last: ParseFailure = {
    ok: false,
    code: "unreachable",
    message: OUR_SIDE,
    ours: true,
    discarded: false,
  };

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    let d: Record<string, unknown> | null = null;
    let transportFailed = false;
    try {
      const { data, error } = await supabase.functions.invoke("parse-script", {
        body: {
          script_id: scriptId,
          ...(opts.discardIfUnreadable ? { discard_if_unreadable: true } : {}),
        },
      });
      transportFailed = !!error;
      d = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
    } catch {
      transportFailed = true;
    }

    if (!transportFailed && d?.success === true) {
      // A server from before scans were refused reports a scan as a success
      // with nothing in it. Never treat that as a script.
      if (d.elements === 0) {
        return {
          ok: false,
          code: "scanned_pdf",
          message: FIXABLE.scanned_pdf,
          ours: false,
          discarded: false,
        };
      }
      return {
        ok: true,
        pages: typeof d.pages === "number" ? d.pages : null,
        imagePages: typeof d.image_pages === "number" ? d.image_pages : 0,
      };
    }

    const code = typeof d?.error === "string" ? d.error : "unreachable";
    if (code === "scanned_pdf" && d?.ocr === "reading") {
      return { ok: false, code, message: READING, ours: false, discarded: false, reading: true };
    }
    if (FIXABLE[code]) {
      return {
        ok: false,
        code,
        message: FIXABLE[code],
        ours: false,
        discarded: d?.discarded === true,
      };
    }

    last = { ok: false, code, message: OUR_SIDE, ours: true, discarded: false };
    if (attempt < ATTEMPTS) await wait(1500 * attempt);
  }
  return last;
}

export type ScanState = "reading" | "failed" | "done" | "none";

/** Is a scanned upload being read right now? Never throws; "none" if unknown. */
export async function scanStatus(supabase: SupabaseClient, scriptId: string): Promise<ScanState> {
  try {
    const { data, error } = await supabase.functions.invoke("parse-script", {
      body: { script_id: scriptId, action: "status" },
    });
    const state = (data as { ocr?: string } | null)?.ocr;
    if (error) return "none";
    return state === "reading" || state === "failed" || state === "done" ? state : "none";
  } catch {
    return "none";
  }
}

// ---- A script file ----------------------------------------------------------
// A PDF, or a Final Draft document (.fdx). Which one is told by the file's
// name: no browser knows what a .fdx is, so it arrives with no type at all.

export type ScriptFileKind = "pdf" | "fdx";

/** What the file picker is asked to show on a computer (see useScriptFileAccept). */
export const SCRIPT_FILE_ACCEPT = ".pdf,.fdx,application/pdf";

/** Which kind of script file this is, or null if it is neither. */
export function scriptFileKind(file: { name: string; type: string }): ScriptFileKind | null {
  const name = file.name.trim().toLowerCase();
  if (name.endsWith(".fdx")) return "fdx";
  if (name.endsWith(".pdf") || file.type === "application/pdf") return "pdf";
  return null;
}

const WRONG_KIND =
  "We read a PDF or a Final Draft file (.fdx). Open the script in your writing app, export it as one of those, and upload that. Or paste the script text instead.";
// The files a writer is likeliest to pick instead, each with what to do about it.
const WRONG_KINDS: Record<string, string> = {
  fdr: "That's a file from Final Draft 7 or earlier (.fdr), which we can't open. Open it in Final Draft and save it as a .fdx, or export a PDF, and upload that.",
  fdxt: "That's a Final Draft template (.fdxt), not a script. Open the script itself in Final Draft, save it as a .fdx, and upload that.",
  fountain: "We read a PDF or a Final Draft file (.fdx) here. For a Fountain file, open it, copy everything, and paste the script text in instead.",
  txt: "We read a PDF or a Final Draft file (.fdx) here. For a text file, open it, copy everything, and paste the script text in instead.",
};

/**
 * Why this file can't be uploaded, or null if it can. Said before anything is
 * sent, so a wrong pick costs the writer nothing.
 */
export function scriptFileProblem(file: { name: string; type: string; size: number }): string | null {
  const kind = scriptFileKind(file);
  if (!kind) {
    const ext = /\.([a-z0-9]{1,10})$/i.exec(file.name.trim())?.[1]?.toLowerCase() ?? "";
    return WRONG_KINDS[ext] ?? WRONG_KIND;
  }
  if (kind === "fdx" && file.size > MAX_FDX_BYTES) {
    return `That Final Draft file is larger than ${megabytes(MAX_FDX_BYTES)}, which is more than a script comes to. One that large usually has pictures set into it. Export the script as a PDF from your writing app and upload that instead.`;
  }
  if (file.size > MAX_SCRIPT_BYTES) {
    // A text PDF of a feature is a megabyte or two; one this size is nearly
    // always a scan, which the voices can't read anyway.
    return `That file is ${megabytes(file.size)} and the limit is ${megabytes(MAX_SCRIPT_BYTES)}. PDFs that large are usually scans. Export a PDF from your writing app, or save the script as a Final Draft file (.fdx), and upload that instead.`;
  }
  return null;
}

/**
 * Store a picked script file; resolves with its storage path. Throws on
 * failure. The path's ending is what tells the server how to read it.
 */
export async function uploadScriptFile(
  supabase: SupabaseClient,
  userId: string,
  file: File
): Promise<string> {
  const kind = scriptFileKind(file) ?? "pdf";
  const path = `${userId}/${Date.now()}.${kind}`;
  const type = kind === "fdx" ? "application/xml" : "application/pdf";
  // A picked file is stored under the type the browser gave it, and a .fdx is
  // given none, so it is said here. (`contentType` alone is not enough: for a
  // file, the storage client sends the file's own type.)
  const body = file.type === type ? file : file.slice(0, file.size, type);
  const { error } = await supabase.storage.from("scripts").upload(path, body, { contentType: type });
  if (error) throw error;
  return path;
}

// ---- Pasted script text -----------------------------------------------------
// The fallback for a writer with no file we can read: the script lives in
// Google Docs or Word, is a Fountain file, or the only PDF is a scan. The text
// is stored as a .txt beside where a file would go, so everything downstream
// (reading it again, replacing it, deleting it) works the same way.

/** Shorter than this isn't a script; it's a slip of the paste. */
export const MIN_PASTE_CHARS = 200;
/** A long feature is about 200,000 characters. */
export const MAX_PASTE_CHARS = 900_000;

/** Why this text can't be used, or null if it can. */
export function pasteProblem(text: string): string | null {
  const length = text.trim().length;
  if (length === 0) return "Paste your script into the box first.";
  if (length < MIN_PASTE_CHARS) return "That's only a few lines. Paste the whole script.";
  if (length > MAX_PASTE_CHARS) {
    return "That's more text than one script. Paste one script at a time (up to about 400 pages).";
  }
  return null;
}

/** Store pasted script text; resolves with its storage path. Throws on failure. */
export async function uploadScriptText(
  supabase: SupabaseClient,
  userId: string,
  text: string
): Promise<string> {
  const path = `${userId}/${Date.now()}.txt`;
  const { error } = await supabase.storage
    .from("scripts")
    .upload(path, new Blob([text], { type: "text/plain;charset=utf-8" }), {
      contentType: "text/plain;charset=utf-8",
    });
  if (error) throw error;
  return path;
}

// ---- A different file for a script that has a read ---------------------------
// A read can have lines and still be wrong (see lib/shared/readCheck.ts). The
// way out is a different file for the same script: its Final Draft file, a
// fresh PDF, or the text pasted in.

/** Which kind of source a script's stored file is, by its path's ending. */
export type ScriptSourceKind = "pdf" | "fdx" | "text";
export function scriptSourceKind(fileUrl: string | null | undefined): ScriptSourceKind | null {
  const path = (fileUrl ?? "").split("?")[0].toLowerCase();
  if (path.endsWith(".fdx")) return "fdx";
  if (path.endsWith(".txt") || path.endsWith(".fountain")) return "text";
  if (path.endsWith(".pdf")) return "pdf";
  return null;
}

/**
 * Put a different file (a picked one, or pasted text) behind a script and read
 * it into the same script: the title, details and voices stay. Throws when the
 * file can't be stored; resolves with the read's outcome otherwise.
 *
 * If the new file can't be read, the script goes back to the file it had, so
 * the read on the page and the file behind it never disagree. A scan is the
 * exception: it is being read in the background, and what comes of it takes
 * the read's place when it arrives.
 */
export async function replaceScriptSource(
  supabase: SupabaseClient,
  scriptId: string,
  source: File | string,
  onStep?: (status: string) => void
): Promise<ParseOutcome> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("Please sign in first.");
  const { data: before, error: readErr } = await supabase
    .from("scripts")
    .select("file_url")
    .eq("id", scriptId)
    .single();
  const hadFile = (before as { file_url?: string | null } | null)?.file_url;
  if (readErr || !hadFile) throw new Error("We couldn't open this script just now. Reload the page and try again.");

  onStep?.(typeof source === "string" ? "Saving your script…" : "Uploading your script…");
  const path =
    typeof source === "string"
      ? await uploadScriptText(supabase, user.id, source)
      : await uploadScriptFile(supabase, user.id, source);
  const { error: updErr } = await supabase.from("scripts").update({ file_url: path }).eq("id", scriptId);
  if (updErr) throw updErr;

  onStep?.("Reading the screenplay…");
  const outcome = await parseScript(supabase, scriptId);
  if (!outcome.ok && !outcome.reading) {
    await supabase.from("scripts").update({ file_url: hadFile }).eq("id", scriptId);
  }
  return outcome;
}

/** "36 MB" */
export function megabytes(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}
