"use client";

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getBrowserClient } from "@/lib/supabase/client";
import {
  HELP_EMAIL,
  pasteProblem,
  replaceScriptSource,
  scriptFileProblem,
  type ScriptSourceKind,
} from "@/lib/parseScript";
import { useScriptFileAccept } from "@/lib/useScriptFileAccept";
import { useReadAccepted } from "@/lib/readAccepted";
import { PasteScriptBox } from "@/components/PasteScriptBox";
import { readCheckWords, readSummary, type ReadCheck } from "@/lib/shared/readCheck";

/**
 * Shown to a script's writer above their read: what was read (pages, scenes,
 * characters, lines of dialogue), and, when the read looks wrong, what makes
 * it look so and the ways out, before anything is unlocked or voiced.
 *
 * A read could have lines and still be wrong (the dialogue taken for
 * narration, pages that are pictures), and nothing said so: one writer paid to
 * unlock the same script twice before finding out by listening. The check is
 * lib/shared/readCheck.ts; the page works it out from the stored read and
 * hands it here.
 *
 * It never stands in the way. A script with hardly anyone speaking in it is a
 * script too: "This read is right" puts the note away (lib/readAccepted.ts).
 *
 * The way out is a different file for the same script (its Final Draft file, a
 * fresh PDF, or the text pasted in), offered only while nothing is built on
 * the read: an unlocked script, or one with lines directed, music made for its
 * scenes or actors' reads recorded, is swapped by hand, because a new read
 * moves what those hang on.
 */
export function ReadCheckNotice({
  scriptId,
  check,
  source,
  canReplace,
  onChanged,
}: {
  scriptId: string;
  check: ReadCheck;
  /** What the read came from: the advice depends on it. */
  source: ScriptSourceKind | null;
  /** Nothing is built on this read yet, so a different file can take its place here. */
  canReplace: boolean;
  /** For a page that holds the read in its own state: called once a new read is in. */
  onChanged?: () => void;
}) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const accept = useScriptFileAccept();
  const [accepted, setAccepted] = useReadAccepted(scriptId, check);
  const [asked, setAsked] = useState(false);
  const [working, setWorking] = useState<null | "file" | "paste">(null);
  const [status, setStatus] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasted, setPasted] = useState("");
  const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null);
  // A new read is in: the page is fetching it. Busy until it has.
  const [refreshing, startRefresh] = useTransition();
  const [swapped, setSwapped] = useState<null | "file" | "paste">(null);
  const busy = working !== null || refreshing;

  const words = readCheckWords(check);
  const doubted = check.level !== "ok";
  const showNote = doubted && !accepted;
  const open = showNote || asked;

  async function put(sourceGiven: File | string, how: "file" | "paste") {
    setMessage(null);
    setSwapped(null);
    setWorking(how);
    const slow = window.setTimeout(
      () => setStatus("Still reading. Long scripts take a little longer…"),
      9000
    );
    try {
      const outcome = await replaceScriptSource(getBrowserClient(), scriptId, sourceGiven, setStatus);
      if (outcome.ok) {
        setPasteOpen(false);
        setPasted("");
        setAsked(false);
        setSwapped(how);
        onChanged?.();
        startRefresh(() => router.refresh());
      } else if (outcome.reading) {
        // A scan: being read in the background. What is here stays until it arrives.
        setMessage({
          text: `${outcome.message} Until then, the read here is the one from your earlier file.`,
          bad: false,
        });
      } else {
        setMessage({ text: `${outcome.message} Your script is as it was.`, bad: true });
      }
    } catch (e) {
      setMessage({
        text:
          (e as { message?: string } | null)?.message ||
          (how === "paste" ? "Saving the text failed. Please try again." : "The upload failed. Please try again."),
        bad: true,
      });
    } finally {
      window.clearTimeout(slow);
      setWorking(null);
      setStatus("");
    }
  }

  function pick(file: File) {
    const problem = scriptFileProblem(file);
    if (problem) {
      setMessage({ text: problem, bad: true });
      return;
    }
    void put(file, "file");
  }

  function submitPasted() {
    const problem = pasteProblem(pasted);
    if (problem) {
      setMessage({ text: problem, bad: true });
      return;
    }
    void put(pasted, "paste");
  }

  const summary = (
    <>
      <span className="font-medium text-taupe">What we read:</span> {readSummary(check.facts)}.
    </>
  );

  // Which file to try instead, by what this read came from.
  const lead =
    source === "fdx"
      ? "A fresh copy of the file may read better."
      : source === "text"
        ? "A file from your writing app usually reads better."
        : "A different file usually reads better.";
  const advice =
    source === "fdx"
      ? "Check the file is the script itself, saved from your writing app, and upload it again. A PDF exported from the same app works too, or you can paste the text."
      : source === "text"
        ? "A Final Draft file (.fdx) or a PDF exported from your screenwriting app reads best. Or paste it again with each character's name in CAPITALS on its own line and their words underneath."
        : "A Final Draft file (.fdx) reads best, because it says itself who speaks: Final Draft saves one, and Fade In, WriterDuet and Highland can export one. Next best is a PDF exported fresh from your screenwriting app (not a scan, and not one printed from Word or Google Docs). Or paste the text.";

  return (
    <section
      aria-label="What we read from your file"
      data-read-check={check.level}
      className={
        showNote
          ? `mb-4 rounded-xl border p-5 ${check.level === "wrong" ? "border-brick/40 bg-brick/5" : "border-tan bg-ivory"}`
          : "mb-3"
      }
    >
      {showNote ? (
        <>
          <h2 className="font-slab text-lg">{words.heading}</h2>
          <ul className="mt-2 space-y-1 text-sm text-ink/90">
            {words.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-muted">{summary}</p>
          <p className="mt-3 text-sm leading-relaxed text-taupe">
            If that is how your script is, carry on: nothing is wrong. If your script has more in it
            than that, this file didn&rsquo;t read properly, and it is worth putting right before you{" "}
            {canReplace ? "unlock or voice anything" : "voice any more of it"}.
          </p>
        </>
      ) : (
        <p className="text-sm text-muted">
          {summary}{" "}
          {!asked && (
            <button
              type="button"
              onClick={() => setAsked(true)}
              className="underline decoration-tan underline-offset-4 hover:text-brick"
            >
              Not what you expected?
            </button>
          )}
        </p>
      )}

      {swapped && !refreshing && !working && (
        <p role="status" className="mt-3 rounded-lg bg-forest/10 px-3 py-2 text-sm text-forest">
          Read again from {swapped === "paste" ? "the text you pasted" : "your new file"}. The figures here
          are the new ones.
        </p>
      )}

      {open && (
        <div className={showNote ? "mt-3" : "mt-3 rounded-xl border border-tan bg-ivory p-4"}>
          {!showNote && doubted && (
            <ul className="mb-2 space-y-1 text-sm text-ink/90">
              {words.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
          {canReplace ? (
            <>
              <p className="text-sm leading-relaxed text-taupe">
                <span className="font-medium text-ink">{lead}</span> {advice}
              </p>

              {message && (
                <p
                  role={message.bad ? "alert" : "status"}
                  className={`mt-3 rounded-lg px-3 py-2 text-sm ${message.bad ? "bg-brick/10 text-brick" : "bg-elevated text-taupe"}`}
                >
                  {message.text}
                </p>
              )}

              <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3">
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  disabled={busy}
                  className="rounded-lg bg-brick px-5 py-2.5 font-medium text-white disabled:opacity-60"
                >
                  {working === "file" || (refreshing && !pasteOpen)
                    ? status || "Loading your read…"
                    : "Upload a different file"}
                </button>
                {!pasteOpen && (
                  <button
                    type="button"
                    onClick={() => setPasteOpen(true)}
                    disabled={busy}
                    className="text-sm font-medium text-taupe underline decoration-tan underline-offset-4 hover:text-brick disabled:opacity-60"
                  >
                    Paste the script text instead
                  </button>
                )}
                {showNote ? (
                  <button
                    type="button"
                    onClick={() => setAccepted(true)}
                    disabled={busy}
                    className="text-sm font-medium text-taupe underline decoration-tan underline-offset-4 hover:text-brick disabled:opacity-60"
                  >
                    This read is right
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setAsked(false);
                      setPasteOpen(false);
                      setMessage(null);
                    }}
                    disabled={busy}
                    className="text-sm text-taupe hover:text-ink disabled:opacity-60"
                  >
                    Close
                  </button>
                )}
                <input
                  ref={fileRef}
                  type="file"
                  accept={accept}
                  className="hidden"
                  aria-label="A different file for this script"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = ""; // let the same file be picked twice
                    if (f) pick(f);
                  }}
                />
              </div>

              {pasteOpen && (
                <div className="mt-4">
                  <PasteScriptBox value={pasted} onChange={setPasted} disabled={busy} />
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={submitPasted}
                      disabled={busy}
                      className="rounded-lg bg-brick px-5 py-2.5 font-medium text-white disabled:opacity-60"
                    >
                      {working === "paste" ? status || "Working…" : "Use this text"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPasteOpen(false)}
                      disabled={busy}
                      className="text-sm text-taupe hover:text-ink disabled:opacity-60"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              <p className="mt-4 text-xs leading-relaxed text-muted">
                The new file takes this one&rsquo;s place in the same script: your title, details and
                voices stay as they are, and any lines you changed by hand are read afresh from the new
                file. A line or two out of place? Those are quicker to fix in{" "}
                <Link href={`/studio/${scriptId}/lines`} className="text-brick hover:underline">
                  Edit lines
                </Link>
                . Stuck? Email{" "}
                <a href={`mailto:${HELP_EMAIL}`} className="text-brick hover:underline">
                  {HELP_EMAIL}
                </a>{" "}
                and we&rsquo;ll help.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm leading-relaxed text-taupe">
                <span className="font-medium text-ink">A different file can take this one&rsquo;s place,</span>{" "}
                but this script already has work built on its read (an unlock, lines you directed,
                scene music or actors&rsquo; reads). So that none of that is lost, we swap the file by
                hand: email{" "}
                <a href={`mailto:${HELP_EMAIL}`} className="text-brick hover:underline">
                  {HELP_EMAIL}
                </a>{" "}
                with the new file, or just tell us what looks wrong. A line or two out of place is
                quicker to fix in{" "}
                <Link href={`/studio/${scriptId}/lines`} className="text-brick hover:underline">
                  Edit lines
                </Link>
                .
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-3">
                {showNote ? (
                  <button
                    type="button"
                    onClick={() => setAccepted(true)}
                    className="text-sm font-medium text-taupe underline decoration-tan underline-offset-4 hover:text-brick"
                  >
                    This read is right
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setAsked(false)}
                    className="text-sm text-taupe hover:text-ink"
                  >
                    Close
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
