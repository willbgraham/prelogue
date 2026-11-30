// Where a visitor came from: noted in their own browser when they arrive, and
// handed over once, with the request that creates their account.
//
// Why: the first advert we ran bought 187 visits, and nobody could say whether
// one of them signed up. The ad platform's own count said none; the site kept
// no record of its own to check that against. An advert's link carries tags
// (utm_source and the rest). This keeps them until the visitor signs up, and
// the sign-in page passes them along with the request for a code. The auth
// service stores them on a NEW account only (auth.users.raw_user_meta_data,
// under "src"); an account that already exists is never rewritten by it.
//
// What is kept is small and says nothing about the person: the tags, the name
// of the site that linked here, the page landed on, and the day. A click id's
// value is never kept (it is how an ad platform knows a person), only which
// platform's it was. Whatever a link carries is cut to plain short words
// before it is stored, and anything shaped like an email address is dropped.
//
// No browser, no network: every function here takes what it needs, so the
// rules can be checked on their own.

export type Touch = {
  /** The day, UTC: "2026-11-29". */
  at: string;
  /** utm_source */
  s?: string;
  /** utm_medium */
  m?: string;
  /** utm_campaign */
  c?: string;
  /** utm_content */
  n?: string;
  /** utm_term */
  t?: string;
  /**
   * How the link reached them when it was not clicked where it was seen:
   * "phone-link" for the email a phone visitor asks for so as to come back on
   * a computer (components/SendToDesk.tsx). That link carries the tags of the
   * visit that asked for it.
   */
  via?: string;
  /** The site that linked here, when it wasn't this one: its host name. */
  ref?: string;
  /** The page landed on: at most its first two path segments. */
  lp?: string;
  /** Whose click id the link carried: fb, g, tt, ms, tw or li. */
  cid?: string;
};

/**
 * What goes with a new account. `first` is the visit that first brought this
 * browser here; `last` is the most recent visit that came from somewhere
 * nameable (absent when that is the first); `to` is where they were heading
 * when they signed up.
 */
export type Source = { v: 1; first?: Touch; last?: Touch; to?: string };

/** The little of a browser's storage this needs. */
export type Store = { getItem(key: string): string | null; setItem(key: string, value: string): void };

export const SOURCE_KEY = "pl:src";
/** A first visit older than this says nothing about a sign-up today. */
export const KEEP_DAYS = 90;

const TAGS: ["s" | "m" | "c" | "n" | "t" | "via", string][] = [
  ["s", "utm_source"],
  ["m", "utm_medium"],
  ["c", "utm_campaign"],
  ["n", "utm_content"],
  ["t", "utm_term"],
  ["via", "via"],
];
const CLICK_IDS: [string, string][] = [
  ["fbclid", "fb"],
  ["gclid", "g"],
  ["gbraid", "g"],
  ["wbraid", "g"],
  ["ttclid", "tt"],
  ["msclkid", "ms"],
  ["twclid", "tw"],
  ["li_fat_id", "li"],
];
const CLICK_NAMES = new Set(CLICK_IDS.map(([, name]) => name));
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A tag as it is kept: lower case, plain characters, short. Never an address. */
export function cleanTag(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (!v || v.includes("@")) return undefined;
  const cleaned = v
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_.-]/g, "")
    .slice(0, 32);
  return cleaned || undefined;
}

/** "/script/booth-nine/anything?x=1" → "/script/booth-nine". */
export function landingPath(pathname: unknown): string {
  if (typeof pathname !== "string") return "/";
  const parts = pathname
    .split(/[?#]/)[0]
    .split("/")
    .map((p) => p.replace(/[^A-Za-z0-9_.~-]/g, "").slice(0, 40))
    .filter(Boolean)
    .slice(0, 2);
  return "/" + parts.join("/");
}

const bareHost = (h: string) => h.toLowerCase().replace(/^(?:www|m|l|lm|mobile|out)\./, "");

/** The host that linked here ("l.instagram.com" → "instagram.com"), unless it is this site. */
export function referrerHost(referrer: unknown, ownHost: string): string | undefined {
  if (typeof referrer !== "string" || !referrer) return undefined;
  let host = "";
  try {
    host = new URL(referrer).hostname;
  } catch {
    return undefined;
  }
  const bare = bareHost(host).replace(/[^a-z0-9.-]/g, "").slice(0, 60);
  if (!bare || bare === bareHost(ownHost)) return undefined;
  return bare;
}

/** One visit, as it is kept. */
export function touchFrom(href: string, referrer: string, now: Date): Touch {
  const url = new URL(href);
  const touch: Touch = { at: now.toISOString().slice(0, 10) };
  for (const [key, param] of TAGS) {
    const v = cleanTag(url.searchParams.get(param));
    if (v) touch[key] = v;
  }
  const ref = referrerHost(referrer, url.hostname);
  if (ref) touch.ref = ref;
  touch.lp = landingPath(url.pathname);
  for (const [param, name] of CLICK_IDS) {
    if (url.searchParams.get(param)) {
      touch.cid = name;
      break;
    }
  }
  return touch;
}

/** Did this visit come from somewhere that can be named: a tagged link, an advert, another site? */
export function isArrival(t: Touch): boolean {
  return !!(t.s || t.m || t.c || t.n || t.t || t.via || t.cid || t.ref);
}

/** A stored visit, read back: only the known fields, each cut to shape again. */
function cleanTouch(raw: unknown): Touch | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.at !== "string" || !DAY_RE.test(r.at)) return undefined;
  const touch: Touch = { at: r.at };
  for (const [key] of TAGS) {
    const v = cleanTag(r[key]);
    if (v) touch[key] = v;
  }
  if (typeof r.ref === "string") {
    const ref = r.ref.toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 60);
    if (ref) touch.ref = ref;
  }
  if (typeof r.lp === "string") touch.lp = landingPath(r.lp);
  if (typeof r.cid === "string" && CLICK_NAMES.has(r.cid)) touch.cid = r.cid;
  return touch;
}

/** What this browser has kept, or null when there is nothing usable. */
export function readSource(store: Store): Source | null {
  let parsed: unknown;
  try {
    const raw = store.getItem(SOURCE_KEY);
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const first = cleanTouch((parsed as Record<string, unknown>).first);
  if (!first) return null;
  const last = cleanTouch((parsed as Record<string, unknown>).last);
  return last ? { v: 1, first, last } : { v: 1, first };
}

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/**
 * Note a page load. The first one this browser makes is kept as `first`,
 * whatever it was: arriving with no trail at all is an answer too. After that
 * only a visit from somewhere nameable is noted, as `last`. Moving about the
 * site, or coming back to it directly, changes nothing.
 */
export function noteArrival(store: Store, href: string, referrer: string, now: Date): Source {
  const touch = touchFrom(href, referrer, now);
  let kept = readSource(store);
  if (kept?.first && daysBetween(kept.first.at, touch.at) > KEEP_DAYS) kept = null;
  let next: Source;
  if (!kept?.first) next = { v: 1, first: touch };
  // The landing page loaded a second time is the same visit, not a new one.
  else if (isArrival(touch) && JSON.stringify(touch) !== JSON.stringify(kept.first)) next = { v: 1, first: kept.first, last: touch };
  else return kept;
  store.setItem(SOURCE_KEY, JSON.stringify(next));
  return next;
}

/**
 * What to send with the request that creates an account: where this browser
 * came from, and where the visitor was heading (`next`, the sign-in page's
 * own destination). With nothing kept (storage switched off), the page being
 * looked at is all there is to go on.
 */
export function signUpSource(store: Store | null, href: string, referrer: string, next: string, now: Date): Source {
  let src: Source | null = null;
  try {
    src = store ? readSource(store) : null;
  } catch {
    src = null;
  }
  if (!src?.first) src = { v: 1, first: touchFrom(href, referrer, now) };
  const to = landingPath(next);
  return to !== "/" ? { ...src, to } : src;
}
