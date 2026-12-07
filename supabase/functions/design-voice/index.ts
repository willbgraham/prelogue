import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY");
// Voice design as ElevenLabs' API has it now: takes come from POST {EL}/design
// (create-previews is deprecated) and a take is saved with POST {EL}
// (create-voice-from-preview has left the API reference). Both need the
// voice_generation permission on the key.
const EL = "https://api.elevenlabs.io/v1/text-to-voice";
const DESIGN_MODEL = "eleven_ttv_v3";
// The API's own limits on a voice's description, when designing and when saving.
// It counts characters, so an emoji is one (a string's .length would say two).
const DESCRIPTION_MIN = 20;
const DESCRIPTION_MAX = 1000;
const chars = (text: string) => [...text];
// "A generation for this preview is already in progress. Retry the request."
const BUSY_TRIES = 3;
const BUSY_WAIT_MS = 1500;
// The daily limits on previews. A preview costs its sample text's characters at
// ElevenLabs and nothing to the writer, and an account costs nothing to make,
// so the count is kept in the database (migration voice_design_previews), not
// in the browser, and the whole site has a limit of its own. A day is a UTC
// day, as the page counts it, and PREVIEWS_A_DAY is the page's own number.
const PREVIEWS_A_DAY = 15;
const SITE_PREVIEWS_A_DAY = 60;
/** The record, in the owner's notifications, that the site's limit was reached. */
const LIMIT_TYPE = "voice_design_limit";

// deno-lint-ignore no-explicit-any
type Admin = any;

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

/** POST to ElevenLabs. A 409 means it is still busy with this take and says to ask again. */
async function elPost(
  url: string,
  key: string,
  payload: unknown
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
  let res: Response;
  for (let attempt = 1; ; attempt++) {
    res = await fetch(url, {
      method: "POST",
      headers: { "xi-api-key": key, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.status !== 409 || attempt >= BUSY_TRIES) break;
    await res.body?.cancel().catch(() => {});
    await new Promise((done) => setTimeout(done, BUSY_WAIT_MS));
  }
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

/** A refusal's reason as one line of text: the API sends an object, a string or a list of validation errors. */
function refusalText(body: Record<string, unknown> | null, fallback: string): string {
  const detail = body?.detail as unknown;
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail)) {
    const msg = (detail[0] as { msg?: unknown } | undefined)?.msg;
    return typeof msg === "string" && msg ? msg : fallback;
  }
  const message = (detail as { message?: unknown } | null | undefined)?.message;
  return typeof message === "string" && message ? message : fallback;
}

/**
 * A place in today's count for one preview, taken before ElevenLabs is asked.
 * The database gives the place or says which limit is reached, one request at a
 * time, so requests arriving together cannot both take the last one. If the
 * count cannot be kept (its SQL not yet run, the database not answering), the
 * preview goes ahead uncounted, as every preview did before there was a count,
 * and the log says so.
 */
async function takePlace(
  admin: Admin,
  userId: string
): Promise<{ id: string | null; refused: "writer" | "site" | null }> {
  try {
    const { data, error } = await admin.rpc("claim_voice_design_preview", {
      p_user: userId,
      p_user_cap: PREVIEWS_A_DAY,
      p_site_cap: SITE_PREVIEWS_A_DAY,
    });
    if (!error && data?.ok === true) return { id: typeof data.id === "string" ? data.id : null, refused: null };
    if (!error && data?.ok === false) return { id: null, refused: data.limit === "site" ? "site" : "writer" };
    console.warn(
      "design-voice: previews are not being counted:",
      String(error?.code ?? ""),
      String(error?.message ?? "no answer").slice(0, 160)
    );
  } catch (err) {
    console.warn("design-voice: previews are not being counted:", String((err as Error)?.message ?? err).slice(0, 160));
  }
  return { id: null, refused: null };
}

/** No takes came of the request, and not because it was refused: its place goes back. */
async function giveBack(admin: Admin, id: string | null): Promise<void> {
  if (!id) return;
  try {
    const { error } = await admin.from("voice_design_previews").delete().eq("id", id);
    if (error) console.warn("design-voice: a place was not given back:", String(error.message ?? "").slice(0, 120));
  } catch (err) {
    console.warn("design-voice: a place was not given back:", String((err as Error)?.message ?? err).slice(0, 120));
  }
}

/**
 * A request ElevenLabs refused keeps its place, so that a description it will
 * not take cannot be sent without end. One it was too busy for (409, 429) or
 * could not answer gives the place back.
 */
const wasRefused = (status: number) => status >= 400 && status < 500 && status !== 409 && status !== 429;

/** When the count starts again, in words. */
function untilTomorrow(now = Date.now()): string {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  const hours = Math.ceil((next.getTime() - now) / 3_600_000);
  return hours <= 1 ? "in about an hour" : `in about ${hours} hours`;
}

/**
 * The site's limit was reached: the owner is told, once a day (requests refused
 * in the same instant can each write the note before any of them sees one). It
 * means a very busy day or somebody making accounts to ask for previews, and
 * either is worth knowing. Whatever happens here, the writer's answer is the same.
 */
async function noteSiteLimit(admin: Admin): Promise<void> {
  try {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const { count, error } = await admin
      .from("notifications")
      .select("id", { count: "exact", head: true })
      .eq("type", LIMIT_TYPE)
      .gte("created_at", today.toISOString());
    if (error || (count ?? 0) > 0) return;
    // The owner's account: the first made, should there ever be two.
    const { data: owner } = await admin
      .from("users")
      .select("id")
      .eq("is_admin", true)
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();
    if (!owner?.id) return;
    const { error: unwritten } = await admin.from("notifications").insert({
      user_id: owner.id,
      type: LIMIT_TYPE,
      payload: {
        message:
          `Voice design reached its limit for the day (${SITE_PREVIEWS_A_DAY} previews for the whole site, ` +
          `${PREVIEWS_A_DAY} for any one writer). Writers who asked after that were told when they can design again; ` +
          "ElevenLabs was not asked for anything more.",
      },
    });
    if (unwritten) console.error("design-voice: could not note the limit:", String(unwritten.message ?? "").slice(0, 120));
  } catch (err) {
    console.error("design-voice: could not note the limit:", String((err as Error)?.message ?? err).slice(0, 120));
  }
}

/**
 * ElevenLabs Voice Design — writers craft a custom voice for a character from a
 * text prompt. Two actions:
 *   preview: { action:"preview", description }  -> { previews:[{generated_voice_id, audio_base_64, media_type}], text }
 *   create:  { action:"create", name, description, generated_voice_id, script_id, character } -> { voice_id, name }
 * Writer-gated (the caller must have the 'writer' role). Previews are counted:
 * so many a day for a writer and for the whole site (429 past either). A voice
 * is saved only onto the caller's own script (an admin: onto any).
 */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    if (!ELEVENLABS_API_KEY) return json({ error: "Voice design not configured" }, 500);
    const body = await req.json();

    // Auth + writer-role gate.
    const authHeader = req.headers.get("Authorization") ?? "";
    const {
      data: { user },
    } = await createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: authHeader } } }
    ).auth.getUser();
    if (!user) return json({ error: "Not authorized" }, 401);

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Recycle every ElevenLabs voice designed for a script — called right before
    // the script is deleted so its account voice slots are freed. Owner-gated.
    if (body.action === "recycle") {
      const script_id = String(body.script_id ?? "");
      if (!script_id) return json({ error: "script_id required" }, 400);
      const { data: script } = await admin
        .from("scripts")
        .select("writer_id")
        .eq("id", script_id)
        .single();
      if (!script || script.writer_id !== user.id) return json({ error: "Not authorized" }, 403);
      const { data: rows } = await admin
        .from("designed_voices")
        .select("voice_id")
        .eq("script_id", script_id);
      let recycled = 0;
      for (const row of rows ?? []) {
        const ok = await fetch(`https://api.elevenlabs.io/v1/voices/${row.voice_id}`, {
          method: "DELETE",
          headers: { "xi-api-key": ELEVENLABS_API_KEY },
        })
          .then((res) => res.ok)
          .catch(() => false);
        if (ok) recycled++;
      }
      return json({ recycled });
    }

    // Designing (preview / create) is writer-gated.
    const { data: profile } = await admin.from("users").select("roles, is_admin").eq("id", user.id).single();
    if (!((profile?.roles as string[] | null) ?? []).includes("writer")) {
      return json({ error: "Designing voices is a writer feature. Add the Writer role to your profile." }, 403);
    }

    if (body.action === "preview") {
      const description = String(body.description ?? "").trim();
      const length = chars(description).length;
      if (length < DESCRIPTION_MIN) {
        return json({ error: "Describe the voice in a bit more detail (at least 20 characters)." }, 400);
      }
      if (length > DESCRIPTION_MAX) {
        return json({ error: "That description is too long. Keep it to 1,000 characters." }, 400);
      }

      const place = await takePlace(admin, user.id);
      if (place.refused === "writer") {
        return json(
          {
            error: `You've reached today's design limit (${PREVIEWS_A_DAY}). You can design again ${untilTomorrow()}.`,
            limit: "writer",
          },
          429
        );
      }
      if (place.refused === "site") {
        console.error("design-voice: the site's preview limit is reached; ElevenLabs was not asked");
        await noteSiteLimit(admin);
        return json(
          { error: `Voice design is at its limit for today. You can design again ${untilTomorrow()}.`, limit: "site" },
          429
        );
      }

      let r: Awaited<ReturnType<typeof elPost>>;
      try {
        r = await elPost(`${EL}/design`, ELEVENLABS_API_KEY, {
          voice_description: description,
          model_id: DESIGN_MODEL,
          auto_generate_text: true,
        });
      } catch (err) {
        await giveBack(admin, place.id);
        throw err;
      }
      if (!r.ok) {
        if (!wasRefused(r.status)) await giveBack(admin, place.id);
        return json({ error: refusalText(r.body, "Voice design failed") }, 400);
      }
      const takes = Array.isArray(r.body?.previews) ? (r.body.previews as Record<string, unknown>[]) : [];
      if (!takes.length) await giveBack(admin, place.id);
      const previews = takes.map((p) => ({
        generated_voice_id: p.generated_voice_id,
        audio_base_64: p.audio_base_64,
        media_type: p.media_type ?? "audio/mpeg",
      }));
      return json({ previews, text: r.body?.text ?? "" });
    }

    if (body.action === "create") {
      const name = String(body.name ?? "").trim();
      const description = String(body.description ?? "").trim();
      const generated_voice_id = String(body.generated_voice_id ?? "");
      const script_id = String(body.script_id ?? "");
      const character = String(body.character ?? "");
      if (!name || !generated_voice_id || !script_id) {
        return json({ error: "name, generated_voice_id and script_id required" }, 400);
      }

      // Only the script's writer designs its voices (an admin too: they look
      // after the house scripts). Asked before ElevenLabs is asked for anything
      // and before a row is read or changed: without it any writer could save a
      // voice onto any script, and saving over a role deletes the voice it had.
      const { data: script } = await admin.from("scripts").select("writer_id").eq("id", script_id).single();
      if (!script) return json({ error: "Script not found" }, 404);
      if (script.writer_id !== user.id && !profile?.is_admin) {
        return json({ error: "Only the script's writer can design its voices." }, 403);
      }

      // Per-script cap. Re-designing a role that already has a custom voice is a
      // replace (it recycles that role's slot), so it never counts toward the cap.
      const CAP = 6;
      const { data: existingRows } = await admin
        .from("designed_voices")
        .select("id, voice_id, character")
        .eq("script_id", script_id);
      const rows = existingRows ?? [];
      const prior = rows.find((e) => e.character === character);
      if (!prior && rows.length >= CAP) {
        return json(
          { error: `This script already has ${CAP} custom voices — the limit. Delete one to add another.` },
          400
        );
      }

      // Here the description is a label on the saved voice, not a prompt: the
      // take is already chosen. The API wants 20 to 1,000 characters, and the
      // writer may have edited the box since the takes were made, so a short one
      // must not cost them the save.
      const label = chars(
        chars(description).length >= DESCRIPTION_MIN ? description : `${name}, a voice designed on Prelogue.`
      )
        .slice(0, DESCRIPTION_MAX)
        .join("");
      const r = await elPost(EL, ELEVENLABS_API_KEY, {
        voice_name: name,
        voice_description: label,
        generated_voice_id,
      });
      if (!r.ok) return json({ error: refusalText(r.body, "Couldn't save the voice") }, 400);
      const voice_id = typeof r.body?.voice_id === "string" ? r.body.voice_id : "";
      if (!voice_id) return json({ error: "Couldn't save the voice" }, 400);
      const savedName = typeof r.body?.name === "string" && r.body.name ? r.body.name : name;

      // Recycle the account slot the role's previous designed voice held.
      if (prior) {
        await fetch(`https://api.elevenlabs.io/v1/voices/${prior.voice_id}`, {
          method: "DELETE",
          headers: { "xi-api-key": ELEVENLABS_API_KEY },
        }).catch(() => {});
        await admin.from("designed_voices").delete().eq("id", prior.id);
      }
      await admin.from("designed_voices").insert({
        script_id,
        character,
        voice_id,
        voice_name: savedName,
        created_by: user.id,
      });

      return json({ voice_id, name: savedName });
    }

    return json({ error: "Unknown action" }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : "error" }, 500);
  }
});
