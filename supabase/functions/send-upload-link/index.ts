// Emails a visitor the link to come back with, at their own request.
//
// A visitor on a phone has played the demo and is asked to upload a script
// that is on their computer. The page offers to email them the link instead
// (components/SendToDesk.tsx). This sends that one email. See
// _shared/uploadLink.ts for what the link carries and why.
//
// Body:    { email, src?, page?, website? }
//   src      what the visitor's browser noted about where it came from
//            (lib/arrival.ts); only its tags are used, cleaned again here
//   page     the page they asked from, for the owner's record
//   website  a field no person fills in (it is hidden from them); anything in
//            it and nothing is sent
// Answers: { ok: true }                  the email is on its way, or one already went today
//      or  { ok: false, error: "bad_address" | "busy" | "not_sent" }
// The answer does not say which of the two "ok"s it was: whether an address
// has already been sent the link is nobody else's business.
//
// It cannot be used to write to people at will. The wording is fixed and the
// only link is to this site; an address is written to once a day, a
// connection may ask for five a day, and the whole site sends thirty an hour
// (_shared/uploadLink.ts). No account is made here: that happens when the
// visitor comes back and signs in.
//
// Each email leaves a record, a notifications row for the owner (the same
// record the nudge email keeps): it is what the limits are counted from, and
// it is how the owner sees that someone asked.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { sendEmail } from "../_shared/sendEmail.ts";
import { brandEmail } from "../_shared/brandEmail.ts";
import {
  ADDRESS_HOURS,
  LIMIT_NOTICE_HOURS,
  PER_CONNECTION_A_DAY,
  SITE_A_DAY,
  SITE_AN_HOUR,
  callerAddress,
  canReceiveMail,
  connectionOf,
  linkTags,
  tagsInWords,
  uploadLinkUrl,
} from "../_shared/uploadLink.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

/** The record of an email sent, and the record that the site's limit was reached. */
const TYPE = "upload_link";
const LIMIT_TYPE = "upload_link_limit";
const HOUR = 3_600_000;

// deno-lint-ignore no-explicit-any
type Admin = any;

/**
 * The connection that asked, as a short fingerprint: enough to count by, and
 * not an address kept. It is keyed with a secret only this project's functions
 * hold, so the record alone cannot be turned back into an address, and it
 * takes in the date, so it says nothing from one day to the next.
 */
async function connectionKey(req: Request, secret: string): Promise<string | null> {
  const conn = connectionOf(callerAddress((name) => req.headers.get(name)));
  if (!conn) return null;
  const day = new Date().toISOString().slice(0, 10);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`upload-link|${day}|${conn}`));
  return [...new Uint8Array(mac)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** How many records of one kind there are since a moment, optionally for one address or connection. */
async function countSince(admin: Admin, type: string, since: Date, where?: ["email" | "conn", string]): Promise<number> {
  let q = admin
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("type", type)
    .gte("created_at", since.toISOString());
  if (where) q = q.eq(`payload->>${where[0]}`, where[1]);
  const { count, error } = await q;
  if (error) throw new Error(`count failed: ${error.message ?? "no answer"}`);
  return count ?? 0;
}

/**
 * The site's limit was reached: the owner is told, once a day. It means a
 * very good day or somebody running through a list of addresses, and either
 * is worth knowing. Whatever happens here, the visitor's answer is the same.
 */
async function noteLimitReached(admin: Admin, ownerId: string, now: number): Promise<void> {
  try {
    if ((await countSince(admin, LIMIT_TYPE, new Date(now - LIMIT_NOTICE_HOURS * HOUR))) > 0) return;
    await admin.from("notifications").insert({
      user_id: ownerId,
      type: LIMIT_TYPE,
      payload: {
        message:
          `The phone link reached its limit (${SITE_AN_HOUR} emails an hour, ${SITE_A_DAY} a day, for the whole site). ` +
          "People who asked after that were told it could not be sent just now; nothing was sent to them.",
      },
    });
  } catch (err) {
    console.error("send-upload-link: could not note the limit:", String((err as Error)?.message ?? err).slice(0, 120));
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "bad_request" }, 405);

  try {
    const body = await req.json().catch(() => ({}));
    // A form filled in by a program fills in every field. People never see this one.
    if (typeof body?.website === "string" && body.website.trim()) return json({ ok: true });

    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!canReceiveMail(email)) return json({ ok: false, error: "bad_address" });

    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey);
    // The record is kept under the owner's account: the first made, should there ever be two.
    const { data: owner } = await admin
      .from("users")
      .select("id")
      .eq("is_admin", true)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    const ownerId = owner?.id as string | undefined;
    if (!ownerId) {
      console.error("send-upload-link: no owner account to keep the record under");
      return json({ ok: false, error: "not_sent" });
    }

    const now = Date.now();
    const dayAgo = new Date(now - 24 * HOUR);
    const addressWindow = new Date(now - ADDRESS_HOURS * HOUR);
    // One email to an address a day. Asked again, the answer is the same and nothing more is sent.
    if ((await countSince(admin, TYPE, addressWindow, ["email", email])) > 0) return json({ ok: true });

    const conn = await connectionKey(req, serviceKey);
    if (conn && (await countSince(admin, TYPE, dayAgo, ["conn", conn])) >= PER_CONNECTION_A_DAY) {
      return json({ ok: false, error: "busy" });
    }
    if (
      (await countSince(admin, TYPE, new Date(now - HOUR))) >= SITE_AN_HOUR ||
      (await countSince(admin, TYPE, dayAgo)) >= SITE_A_DAY
    ) {
      console.error("send-upload-link: the site's limit is reached; nothing sent");
      await noteLimitReached(admin, ownerId, now);
      return json({ ok: false, error: "busy" });
    }

    const tags = linkTags(body?.src);
    const page = typeof body?.page === "string" ? body.page.replace(/[^A-Za-z0-9/_.~-]/g, "").slice(0, 80) : "";

    // The record goes down first, and the email is sent only if this record is
    // the earliest for the address today. Two requests arriving together both
    // write one; the later of the two sees the earlier, takes its own back and
    // sends nothing. (Only a write that hangs across the other request's whole
    // write-and-look could let both through, and then the harm is the same
    // email twice.)
    const { data: mine, error: claimError } = await admin
      .from("notifications")
      .insert({
        user_id: ownerId,
        type: TYPE,
        payload: {
          email,
          conn,
          tags,
          page,
          message: `Sent the upload link to ${email} (asked from a phone on ${page || "the site"}; came from: ${tagsInWords(tags)})`,
        },
      })
      .select("id, created_at")
      .single();
    if (claimError || !mine) throw new Error(`record failed: ${claimError?.message ?? "no row"}`);
    const { data: all, error: lookError } = await admin
      .from("notifications")
      .select("id, created_at")
      .eq("type", TYPE)
      .eq("payload->>email", email)
      .gte("created_at", addressWindow.toISOString())
      .order("created_at", { ascending: true })
      .order("id", { ascending: true });
    if (lookError) {
      // Without the look there is no telling whether another request has this address: send nothing, leave no record.
      await admin.from("notifications").delete().eq("id", mine.id);
      throw new Error(`look failed: ${lookError.message ?? "no answer"}`);
    }
    const earliest = (all ?? [])[0];
    if (earliest && earliest.id !== mine.id) {
      await admin.from("notifications").delete().eq("id", mine.id);
      return json({ ok: true });
    }

    const link = uploadLinkUrl(tags);
    const result = await sendEmail({
      to: email,
      subject: "Your Prelogue link, for your computer",
      html: brandEmail({
        heading: "Open this on your computer",
        bodyHtml:
          `<p style="margin:0 0 14px;">You asked for this on your phone. Your script is on your computer, so open this email there and use the button below.</p>` +
          `<p style="margin:0 0 14px;">Upload your screenplay and it reads itself back: every character cast, every line performed. The first ten lines are free to hear, and your script stays private.</p>`,
        // Inside an HTML attribute an "&" is written "&amp;"; the plain-text part turns it back.
        cta: { label: "Upload your script", url: link.replaceAll("&", "&amp;") },
        footnote:
          "You're receiving this because this address was entered at prelogue.studio. If that wasn't you, ignore it: no account was made, and this address won't be used for anything else.",
      }),
      tag: "upload-link",
    });
    if (!result.sent) {
      // Not sent: no record of an email that never went, so they can try again.
      await admin.from("notifications").delete().eq("id", mine.id);
      console.error(`send-upload-link: not sent (${String(result.reason).replace(/\S+@\S+/g, "(address)").slice(0, 120)})`);
      return json({ ok: false, error: "not_sent" });
    }
    console.log(`send-upload-link: sent (came from: ${tagsInWords(tags)})`);
    return json({ ok: true });
  } catch (err) {
    console.error("send-upload-link error:", String((err as Error)?.message ?? err).replace(/\S+@\S+/g, "(address)").slice(0, 200));
    return json({ ok: false, error: "not_sent" }, 500);
  }
});
