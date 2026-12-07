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
 * ElevenLabs Voice Design — writers craft a custom voice for a character from a
 * text prompt. Two actions:
 *   preview: { action:"preview", description }  -> { previews:[{generated_voice_id, audio_base_64, media_type}], text }
 *   create:  { action:"create", name, description, generated_voice_id } -> { voice_id, name }
 * Writer-gated (the caller must have the 'writer' role).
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
    const { data: profile } = await admin.from("users").select("roles").eq("id", user.id).single();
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
      const r = await elPost(`${EL}/design`, ELEVENLABS_API_KEY, {
        voice_description: description,
        model_id: DESIGN_MODEL,
        auto_generate_text: true,
      });
      if (!r.ok) return json({ error: refusalText(r.body, "Voice design failed") }, 400);
      const takes = Array.isArray(r.body?.previews) ? (r.body.previews as Record<string, unknown>[]) : [];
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
