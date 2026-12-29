// Generate a scene's background bed: MUSIC (Eleven Music v2.5, instrumental
// score) or SFX (Sound Effects v3, seamless ambient loop). Writer-gated — generation
// spends real ElevenLabs credits (music ≈ 900/min, sfx = 40/sec), so unlike
// voice re-casting there is NO demo exception; visitors only ever play back
// what the writer saved.
//
// Content-addressed cache in the private `scripts` bucket:
//   ambience/{script_id}/{sha1(kind|prompt|length_ms)}.mp3
// Re-generating an unchanged prompt returns the cached file and spends nothing.
// The client saves the resulting path into scripts.ambience_config itself.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  HELD_WORDS,
  REFUSED_DESCRIPTION_WORDS,
  maySend,
  noteRefusal,
  reasonFrom,
  refusalKey,
  textRefused,
} from "../_shared/voiceRefusals.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY");
const ELEVENLABS_BASE = "https://api.elevenlabs.io/v1";
const BUCKET = "scripts";

const MUSIC_MIN_MS = 15_000;
const MUSIC_MAX_MS = 180_000;
const SFX_MIN_MS = 5_000;
const SFX_MAX_MS = 30_000; // sound-generation hard cap
const PROMPT_MAX = 500;

// The model is always named. Both endpoints still default to a model ElevenLabs
// is removing (music_v1 on 2027-01-31, eleven_text_to_sound_v2 on 2027-03-01),
// so a request that leaves model_id out stops working on those dates.
const MUSIC_MODEL = "music_v2_5";
const SFX_MODEL = "eleven_text_to_sound_v3";
// What every bed here has been stored as. The reference lists it for both
// endpoints; the music models after v1 make 48 kHz audio of their own accord.
const OUTPUT_FORMAT = "mp3_44100_128";

const clampNum = (v: unknown, d: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, typeof v === "number" && isFinite(v) ? v : d));

async function sha1(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

type Made = { ok: true; audio: Uint8Array } | { ok: false; status: number; detail: string };

/** One generation request: the audio, or the provider's refusal as text. */
async function requestAudio(url: string, key: string, body: unknown): Promise<Made> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "xi-api-key": key,
      "Content-Type": "application/json",
      Accept: "audio/mpeg",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    return { ok: false, status: res.status, detail: await res.text().catch(() => "") };
  }
  return { ok: true, audio: new Uint8Array(await res.arrayBuffer()) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { script_id, kind, prompt, length_ms } = await req.json();
    if (!script_id || typeof prompt !== "string" || !prompt.trim()) {
      return json({ error: "script_id and prompt required" }, 400);
    }
    if (kind !== "music" && kind !== "sfx") {
      return json({ error: "kind must be \"music\" or \"sfx\"" }, 400);
    }
    if (prompt.length > PROMPT_MAX) {
      return json({ error: `Prompt too long (max ${PROMPT_MAX} characters)` }, 400);
    }
    if (!ELEVENLABS_API_KEY) return json({ error: "ELEVENLABS_API_KEY not configured" }, 500);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    // Writer gate — the caller must own the script. No demo exception:
    // generation costs credits; playback of saved beds is what visitors get.
    const authHeader = req.headers.get("Authorization");
    let callerId: string | null = null;
    if (authHeader) {
      const {
        data: { user: caller },
      } = await createClient(
        Deno.env.get("SUPABASE_URL")!,
        Deno.env.get("SUPABASE_ANON_KEY")!,
        { global: { headers: { Authorization: authHeader } } }
      ).auth.getUser();
      callerId = caller?.id ?? null;
    }
    const { data: script, error: scriptErr } = await supabase
      .from("scripts")
      .select("writer_id")
      .eq("id", script_id)
      .single();
    if (scriptErr || !script) return json({ error: "Script not found" }, 404);
    if (!callerId) return json({ error: "Only the writer can generate scene music" }, 403);
    if (callerId !== script.writer_id) {
      // Admins manage the house scripts behind the daily renders.
      const { data: me } = await supabase
        .from("users")
        .select("is_admin")
        .eq("id", callerId)
        .single();
      if (!me?.is_admin) {
        return json({ error: "Only the writer can generate scene music" }, 403);
      }
    }

    const cleanPrompt = prompt.trim().replace(/\s+/g, " ");
    const ms =
      kind === "music"
        ? Math.round(clampNum(length_ms, 60_000, MUSIC_MIN_MS, MUSIC_MAX_MS))
        : Math.round(clampNum(length_ms, 20_000, SFX_MIN_MS, SFX_MAX_MS));

    const hash = await sha1(`${kind}|${cleanPrompt}|${ms}`);
    const dir = `ambience/${script_id}`;
    const filename = `${hash}.mp3`;
    const path = `${dir}/${filename}`;

    // Cached already? (Identical prompt + length ⇒ same file, zero credits.)
    const { data: existing } = await supabase.storage
      .from(BUCKET)
      .list(dir, { limit: 5, search: filename });
    const cached = (existing ?? []).some((o) => o.name === filename);

    if (!cached) {
      // The script's writer on hold: nothing of theirs goes to ElevenLabs. And
      // a description it refused for its content is not sent again (the rules
      // are in _shared/voiceRefusals.ts). A bed made already still plays. The
      // answer is a 200 with the words: the page shows a 200's words as they are.
      const writerId = script.writer_id as string;
      const refusedAs = await refusalKey(kind === "music" ? "scene music" : "scene sound", cleanPrompt);
      const may = await maySend(supabase, writerId, refusedAs);
      if (may === "held") return json({ error: HELD_WORDS, held: true });
      if (may === "refused") return json({ error: REFUSED_DESCRIPTION_WORDS, refused: true });

      let made: Made;
      if (kind === "music") {
        const body = {
          prompt: cleanPrompt,
          music_length_ms: ms,
          force_instrumental: true, // a bed under dialogue must never sing
          model_id: MUSIC_MODEL,
        };
        made = await requestAudio(
          `${ELEVENLABS_BASE}/music?output_format=${OUTPUT_FORMAT}`,
          ELEVENLABS_API_KEY,
          body
        );
        // Should the provider refuse this format for the model (a refusal makes
        // no audio and costs nothing), take the model's own MP3 rather than
        // fail: the player and the video mix read either.
        if (
          !made.ok &&
          (made.status === 400 || made.status === 422) &&
          /output_format|mp3_44100/i.test(made.detail)
        ) {
          console.warn(
            `ambience music: ${OUTPUT_FORMAT} refused for ${MUSIC_MODEL} (${made.status}); asking for the model's own format`
          );
          made = await requestAudio(`${ELEVENLABS_BASE}/music`, ELEVENLABS_API_KEY, body);
        }
      } else {
        made = await requestAudio(
          `${ELEVENLABS_BASE}/sound-generation?output_format=${OUTPUT_FORMAT}`,
          ELEVENLABS_API_KEY,
          {
            text: cleanPrompt,
            duration_seconds: ms / 1000,
            loop: true, // seamless loop for room tone / weather beds
            model_id: SFX_MODEL,
          }
        );
      }
      if (!made.ok) {
        console.error(`ambience ${kind} TTS ${made.status}: ${made.detail.slice(0, 300)}`);
        let said: unknown = null;
        try {
          said = JSON.parse(made.detail);
        } catch {
          // not JSON: no code to read
        }
        const reason = reasonFrom(said);
        if (textRefused(made.status, reason)) {
          await noteRefusal(
            supabase,
            {
              text_hash: refusedAs,
              script_id,
              writer_id: writerId,
              voice_id: kind === "music" ? "scene music" : "scene sound",
              chars: cleanPrompt.length,
              reason,
            },
            "ambience"
          );
          return json({ error: REFUSED_DESCRIPTION_WORDS, refused: true });
        }
        return json({ error: `Generation failed (${made.status})` }, 502);
      }
      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .upload(path, made.audio, { contentType: "audio/mpeg", upsert: true });
      if (upErr) {
        console.error("ambience upload error:", upErr.message);
        return json({ error: "Couldn't store the audio" }, 500);
      }
    }

    const { data: signed } = await supabase.storage.from(BUCKET).createSignedUrl(path, 3600);
    if (!signed?.signedUrl) return json({ error: "Couldn't sign the audio" }, 500);

    return json({ path, url: signed.signedUrl, cached, kind, length_ms: ms });
  } catch (err) {
    console.error("generate-scene-ambience error:", err);
    return json({ error: "Internal error", details: String(err) }, 500);
  }
});
