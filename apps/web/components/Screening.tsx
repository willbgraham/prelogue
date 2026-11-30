"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getBrowserClient } from "@/lib/supabase/client";

// The private screening page (app/aric): a password, then Prelogue's own reads as videos.
// The videos' links come only from the screening function, and only for the right password
// (supabase/functions/screening, which also says what is shown and why).

type Video = {
  id: string;
  title: string;
  genre: string | null;
  logline: string | null;
  seconds: number | null;
  demo: boolean;
  url: string;
};

type Answer = { kind: "open"; videos: Video[] } | { kind: "wrong" } | { kind: "failed" };

/** The password, kept for this tab only, so a reload (or a phone waking the tab) doesn't ask again. */
const KEPT = "prelogue:screening";
const kept = {
  get(): string | null {
    try {
      return sessionStorage.getItem(KEPT);
    } catch {
      return null;
    }
  },
  set(value: string) {
    try {
      sessionStorage.setItem(KEPT, value);
    } catch {
      /* storage blocked: the page still works, it just asks again after a reload */
    }
  },
  clear() {
    try {
      sessionStorage.removeItem(KEPT);
    } catch {
      /* nothing kept */
    }
  },
};

/** Fresh links are asked for at most this often when a video fails to load (links last twelve hours). */
const REFRESH_GAP_MS = 60_000;

async function ask(password: string): Promise<Answer> {
  try {
    const { data, error } = await getBrowserClient().functions.invoke("screening", { body: { password } });
    if (data?.ok && Array.isArray(data.videos)) return { kind: "open", videos: data.videos as Video[] };
    const status = (error as { context?: { status?: number } } | null)?.context?.status;
    return status === 401 ? { kind: "wrong" } : { kind: "failed" };
  } catch {
    return { kind: "failed" };
  }
}

function clock(seconds: number | null): string | null {
  if (!seconds || seconds < 1) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function Screening() {
  const [stage, setStage] = useState<"starting" | "locked" | "open">("starting");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [videos, setVideos] = useState<Video[]>([]);
  const opened = useRef<string | null>(null);
  const lastRefresh = useRef(0);

  // Opened before in this tab: open again without asking.
  useEffect(() => {
    let live = true;
    const pw = kept.get();
    (pw ? ask(pw) : Promise.resolve<Answer>({ kind: "wrong" })).then((answer) => {
      if (!live) return;
      if (answer.kind === "open" && pw) {
        opened.current = pw;
        setVideos(answer.videos);
        setStage("open");
        return;
      }
      if (pw && answer.kind === "wrong") kept.clear();
      setStage("locked");
    });
    return () => {
      live = false;
    };
  }, []);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    const pw = password.trim();
    if (!pw || busy) return;
    setBusy(true);
    setError(null);
    const answer = await ask(pw);
    setBusy(false);
    if (answer.kind === "open") {
      opened.current = pw;
      kept.set(pw);
      setVideos(answer.videos);
      setStage("open");
      return;
    }
    setError(
      answer.kind === "wrong"
        ? "That isn't the password."
        : "The videos couldn't be loaded just now. Please try again in a moment.",
    );
  }

  // A video that won't load most likely has a link that has run out: ask for fresh ones.
  const refresh = useCallback(async () => {
    const pw = opened.current;
    if (!pw || Date.now() - lastRefresh.current < REFRESH_GAP_MS) return;
    lastRefresh.current = Date.now();
    const answer = await ask(pw);
    if (answer.kind === "open") setVideos(answer.videos);
  }, []);

  // One video plays at a time.
  function onPlay(e: React.SyntheticEvent<HTMLVideoElement>) {
    const playing = e.currentTarget;
    document.querySelectorAll<HTMLVideoElement>("video[data-screening-video]").forEach((v) => {
      if (v !== playing && !v.paused) v.pause();
    });
  }

  if (stage === "starting") {
    return <main className="mx-auto w-full max-w-sm flex-1 px-6 py-20" aria-busy="true" />;
  }

  if (stage === "locked") {
    return (
      <main className="mx-auto w-full max-w-sm flex-1 px-6 py-16 sm:py-20" data-screening="locked">
        <h1 className="font-slab text-3xl">Table reads</h1>
        <p className="mt-2 text-taupe">This page is private. Enter the password you were given.</p>
        <form onSubmit={onSubmit} className="mt-6 flex flex-col gap-3" noValidate>
          <label className="flex flex-col gap-1">
            <span className="text-xs font-medium uppercase tracking-wide text-muted">Password</span>
            <input
              type="password"
              name="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              className="w-full rounded-lg border border-tan bg-elevated px-4 py-3 outline-none focus:border-brick"
            />
          </label>
          {error && (
            <p role="alert" className="rounded-lg bg-brick/10 px-3 py-2 text-sm text-brick">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy || !password.trim()}
            className="w-full rounded-lg bg-brick px-4 py-3 font-medium text-white disabled:opacity-60"
          >
            {busy ? "Opening…" : "Open"}
          </button>
        </form>
      </main>
    );
  }

  const minutes = Math.round(videos.reduce((sum, v) => sum + (v.seconds ?? 0), 0) / 60);
  return (
    <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-10 sm:px-6" data-screening="open">
      <h1 className="font-slab text-3xl">Table reads</h1>
      <p className="mt-2 max-w-2xl text-taupe">
        Each video is a script performed by Prelogue&rsquo;s AI cast, typed out on screen as it&rsquo;s read.
        Booth Nine is the demo on prelogue.studio; the others are Prelogue Originals, short scenes made for
        our social channels.
      </p>
      {videos.length > 0 && (
        <p className="mt-1 text-sm text-muted">
          {videos.length} {videos.length === 1 ? "read" : "reads"}
          {minutes > 0 ? ` · about ${minutes} ${minutes === 1 ? "minute" : "minutes"}` : ""}
        </p>
      )}
      {videos.length === 0 ? (
        <p className="mt-8 text-taupe">There are no videos to show just now.</p>
      ) : (
        <ul className="mt-8 grid grid-cols-1 gap-x-6 gap-y-10 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {videos.map((v) => (
            <li key={v.id} className="flex flex-col" data-video-id={v.id}>
              <video
                data-screening-video
                controls
                playsInline
                preload="metadata"
                src={`${v.url}#t=0.1`}
                onPlay={onPlay}
                onError={refresh}
                className="aspect-[9/16] w-full rounded-lg bg-ink object-contain"
              />
              <div className="mt-3 flex items-baseline justify-between gap-3">
                <h2 className="font-slab text-lg leading-snug">{v.title}</h2>
                {clock(v.seconds) && (
                  <span className="shrink-0 text-xs tabular-nums text-muted">{clock(v.seconds)}</span>
                )}
              </div>
              <div className="text-xs uppercase tracking-wide text-muted">
                {v.demo ? "Demo" : "Prelogue Original"}
                {v.genre ? ` · ${v.genre}` : ""}
              </div>
              {v.logline && <p className="mt-1 text-sm text-taupe">{v.logline}</p>}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
