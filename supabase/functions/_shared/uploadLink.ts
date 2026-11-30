// "Email me the link": what a visitor on a phone is sent so that they can come
// back on the computer their script is on.
//
// Why: an advert is seen on a phone. The visitor plays the demo there and is
// then asked to upload a screenplay, which is a file on their computer. The
// visit ended at that button, and nothing was left of it: no address to write
// to, and no way to tell a sign-up made later at a desk from one that came out
// of nowhere. The link in this email carries the tags of the visit that asked
// for it, so the browser it is opened in records where the person really came
// from (apps/web/lib/arrival.ts), and "via=phone-link" says how they got back.
//
// Nothing here talks to anything: the function that sends the email
// (send-upload-link) does that, and the rules can be checked on their own.

export const SITE = "https://prelogue.studio";
/** How the link says it came out of an email asked for on a phone. */
export const VIA = "phone-link";

/** A tag as the site keeps it: lower case, plain characters, short, never an address. (lib/arrival.ts, cleanTag) */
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

export type LinkTags = { s?: string; m?: string; c?: string; n?: string; t?: string };

/** An ad platform's click id says which platform, when the link had no tags of its own. */
const PLATFORM: Record<string, string> = { fb: "meta", g: "google", tt: "tiktok", ms: "microsoft", tw: "x", li: "linkedin" };

/**
 * The tags to carry, from what the visitor's browser noted about where it
 * came from (the site's Source: { first, last }). The most recent visit that
 * came from somewhere nameable speaks; failing that, the first. A visit with
 * no tags of its own is named by the site that linked to it, or by the ad
 * platform whose click id it carried. Whatever arrives is cleaned again here:
 * it comes from a browser, and it goes into a link.
 */
export function linkTags(src: unknown): LinkTags {
  const out: LinkTags = {};
  if (!src || typeof src !== "object") return out;
  const o = src as Record<string, unknown>;
  const touch = [o.last, o.first].find((t) => t && typeof t === "object") as Record<string, unknown> | undefined;
  if (!touch) return out;
  for (const k of ["s", "m", "c", "n", "t"] as const) {
    const v = cleanTag(touch[k]);
    if (v) out[k] = v;
  }
  if (!out.s) {
    const platform = typeof touch.cid === "string" ? PLATFORM[touch.cid] : undefined;
    const ref = cleanTag(touch.ref);
    if (platform) {
      out.s = platform;
      out.m ??= "paid";
    } else if (ref) {
      out.s = ref;
      out.m ??= "referral";
    }
  }
  return out;
}

/**
 * Where the email sends them: the sign-in page, heading for the upload page.
 * The sign-in page and not the upload page itself, because a visitor who is
 * not signed in is sent on from there with the tags dropped, and the tags are
 * the point.
 */
export function uploadLinkUrl(tags: LinkTags): string {
  const u = new URL(`${SITE}/sign-in`);
  u.searchParams.set("next", "/studio/upload");
  const names: [keyof LinkTags, string][] = [["s", "utm_source"], ["m", "utm_medium"], ["c", "utm_campaign"], ["n", "utm_content"], ["t", "utm_term"]];
  for (const [k, name] of names) {
    const v = cleanTag(tags[k]);
    if (v) u.searchParams.set(name, v);
  }
  u.searchParams.set("via", VIA);
  return u.toString();
}

/**
 * Whether an address could receive mail at all, by its shape: a name, one @,
 * a domain with an ending of two letters or more. The same rule the sign-in
 * page applies (apps/web/lib/emailTypo.ts, canReceiveMail), plus the limits
 * an address has anyway.
 */
export function canReceiveMail(email: unknown): email is string {
  if (typeof email !== "string") return false;
  const typed = email.trim();
  if (typed.length < 6 || typed.length > 254) return false;
  const at = typed.lastIndexOf("@");
  if (at < 1 || at > 64 || typed.indexOf("@") !== at || /[\s<>(),;:"\\]/.test(typed)) return false;
  const domain = typed.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  if (dot < 1 || domain.includes("..") || domain.startsWith(".") || domain.startsWith("-")) return false;
  return /^(?:\p{L}{2,}|xn--[a-z0-9-]+)$/iu.test(domain.slice(dot + 1));
}

/** How the tags read in a line for the owner: "meta / paid / ad2 / tableread", or "no tags". */
export function tagsInWords(tags: LinkTags): string {
  const parts = [tags.s, tags.m, tags.c, tags.n].filter(Boolean);
  return parts.length ? parts.join(" / ") : "no tags";
}

// ---- Who is asking ---------------------------------------------------------------

/**
 * The address a request came from, out of its headers.
 *
 * The platform's edge (Cloudflare) writes "cf-connecting-ip" itself and
 * replaces anything a caller put there, so that one is believed first. The
 * forwarding chain ("x-forwarded-for") is only a fallback: a caller can send
 * one of their own, and the edge then adds the real address after it rather
 * than replacing it, so its first entry is whatever the caller wrote. Where
 * only the chain is present, the limit by connection is a courtesy and the
 * site's own limits (below) are what hold.
 */
export function callerAddress(header: (name: string) => string | null | undefined): string | null {
  const edge = (header("cf-connecting-ip") ?? "").trim();
  if (edge) return edge;
  const first = (header("x-forwarded-for") ?? "").split(",")[0].trim();
  return first || null;
}

/** The eight groups of an IPv6 address as numbers, or null if it is not one. An IPv4 tail ("::ffff:1.2.3.4") is two groups. */
function ipv6Groups(a: string): number[] | null {
  const halves = a.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string): number[] | null => {
    if (!part) return [];
    const out: number[] = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const p = pieces[i];
      if (i === pieces.length - 1 && p.includes(".")) {
        const v4 = ipv4Parts(p);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-f]{1,4}$/.test(p)) out.push(parseInt(p, 16));
      else return null;
    }
    return out;
  };
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 7) return null;
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
}

function ipv4Parts(a: string): number[] | null {
  const m = a.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/**
 * What a caller is counted by. An IPv4 address is counted whole. An IPv6
 * address is counted by its network, the first 64 bits: a phone or a home has
 * the other 64 to itself, and would otherwise be a new caller every time it
 * liked. Something that is neither is counted as it stands, so that it is
 * still counted. Nothing at all counts as nothing: that caller is not limited
 * by connection, only by the site's limits.
 */
export function connectionOf(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const a = address.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (!a) return null;
  const v4 = ipv4Parts(a);
  if (v4) return v4.join(".");
  const g = a.includes(":") ? ipv6Groups(a) : null;
  if (g) {
    // An IPv4 address written the IPv6 way is the IPv4 address.
    if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
    return `${g.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
  }
  return a.slice(0, 64);
}

// ---- How much may be asked for -------------------------------------------------
//
// The email's wording is fixed and its only link is to this site, so there is
// little to gain by abusing it. These keep it from being used to pester one
// address, or to run through a list of them.

/** One email to an address in this many hours; asking again answers "sent" without sending. */
export const ADDRESS_HOURS = 24;
/** Emails one connection may ask for in a day (a day by the calendar, UTC: its fingerprint changes at midnight). */
export const PER_CONNECTION_A_DAY = 5;
/** Emails the whole site sends in an hour, and in a day. */
export const SITE_AN_HOUR = 30;
export const SITE_A_DAY = 200;
/** When the site's limit is reached the owner is told, once in this many hours. */
export const LIMIT_NOTICE_HOURS = 24;
