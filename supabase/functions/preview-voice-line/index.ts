// Preview ONE line of a script with specific ElevenLabs voice settings.
// Content-addressed exactly like generate-voice-cues (voice-cues/audio/
// {voiceId}/{sha1(text)}{settingsTag}.mp3), so a preview primes the read's
// cache: the full read later reuses the same file at zero extra TTS cost.
//
// Guards: only the script's writer (or anyone on the public demo) may preview —
// same rule as voice re-casting. Locked scripts only preview lines inside the
// free window, so this can't be used to voice a whole script line-by-line free.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  EMOTION_MODEL,
  EMOTION_MODEL_BEFORE,
  PLAIN_MODEL,
  emotionLine,
  isAudio,
  speechRequest,
} from "../_shared/speech.ts";
import {
  HELD_WORDS,
  REFUSED_LINE_WORDS,
  maySend,
  noteRefusal,
  reasonFrom,
  textRefused,
} from "../_shared/voiceRefusals.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const ELEVENLABS_API_KEY = Deno.env.get("ELEVENLABS_API_KEY");
const ELEVENLABS_BASE = "https://api.elevenlabs.io/v1";

const DEMO_SCRIPT_ID = "b0078900-0000-4000-8000-000000000009";
// Locked scripts voice nothing (the demo is the free tryout) — line previews
// on your own script are part of the paid unlock. Must match generate-voice-cues.
const FREE_PREVIEW_LIMIT = 0;
const BUCKET = "scripts";

const DEFAULT_NARRATOR = "onwK4e9ZLuTAKqWW03F9"; // Daniel
const FALLBACK_VOICES = [
  "pNInz6obpgDQGcFmaJgB", // Adam
  "EXAVITQu4vr4xnSDxMaL", // Bella
  "VR6AewLTigWG4xSOukaG", // Arnold
  "jBpfuIE2acCO8z3wKNLl", // Gigi
  "onwK4e9ZLuTAKqWW03F9", // Daniel
];

const DEFAULT_SETTINGS = { stability: 0.5, similarity_boost: 0.75, style: 0, speed: 1.0 };
const clampNum = (v: unknown, d: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, typeof v === "number" && isFinite(v) ? v : d));

// Audio-tag emotions (must mirror generate-voice-cues exactly so the preview
// file is the same content-addressed file the full read plays). Which model
// voices them, and what their clips are called, is in _shared/speech.ts.
const EMOTIONS = new Set([
  "angry", "annoyed", "appalled", "calm", "cheerfully", "crying", "curious",
  "deadpan", "dramatically", "excited", "frustrated", "happy", "laughing",
  "mischievously", "muttering", "nervous", "sad", "sarcastic", "scared",
  "shouts", "sighs", "surprised", "thoughtful", "tired", "warmly", "whispers",
]);

function normalizeText(t: string): string {
  return (t || "").replace(/\s+/g, " ").trim();
}

async function sha1(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function fallbackVoiceForName(name: string): string {
  let h = 0;
  const key = (name || "").toUpperCase();
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return FALLBACK_VOICES[h % FALLBACK_VOICES.length];
}

// Strip screenplay speaker extensions — "(V.O.)", "(O.S.)", "(CONT'D)" — so a
// character's voice resolves the same regardless (matches generate-voice-cues).
function baseCharName(name?: string): string {
  return (name || "").replace(/(\s*\([^)]*\))+\s*$/g, "").trim();
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { script_id, element_index, voice_id, settings } = await req.json();
    if (!script_id || typeof element_index !== "number" || element_index < 0) {
      return json({ error: "script_id and element_index required" }, 400);
    }
    if (!ELEVENLABS_API_KEY) return json({ error: "ELEVENLABS_API_KEY not configured" }, 500);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: script, error: scriptErr } = await supabase
      .from("scripts")
      .select("parsed_json, voice_config, writer_id, full_read_unlocked")
      .eq("id", script_id)
      .single();
    if (scriptErr || !script) return json({ error: "Script not found" }, 404);

    // Writer-or-demo gate (same as voice re-casting in generate-voice-cues).
    if (script_id !== DEMO_SCRIPT_ID) {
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
      if (!callerId || callerId !== script.writer_id) {
        return json({ error: "Only the writer can preview voice settings" }, 403);
      }
    }

    // Locate the element by GLOBAL index (same walk as generate-voice-cues) and
    // its ordinal among voiced entries (for the free-preview gate).
    const scenes: any[] = (script.parsed_json as any)?.scenes ?? [];
    let globalIdx = 0;
    let voicedOrdinal = 0;
    let target: { type: string; character: string | null; text: string } | null = null;
    outer: for (const scene of scenes) {
      for (const el of scene.elements ?? []) {
        const myIndex = globalIdx++;
        const norm = normalizeText(el.text);
        const voiced = (el.type === "dialogue" || el.type === "action") && !!norm;
        if (voiced) voicedOrdinal++;
        if (myIndex === element_index) {
          if (!voiced) return json({ error: "That line isn't a spoken element" }, 400);
          target = { type: el.type, character: el.character_name ?? null, text: norm };
          break outer;
        }
      }
    }
    if (!target) return json({ error: "Line not found" }, 404);

    if (!script.full_read_unlocked && voicedOrdinal > FREE_PREVIEW_LIMIT) {
      return json({ error: "Unlock the full read to hear your script's lines" }, 403);
    }

    // Voice: explicit (the picker's current, possibly-unsaved selection) or
    // resolved from the saved config the way generate-voice-cues would.
    const cfg = (script.voice_config as any) || {};
    let vid: string | null = typeof voice_id === "string" ? voice_id : null;
    if (vid && !/^[A-Za-z0-9]{8,48}$/.test(vid)) return json({ error: "Invalid voice_id" }, 400);
    if (!vid) {
      if (cfg.mode === "single") {
        vid = cfg.single_voice_id || cfg.narrator_voice_id || FALLBACK_VOICES[0];
      } else if (target.type === "action") {
        vid = cfg.narrator_voice_id || DEFAULT_NARRATOR;
      } else {
        const key = baseCharName(target.character).toUpperCase();
        vid = (cfg.characters || {})[key] || fallbackVoiceForName(key);
      }
    }

    // Settings → TTS body + cache tag (identical scheme to generate-voice-cues).
    const raw = (settings as Record<string, unknown>) || {};
    const emotionRaw = typeof raw.emotion === "string" ? raw.emotion.toLowerCase() : "";
    const emotion = EMOTIONS.has(emotionRaw) ? emotionRaw : undefined;
    const s = {
      stability: clampNum(raw.stability, DEFAULT_SETTINGS.stability, 0, 1),
      similarity_boost: clampNum(raw.similarity_boost, DEFAULT_SETTINGS.similarity_boost, 0, 1),
      style: clampNum(raw.style, DEFAULT_SETTINGS.style, 0, 1),
      speed: clampNum(raw.speed, DEFAULT_SETTINGS.speed, 0.7, 1.2),
    };
    let body: Record<string, number>;
    let tag: string;
    // An emotion line only: the tag a clip from the model before carries.
    let tagBefore: string | null = null;
    let model = PLAIN_MODEL;
    let ttsText = target.text;
    if (emotion) {
      // Modal stability, no style/speed; the "[tag] " prefix directs delivery.
      const line = emotionLine(emotion, s.stability, s.similarity_boost);
      body = line.settings;
      tag = line.tag;
      tagBefore = line.tagBefore;
      model = EMOTION_MODEL;
      ttsText = `${line.prefix}${target.text}`;
    } else {
      const isDefault =
        s.stability === DEFAULT_SETTINGS.stability &&
        s.similarity_boost === DEFAULT_SETTINGS.similarity_boost &&
        s.style === DEFAULT_SETTINGS.style &&
        s.speed === DEFAULT_SETTINGS.speed;
      body = {
        stability: s.stability,
        similarity_boost: s.similarity_boost,
      };
      if (s.style !== DEFAULT_SETTINGS.style) body.style = s.style;
      if (s.speed !== DEFAULT_SETTINGS.speed) body.speed = s.speed;
      tag = isDefault
        ? ""
        : `_s${Math.round(s.stability * 100)}b${Math.round(s.similarity_boost * 100)}y${Math.round(
            s.style * 100
          )}v${Math.round(s.speed * 100)}`;
    }

    const hash = await sha1(target.text);
    const clipNamed = (t: string) => ({
      key: `${vid}/${hash}${t}`,
      path: `voice-cues/audio/${vid}/${hash}${t}.mp3`,
    });
    // The clip the current model makes of this line, and (an emotion line) the
    // one the model before made: the read plays either, the current one first.
    const clip = clipNamed(tag);
    const clipBefore = tagBefore ? clipNamed(tagBefore) : null;

    // Cached already? (Preview replays and prior generations are free.) Checks
    // the same voice_audio_cache index generate-voice-cues uses, so a clip made
    // here is never re-made — and paid for — there.
    const { data: cacheRows } = await supabase
      .from("voice_audio_cache")
      .select("key")
      .in("key", clipBefore ? [clip.key, clipBefore.key] : [clip.key]);
    const have = new Set((cacheRows ?? []).map((r: { key: string }) => r.key));
    // What is played back: the clip there already, or the one about to be made.
    let playing = have.has(clip.key) ? clip : clipBefore && have.has(clipBefore.key) ? clipBefore : null;
    const cached = !!playing;

    if (!cached) {
      // A writer on hold sends nothing to the provider, and a line it refused
      // for its content is never sent again, on any voice (the rules are in
      // _shared/voiceRefusals.ts). Asked before anything is charged. A clip
      // that is there already still plays: that sends nothing. The demo is the
      // studio's own script and is never held.
      const writerId = script.writer_id as string;
      const may = await maySend(supabase, script_id === DEMO_SCRIPT_ID ? null : writerId, hash);
      if (may === "held") return json({ error: HELD_WORDS, held: true });
      if (may === "refused") return json({ error: REFUSED_LINE_WORDS, refused: true });

      // Credits: a single line is well under one credit, so accumulate preview
      // characters on the writer and only debit per full 1,000. Auditioning a
      // dozen voices on one line costs ~2 credits, not 12. Cached previews are
      // free (this whole branch is the cache-miss path). Demo is exempt.
      if (script_id !== DEMO_SCRIPT_ID) {
        const CHARS_PER_CREDIT = 1000;
        const payerId = script.writer_id as string;
        const { data: payer } = await supabase
          .from("users")
          .select("credits_balance, credits_preview_chars")
          .eq("id", payerId)
          .single();
        const balance = payer?.credits_balance ?? 0;
        const carried = (payer?.credits_preview_chars ?? 0) + ttsText.length;
        const owed = Math.floor(carried / CHARS_PER_CREDIT);
        if (owed > 0 && balance < owed) {
          return json({ error: "insufficient_credits", needed: owed, balance }, 402);
        }
        if (owed > 0) {
          await supabase.rpc("spend_credits", {
            p_user: payerId,
            p_credits: owed,
            p_reason: "preview",
            p_ref: script_id,
          });
        }
        await supabase
          .from("users")
          .update({ credits_preview_chars: carried % CHARS_PER_CREDIT })
          .eq("id", payerId);
      }

      // Demo previews share the daily server-side character budget with
      // generate-voice-cues (demo_tts_usage) — the localStorage cap alone is
      // trivially bypassed with curl.
      const todayKey = new Date().toISOString().slice(0, 10);
      if (script_id === DEMO_SCRIPT_ID) {
        // Same budget as generate-voice-cues (see the comment there): sized
        // against the 600k-credit/month plan at 0.5 credits per character.
        const { data: rows } = await supabase
          .from("demo_tts_usage")
          .select("day, chars")
          .gte("day", `${todayKey.slice(0, 7)}-01`);
        const today = (rows ?? []).find((r: { day: string }) => r.day === todayKey)?.chars ?? 0;
        const month = (rows ?? []).reduce(
          (n: number, r: { chars: number }) => n + (r.chars ?? 0),
          0
        );
        if (today >= 12_000 || month >= 150_000) {
          return json({ error: "The demo has hit its voice budget — try again later." }, 429);
        }
      }
      // One request of one model: the clip, or the status it was refused with
      // and the provider's reason (its code and words, never the line's).
      type No = { status: number; reason: string };
      const isNo = (answer: Uint8Array | No): answer is No => !(answer instanceof Uint8Array);
      const ask = async (askModel: string): Promise<Uint8Array | No> => {
        const request = speechRequest(ELEVENLABS_BASE, vid!, {
          text: ttsText,
          model: askModel,
          settings: body,
        });
        const res = await fetch(request.url, {
          method: "POST",
          headers: {
            "xi-api-key": ELEVENLABS_API_KEY,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
          },
          body: JSON.stringify(request.body),
        });
        if (!res.ok) return { status: res.status, reason: reasonFrom(await res.json().catch(() => null)) };
        const bytes = new Uint8Array(await res.arrayBuffer());
        // "Fine", with nothing to play, is not a clip (and is never stored).
        return isAudio(res.headers.get("content-type"), bytes.byteLength) ? bytes : { status: res.status, reason: "" };
      };
      playing = clip;
      let made: Uint8Array | No;
      if (clipBefore) {
        // An emotion line: whatever the current model answers that isn't a
        // clip (0: no answer at all), the model before is asked for the line,
        // as generate-voice-cues does, and the clip takes that model's name.
        // Unless it was the words that were refused: the model before would be
        // sent the same words.
        made = await ask(model).catch((): No => ({ status: 0, reason: "" }));
        if (isNo(made) && !textRefused(made.status, made.reason)) {
          console.error(`preview ${model} ${made.status} for ${clip.path}; asking ${EMOTION_MODEL_BEFORE}`);
          playing = clipBefore;
          made = await ask(EMOTION_MODEL_BEFORE);
        }
      } else {
        made = await ask(model);
      }
      if (isNo(made)) {
        if (textRefused(made.status, made.reason)) {
          // Final: remembered, the team told, no other voice or model asked.
          console.error(
            `preview TTS ${made.status} for ${playing.path}: the text was refused (${made.reason.split(" ")[0]})`
          );
          await noteRefusal(
            supabase,
            {
              text_hash: hash,
              script_id,
              writer_id: writerId,
              voice_id: vid!,
              chars: target.text.length,
              reason: made.reason,
            },
            "preview",
            { canHold: script_id !== DEMO_SCRIPT_ID }
          );
          return json({ error: REFUSED_LINE_WORDS, refused: true });
        }
        console.error(`preview TTS ${made.status} for ${playing.path}`);
        return json({ error: `Voice generation failed (${made.status})` }, 502);
      }
      const { error: upErr } = await supabase.storage
        .from(BUCKET)
        .upload(playing.path, made, { contentType: "audio/mpeg", upsert: true });
      if (upErr) {
        console.error("preview upload error:", upErr.message);
        return json({ error: "Couldn't store the preview" }, 500);
      }
      await supabase
        .from("voice_audio_cache")
        .upsert(
          { key: playing.key, voice_id: vid, path: playing.path, chars: ttsText.length },
          { onConflict: "key" }
        );
      if (script_id === DEMO_SCRIPT_ID) {
        const { data: cur } = await supabase
          .from("demo_tts_usage")
          .select("chars")
          .eq("day", todayKey)
          .maybeSingle();
        await supabase
          .from("demo_tts_usage")
          .upsert({ day: todayKey, chars: (cur?.chars ?? 0) + ttsText.length });
      }
    }

    const { data: signed } = await supabase.storage
      .from(BUCKET)
      .createSignedUrl(playing!.path, 3600);
    if (!signed?.signedUrl) return json({ error: "Couldn't sign the preview" }, 500);

    return json({
      url: signed.signedUrl,
      cached,
      voice_id: vid,
      element_index,
      text_preview: target.text.slice(0, 60),
    });
  } catch (err) {
    console.error("preview-voice-line error:", err);
    return json({ error: "Internal error", details: String(err) }, 500);
  }
});
