// What the private screening page (apps/web/app/aric) may show, and how its password is checked.
// Used by supabase/functions/screening; kept apart so it can be tested on its own.
//
// The page shows writers' reads, and only the ones named in the project secret SCREENING_SCRIPTS
// (script ids, separated by commas or spaces). A writer's script is private to them: the terms let
// Prelogue show it only as its writer has set it. So a script is named there only once its writer has
// said yes to it being shared on this page, and taken out if they change their mind. With nothing
// named, the page shows nothing. Nothing is shown because of who owns it or because it has a video.

/** Where the finished videos are kept (private). */
export const BUCKET = "daily-renders";
/** How long each video's link lasts. The page asks for fresh ones if a link has run out. */
export const LINK_SECONDS = 12 * 60 * 60;
/** A wrong password is answered only after this long, to slow down guessing. */
export const WRONG_PASSWORD_MS = 800;
/** More scripts than the page would ever show: anything past this is ignored. */
export const MOST_SCRIPTS = 100;
/** Longer than any password anyone would type: not compared at all. */
const LONGEST_PASSWORD = 200;
const SCRIPT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface ScriptRow {
  id: string;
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
  /** The file in BUCKET. Not handed out: the page gets a signed link instead. */
  path: string;
}

/**
 * The scripts the page may show, in the order given: the ids named in SCREENING_SCRIPTS. Anything that
 * is not a script id is ignored, a repeat counts once, and nothing named means nothing shown.
 */
export function sharedScripts(named: string | null | undefined): string[] {
  const ids: string[] = [];
  for (const part of (named ?? "").toLowerCase().split(/[\s,]+/)) {
    if (SCRIPT_ID.test(part) && !ids.includes(part)) ids.push(part);
    if (ids.length === MOST_SCRIPTS) break;
  }
  return ids;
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
 * The newest finished video of each shared script, in the order the scripts were named. A script that is
 * not named is dropped here as well as in the query that fetched it; a named one with no finished video
 * is left out until it has one.
 */
export function pickShowings(scripts: ScriptRow[], renders: RenderRow[], shared: string[]): Showing[] {
  const named = new Set(shared);
  const byId = new Map(scripts.filter((s) => named.has(s.id)).map((s) => [s.id, s]));
  const newest = new Map<string, RenderRow>();
  for (const r of renders) {
    if (!isFinishedVideo(r) || !byId.has(r.script_id)) continue;
    const had = newest.get(r.script_id);
    if (!had || when(r.created_at) > when(had.created_at)) newest.set(r.script_id, r);
  }
  const showings: Showing[] = [];
  for (const id of shared) {
    const s = byId.get(id);
    const r = newest.get(id);
    if (!s || !r) continue;
    showings.push({
      id: s.id,
      title: s.title?.trim() || "Untitled",
      genre: s.genre?.trim() || null,
      logline: s.logline?.trim() || null,
      seconds: r.duration_frames && r.fps ? Math.round(r.duration_frames / r.fps) : null,
      path: r.video_path!,
    });
  }
  return showings;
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
