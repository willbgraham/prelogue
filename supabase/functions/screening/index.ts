// The private screening page (apps/web/app/aric): answers its password with the videos to play.
//
// Shown: Prelogue's own reads only, Booth Nine (the demo on the site) and the Prelogue Originals
// (the short daily scenes made for Prelogue's social channels). Writers' scripts are never listed;
// _shared/screening.ts says why and how.
//
// Body:    { password }
// Answers: { ok: true, videos: [{ id, title, genre, logline, seconds, demo, url }] }   200
//      or  { ok: false, error: "wrong_password" }   401, after a short wait
//      or  { ok: false, error: "try_again" }        503, the list or its links could not be made
//
// The password is the project secret SCREENING_PASSWORD. It is not in the code because this
// repository is public. With no secret set, nothing opens. Each url is a link to the private
// daily-renders bucket signed for LINK_SECONDS; nothing else is handed out (no file paths, no ids
// of writers).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  BUCKET,
  DEMO_SCRIPT,
  HOUSE_WRITER,
  LINK_SECONDS,
  WRONG_PASSWORD_MS,
  passwordMatches,
  pickShowings,
} from "../_shared/screening.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "bad_request" }, 405);

  const body = await req.json().catch(() => null);
  if (!(await passwordMatches(body?.password, Deno.env.get("SCREENING_PASSWORD")))) {
    await sleep(WRONG_PASSWORD_MS);
    return json({ ok: false, error: "wrong_password" }, 401);
  }

  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: scripts, error: scriptsError } = await admin
      .from("scripts")
      .select("id, writer_id, title, genre, logline")
      .or(`writer_id.eq.${HOUSE_WRITER},id.eq.${DEMO_SCRIPT}`);
    if (scriptsError) throw scriptsError;
    const ids = (scripts ?? []).map((s: { id: string }) => s.id);
    if (!ids.length) return json({ ok: true, videos: [] });

    const { data: renders, error: rendersError } = await admin
      .from("daily_renders")
      .select("id, script_id, variant, status, video_path, duration_frames, fps, created_at")
      .eq("variant", "ai")
      .in("status", ["ready", "posted"])
      .not("video_path", "is", null)
      .in("script_id", ids);
    if (rendersError) throw rendersError;

    const showings = pickShowings(scripts ?? [], renders ?? []);
    if (!showings.length) return json({ ok: true, videos: [] });

    const { data: signed, error: signError } = await admin.storage
      .from(BUCKET)
      .createSignedUrls(showings.map((s) => s.path), LINK_SECONDS);
    if (signError) throw signError;
    const links = new Map<string, string>();
    for (const one of signed ?? []) if (one?.path && one.signedUrl && !one.error) links.set(one.path, one.signedUrl);

    const videos = showings
      .filter((s) => links.has(s.path))
      .map((s) => ({
        id: s.id,
        title: s.title,
        genre: s.genre,
        logline: s.logline,
        seconds: s.seconds,
        demo: s.demo,
        url: links.get(s.path)!,
      }));
    if (videos.length < showings.length) {
      console.error(`screening: ${showings.length - videos.length} of ${showings.length} videos could not be signed`);
    }
    if (!videos.length) return json({ ok: false, error: "try_again" }, 503);
    return json({ ok: true, videos });
  } catch (e) {
    console.error("screening:", e instanceof Error ? e.message : JSON.stringify(e));
    return json({ ok: false, error: "try_again" }, 503);
  }
});
