"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { getBrowserClient } from "@/lib/supabase/client";
import { deleteScript } from "@/lib/deleteScript";
import { GENRES } from "@/lib/constants";
import { useRoles } from "@/lib/useRoles";
import { ScriptDetailsForm, type ScriptDetailsValues } from "@/components/ScriptDetailsForm";
import {
  parseScript,
  pasteProblem,
  scriptFileProblem,
  uploadScriptFile,
  uploadScriptText,
} from "@/lib/parseScript";
import { useScriptFileAccept } from "@/lib/useScriptFileAccept";
import { PasteScriptBox } from "@/components/PasteScriptBox";

const input =
  "w-full rounded-lg border border-tan bg-elevated px-4 py-3 outline-none focus:border-brick";
const label = "text-xs font-medium uppercase tracking-wide text-muted";

export default function UploadPage() {
  const router = useRouter();
  const { userId, loading: rolesLoading, has, addRole } = useRoles();
  const [title, setTitle] = useState("");
  const [genre, setGenre] = useState<string>(GENRES[6]); // Drama
  const [logline, setLogline] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const accept = useScriptFileAccept();
  // No file we can read to hand? The script can be pasted in as text instead.
  const [pasting, setPasting] = useState(false);
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [details, setDetails] = useState<ScriptDetailsValues>({});
  // The form is long and the writer is looking at the button at the bottom, so
  // the reason an upload failed goes there, and is brought into view. (It used
  // to appear at the top, off screen: the button just went back to normal.)
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [error]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pasting) {
      const problem = pasteProblem(pasted);
      if (problem) {
        setError(problem);
        return;
      }
    } else if (!file) {
      setError("Choose your screenplay: a PDF or a Final Draft file (.fdx).");
      return;
    } else {
      // Not a script file, or too large to be one: said now, before anything is sent.
      const problem = scriptFileProblem(file);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    const supabase = getBrowserClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      setError("Please sign in first.");
      setBusy(false);
      return;
    }
    try {
      let path: string;
      if (pasting) {
        setStatus("Saving your script…");
        path = await uploadScriptText(supabase, user.id, pasted);
      } else {
        setStatus("Uploading your script…");
        path = await uploadScriptFile(supabase, user.id, file!);
      }

      setStatus("Saving script…");
      // Generate the id client-side so we don't need INSERT…RETURNING — a
      // read-after-insert would re-run the private-view-guard SELECT policy
      // against the not-yet-visible new row and fail.
      const scriptId = crypto.randomUUID();
      const { error: insErr } = await supabase.from("scripts").insert({
        id: scriptId,
        writer_id: user.id,
        title: title.trim(),
        genre,
        logline: logline.trim(),
        file_url: path,
        status: "open",
        // Tool first: every upload starts private. Publishing is an explicit
        // choice the writer makes later from the script's Sharing panel.
        visibility: "private",
        submission_deadline: "2099-12-31",
        // The required rights checkbox below gates submit; record when it was
        // affirmed (same column the mobile flow writes).
        rights_acknowledged_at: new Date().toISOString(),
        ...(details.cover_image_url ? { cover_image_url: details.cover_image_url } : {}),
        ...(details.synopsis?.trim() ? { synopsis: details.synopsis.trim() } : {}),
        ...(details.more_details?.trim() ? { more_details: details.more_details.trim() } : {}),
        ...(details.format ? { format: details.format } : {}),
        ...(details.age_rating ? { age_rating: details.age_rating } : {}),
        ...(details.listing_status ? { listing_status: details.listing_status } : {}),
        ...(details.copyright_reg_number?.trim()
          ? { copyright_reg_number: details.copyright_reg_number.trim() }
          : {}),
      });
      if (insErr) throw insErr;

      setStatus("Reading the screenplay…");
      // Long scripts are read in several passes; say so rather than look stuck.
      const slow = window.setTimeout(
        () => setStatus("Still reading. Long scripts take a little longer…"),
        7000
      );
      const outcome = await parseScript(supabase, scriptId, { discardIfUnreadable: true }).finally(
        () => window.clearTimeout(slow)
      );
      if (!outcome.ok) {
        if (outcome.reading) {
          // A scan, being read in the background. Their script page shows the
          // progress and they'll get an email; nothing here to fix.
          router.push(`/script/${scriptId}`);
          return;
        }
        if (outcome.ours) {
          // Our failure, their file is fine and already saved. Send them to the
          // script, where "Try again" re-reads it — staying here would invite
          // a second upload and a duplicate script.
          router.push(`/script/${scriptId}`);
          return;
        }
        // Their file can't be read (a scan, a password…). Say exactly why, and
        // leave nothing behind: an unreadable script in the studio is a dead
        // end that someone once unlocked and tried to export.
        if (!outcome.discarded) await deleteScript(supabase, scriptId);
        throw new Error(outcome.message);
      }

      router.push(`/script/${scriptId}`);
    } catch (e) {
      setBusy(false);
      setStatus("");
      // Supabase Storage/Postgrest errors aren't `Error` instances — pull the
      // message off whatever shape we got so the real reason shows.
      const msg =
        (e as { message?: string; error?: string } | null)?.message ||
        (e as { error?: string } | null)?.error ||
        "Upload failed — please try again.";
      setError(msg);
    }
  }

  if (userId && !rolesLoading && !has("writer")) {
    return (
      <main className="mx-auto w-full max-w-xl px-6 py-16 text-center">
        <h1 className="font-slab text-3xl">Upload a screenplay</h1>
        <p className="mt-3 text-taupe">
          Publishing scripts is for writers — add the Writer role to your profile to upload a screenplay.
        </p>
        <button
          onClick={() => addRole("writer")}
          className="mt-5 rounded-lg bg-brick px-5 py-2.5 font-medium text-white"
        >
          Become a writer
        </button>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-xl px-6 py-10">
      <Link href="/studio" className="text-sm text-taupe hover:text-ink">
        ← Studio
      </Link>
      <h1 className="mt-4 font-slab text-3xl">Upload a screenplay</h1>
      <p className="mt-2 text-taupe">
        We&rsquo;ll parse it into scenes and characters so it can be performed as a table read.
      </p>

      <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-4">
        <label className="flex flex-col gap-1">
          <span className={label}>Title</span>
          <input required value={title} onChange={(e) => setTitle(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Genre</span>
          <select value={genre} onChange={(e) => setGenre(e.target.value)} className={input}>
            {GENRES.map((g) => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Logline</span>
          <textarea
            required
            rows={2}
            value={logline}
            onChange={(e) => setLogline(e.target.value)}
            className={input}
          />
        </label>
        <div className="mt-1 border-t border-tan pt-5">
          <div className="text-sm font-medium">
            Listing details <span className="font-normal text-muted">(optional — you can edit these anytime)</span>
          </div>
          <p className="mt-1 text-xs text-muted">
            A poster, synopsis, and status help your script stand out in Discover.
          </p>
        </div>
        {userId && (
          <ScriptDetailsForm
            userId={userId}
            values={details}
            onChange={(patch) => setDetails((v) => ({ ...v, ...patch }))}
          />
        )}

        {pasting ? (
          <div className="flex flex-col gap-1">
            <span className={label}>Script text</span>
            <PasteScriptBox value={pasted} onChange={setPasted} disabled={busy} />
          </div>
        ) : (
          <label className="flex flex-col gap-1">
            <span className={label}>Screenplay file</span>
            <input
              type="file"
              accept={accept}
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setError(null);
              }}
              className="text-sm text-taupe file:mr-3 file:rounded-lg file:border file:border-tan file:bg-elevated file:px-4 file:py-2 file:text-sm"
            />
            <span className="text-xs text-muted">
              A PDF or a Final Draft file (.fdx), saved from your writing app.
            </span>
          </label>
        )}
        {!pasting && (
          <ul className="-mt-2 list-disc space-y-1 pl-5 text-xs leading-relaxed text-muted">
            <li>
              <span className="font-medium text-taupe">A Final Draft file (.fdx) reads best</span>: it
              says itself who speaks. Final Draft saves one, and Fade In, WriterDuet and Highland can
              export one.
            </li>
            <li>
              A PDF reads well when it is exported from a screenwriting app. A scan (pictures of the
              pages) takes about five minutes and can get words wrong.
            </li>
            <li>
              Written in Word or Google Docs? Pasting the text usually reads better than a PDF of it.
            </li>
            <li>
              Afterwards we show what we read (pages, characters, lines of dialogue), so you can check
              it before you unlock anything.
            </li>
          </ul>
        )}
        <button
          type="button"
          onClick={() => {
            setPasting((p) => !p);
            setError(null);
          }}
          disabled={busy}
          className="self-start text-sm text-taupe underline decoration-tan underline-offset-4 hover:text-brick disabled:opacity-60"
        >
          {pasting ? "Upload a file instead" : "No PDF or Final Draft file? Paste the script text instead"}
        </button>
        <label className="flex items-start gap-2 text-sm text-taupe">
          <input type="checkbox" required className="mt-1 accent-brick" />
          <span>
            I own this screenplay or have the rights to upload it and have it performed here.
          </span>
        </label>
        {error && (
          <p
            ref={errorRef}
            role="alert"
            className="rounded-lg bg-brick/10 px-3 py-2 text-sm leading-relaxed text-brick"
          >
            {error}
          </p>
        )}
        <button
          disabled={busy}
          className="w-full rounded-lg bg-brick px-4 py-3 font-medium text-white disabled:opacity-60"
        >
          {busy ? status || "Working…" : pasting ? "Save & read the script" : "Upload & parse"}
        </button>
        <p className="text-center text-xs leading-relaxed text-muted">
          Your upload is <span className="font-medium text-taupe">private</span> — only you can see
          it until you choose to share. You keep all rights, and you can delete it anytime.
        </p>
      </form>
    </main>
  );
}
