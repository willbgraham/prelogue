// What the private screening page (apps/web/app/aric) may show, and how its password is checked.
// Used by supabase/functions/screening; kept apart so it can be tested on its own.
//
// Only Prelogue's own reads are shown: Booth Nine, the demo on the site, and the Prelogue Originals,
// the short daily scenes made for Prelogue's social channels (video-worker/src/daily.js), all owned by
// the house account. A writer's script is never shown here. The terms let Prelogue show a writer's
// script only as its writer has set it, and every writer's finished read is private. So what is shown
// is decided by who owns the script, never by which scripts happen to have a video.

/** Prelogue Originals, the house account that owns the daily scenes. */
export const HOUSE_WRITER = "e13e3e11-e65a-4318-a96a-384b442f113a";
/** Booth Nine, the demo on the site. */
export const DEMO_SCRIPT = "b0078900-0000-4000-8000-000000000009";
/** Where the finished videos are kept (private). */
export const BUCKET = "daily-renders";
/** How long each video's link lasts. The page asks for fresh ones if a link has run out. */
export const LINK_SECONDS = 12 * 60 * 60;
/** A wrong password is answered only after this long, to slow down guessing. */
export const WRONG_PASSWORD_MS = 800;
/** Longer than any password anyone would type: not compared at all. */
const LONGEST_PASSWORD = 200;

export interface ScriptRow {
  id: string;
  writer_id: string | null;
  title: string | null;
  genre: string | null;
  logline: string | null;
}

export interface RenderRow {
  id: string;
  script_id: string;
  variant: string;
  status: string;
  video_path: string | null;
  duration_frames: number | null;
  fps: number | null;
  created_at: string;
}

export interface Showing {
  id: string;
  title: string;
  genre: string | null;
  logline: string | null;
  /** The video's length, or null if it was not recorded. */
  seconds: number | null;
  demo: boolean;
  /** The file in BUCKET. Not handed out: the page gets a signed link instead. */
  path: string;
  made: string;
}

/** Is this script Prelogue's own? Nothing else is ever shown. */
export function isOurs(script: { id: string; writer_id: string | null }): boolean {
  return script.writer_id === HOUSE_WRITER || script.id === DEMO_SCRIPT;
}

/** A finished video: the read as a video (not the audio-only export), done, with a file. */
function isFinishedVideo(r: RenderRow): boolean {
  return r.variant === "ai" && (r.status === "ready" || r.status === "posted") && !!r.video_path;
}

const when = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The newest finished video of each of our scripts, the demo first and then the newest scenes first.
 * Scripts that are not ours are dropped here as well as in the query that fetched them.
 */
export function pickShowings(scripts: ScriptRow[], renders: RenderRow[]): Showing[] {
  const ours = new Map(scripts.filter(isOurs).map((s) => [s.id, s]));
  const newest = new Map<string, RenderRow>();
  for (const r of renders) {
    if (!isFinishedVideo(r) || !ours.has(r.script_id)) continue;
    const had = newest.get(r.script_id);
    if (!had || when(r.created_at) > when(had.created_at)) newest.set(r.script_id, r);
  }
  const showings = [...newest.values()].map((r): Showing => {
    const s = ours.get(r.script_id)!;
    return {
      id: s.id,
      title: s.title?.trim() || "Untitled",
      genre: s.genre?.trim() || null,
      logline: s.logline?.trim() || null,
      seconds: r.duration_frames && r.fps ? Math.round(r.duration_frames / r.fps) : null,
      demo: s.id === DEMO_SCRIPT,
      path: r.video_path!,
      made: r.created_at,
    };
  });
  return showings.sort((a, b) => (a.demo !== b.demo ? (a.demo ? -1 : 1) : when(b.made) - when(a.made)));
}

/**
 * Is this the page's password? Letter case and spaces at either end do not matter (a phone may
 * capitalise the first letter). With no password set, nothing matches. The two are compared as
 * digests, so the time taken does not show how much of a guess was right.
 */
export async function passwordMatches(given: unknown, expected: string | null | undefined): Promise<boolean> {
  const want = (expected ?? "").trim().toLowerCase();
  if (!want || typeof given !== "string" || given.length > LONGEST_PASSWORD) return false;
  const got = given.trim().toLowerCase();
  if (!got) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got)),
    crypto.subtle.digest("SHA-256", enc.encode(want)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let differ = 0;
  for (let i = 0; i < x.length; i++) differ |= x[i] ^ y[i];
  return differ === 0;
}
