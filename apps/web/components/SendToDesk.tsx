"use client";

import { useRef, useState, type FormEvent } from "react";
import { getBrowserClient } from "@/lib/supabase/client";
import { canReceiveMail, suggestEmail } from "@/lib/emailTypo";
import { readSource } from "@/lib/arrival";

/**
 * "On your phone? Email yourself the link."
 *
 * An advert is seen on a phone. The visitor plays the demo there, and the
 * next thing the page asks for is a screenplay, which is a file on their
 * computer. This is the way on from there: one email with the link, to open
 * where the script is. The link carries the tags of this visit, so a sign-up
 * made later at a desk is still known to have come from the advert
 * (lib/arrival.ts; supabase/functions/send-upload-link).
 *
 * Shown on small screens only, and only to someone who is not signed in: the
 * page it sits on knows which, and says so, so the box is in the page as it
 * arrives and nothing moves to make room for it.
 *
 * `collapsed` shows one line that opens into the box when pressed. That is
 * for the top of the home page, where the visitor has not yet heard anything
 * and the first thing to offer them is the demo. Under the table read, where
 * they have, the box is open.
 */
type Phase = "idle" | "sending" | "sent";

const MESSAGES: Record<string, string> = {
  bad_address:
    "That email address looks incomplete: the part after the @ needs an ending, such as .com. Check it and try again.",
  busy: "We can't send that just now. When you're at your computer, open prelogue.studio there.",
  not_sent: "That didn't send. Check the address and try again.",
};

export function SendToDesk({
  signedIn,
  collapsed = false,
  className = "",
}: {
  signedIn: boolean;
  collapsed?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(!collapsed);
  const [email, setEmail] = useState("");
  const [website, setWebsite] = useState(""); // never filled in by a person: see the function
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState("");
  const busy = useRef(false);

  async function send(address: string) {
    if (busy.current) return;
    if (!canReceiveMail(address)) {
      setError(MESSAGES.bad_address);
      return;
    }
    busy.current = true;
    setEmail(address); // the box shows the address the email goes to, whichever of the two was chosen
    setPhase("sending");
    setError(null);
    setSuggestion(null);
    let src: unknown = null;
    try {
      src = readSource(window.localStorage);
    } catch {
      src = null;
    }
    let outcome: { ok?: boolean; error?: string } | null = null;
    try {
      const { data } = await getBrowserClient().functions.invoke("send-upload-link", {
        body: { email: address, src, page: window.location.pathname, website },
      });
      outcome = data as { ok?: boolean; error?: string } | null;
    } catch {
      outcome = null;
    }
    busy.current = false;
    if (outcome?.ok) {
      setSentTo(address);
      setPhase("sent");
      return;
    }
    setPhase("idle");
    setError(MESSAGES[outcome?.error ?? "not_sent"] ?? MESSAGES.not_sent);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    const typed = email.trim();
    if (!canReceiveMail(typed)) {
      setError(MESSAGES.bad_address);
      return;
    }
    const meant = suggestEmail(typed);
    if (meant && meant !== typed && suggestion === null) {
      setError(null);
      setSuggestion(meant);
      return;
    }
    void send(typed);
  }

  if (signedIn) return null;

  if (!open) {
    return (
      <div className={`text-left md:hidden ${className}`} data-send-to-desk="closed">
        <button
          type="button"
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="py-3 text-sm text-taupe underline decoration-tan underline-offset-4 hover:text-ink"
        >
          On your phone? Email yourself the link
        </button>
      </div>
    );
  }

  return (
    <div className={`rounded-xl border border-tan bg-ivory p-4 text-left md:hidden ${className}`} data-send-to-desk>
      {phase === "sent" ? (
        <div role="status">
          <p className="text-sm text-ink">
            <span className="font-medium">Sent to </span>
            <strong className="break-words">{sentTo}</strong>
            <span className="font-medium">.</span> Open it on your computer: it has the link to upload your script.
          </p>
          <p className="mt-2 text-xs text-muted">
            Not there in a minute or two? Look in your spam folder.{" "}
            <button
              type="button"
              onClick={() => {
                setPhase("idle");
                setSuggestion(null);
                setError(null);
              }}
              className="underline hover:text-ink"
            >
              Use a different address
            </button>
          </p>
        </div>
      ) : (
        <form onSubmit={onSubmit} noValidate>
          <div className="font-medium text-ink">On your phone?</div>
          <p className="mt-1 text-sm text-taupe">
            Your script is probably on your computer. Email yourself the link and pick it up there.
          </p>
          <label className="mt-3 block">
            <span className="sr-only">Your email address</span>
            <input
              type="email"
              inputMode="email"
              autoComplete="email"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="you@example.com"
              autoFocus={collapsed}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setSuggestion(null);
                setError(null);
              }}
              className="w-full rounded-lg border border-tan bg-elevated px-4 py-3 outline-none focus:border-brick"
            />
          </label>
          {/* A field no person sees or fills in. A program filling in the form fills it, and is sent nothing.
              Its name is one no browser has anything to offer for: a browser that filled it in for a real
              visitor (as it might a field called "website") would get that visitor sent nothing too. */}
          <input
            type="text"
            name="leave_blank"
            tabIndex={-1}
            autoComplete="off"
            aria-hidden="true"
            value={website}
            onChange={(e) => setWebsite(e.target.value)}
            className="hidden"
          />
          {error && (
            <p role="alert" className="mt-2 rounded-lg bg-brick/10 px-3 py-2 text-sm text-brick">
              {error}
            </p>
          )}
          {suggestion ? (
            <div role="status" className="mt-3 rounded-lg border border-tan bg-elevated px-4 py-3">
              <p className="text-sm text-taupe">
                Did you mean <strong className="break-words text-ink">{suggestion}</strong>?
              </p>
              <button
                type="button"
                disabled={phase === "sending"}
                onClick={() => void send(suggestion)}
                className="mt-3 w-full rounded-lg bg-brick px-4 py-3 font-medium text-white disabled:opacity-60"
              >
                {phase === "sending" ? "Sending…" : "Yes, send it there"}
              </button>
              <button
                type="button"
                disabled={phase === "sending"}
                onClick={() => void send(email.trim())}
                className="mt-1 w-full break-words px-4 py-2 text-sm text-taupe underline hover:text-ink disabled:opacity-60"
              >
                No, {email.trim()} is right
              </button>
            </div>
          ) : (
            <button
              disabled={phase === "sending"}
              className="mt-3 w-full rounded-lg bg-brick px-4 py-3 font-medium text-white disabled:opacity-60"
            >
              {phase === "sending" ? "Sending…" : "Email me the link"}
            </button>
          )}
          <p className="mt-2 text-xs text-muted">One email, nothing more. No account is made until you sign in.</p>
        </form>
      )}
    </div>
  );
}
