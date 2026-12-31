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
//
// A new bed is paid for by the studio and costs the writer nothing, so what one
// account, and the whole site, can make in a month has a limit ("The limits",
// below). The count is kept in the database and asked before ElevenLabs is; a
// bed on file already is handed back without being counted.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { inBackground, raiseAlert } from "../_shared/opsAlert.ts";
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
// ElevenLabs takes at most 450 characters for a sound effect and answers
// "text_too_long" past that. The page used to suggest and send up to 500, so an
// ambience for a scene that opens on a long paragraph failed (seen 2026-12-31).
// The page keeps to 450 now (apps/web/lib/ambiencePrompt.ts has the same
// number and the same cut: keep them in step); a longer one that still arrives,
// from a page loaded before that, is made from its first 450 and not refused.
const SFX_PROMPT_MAX = 450;

/**
 * The first `max` characters of a clean description, ending on a whole word
 * when one ends within the last forty; a description that fits is returned as
 * it is. Counted by character, so a pair that makes one character is never split.
 */
function fitDescription(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const head = chars.slice(0, max);
  if (chars[max] === " ") return head.join("").trimEnd();
  const lastSpace = head.lastIndexOf(" ");
  return (lastSpace > 0 && lastSpace >= max - 40 ? head.slice(0, lastSpace) : head).join("").trimEnd();
}

// The model is always named. Both endpoints still default to a model ElevenLabs
// is removing (music_v1 on 2027-01-31, eleven_text_to_sound_v2 on 2027-03-01),
// so a request that leaves model_id out stops working on those dates.
const MUSIC_MODEL = "music_v2_5";
const SFX_MODEL = "eleven_text_to_sound_v3";
// What every bed here has been stored as. The reference lists it for both
// endpoints; the music models after v1 make 48 kHz audio of their own accord.
const OUTPUT_FORMAT = "mp3_44100_128";

// ── The limits ──────────────────────────────────────────────────────────────
// What a new bed costs at ElevenLabs, in its credits, by the estimate the page
// shows beside the button (AmbienceManager.tsx has the same two numbers).
const MUSIC_CREDITS_PER_MIN = 900;
const SFX_CREDITS_PER_SEC = 40;
const costOf = (kind: "music" | "sfx", ms: number) =>
  kind === "music"
    ? Math.round((MUSIC_CREDITS_PER_MIN * ms) / 60_000)
    : Math.round((SFX_CREDITS_PER_SEC * ms) / 1000);
// How much of that one account, and all accounts together, may come to in a
// calendar month (UTC). The studio pays for a bed and the writer does not, an
// account costs nothing to make, and these are the credits every read is
// voiced with: so the count is kept in the database (migration
// scene_music_limit) and asked before ElevenLabs is. With no answer from it, no
// bed is made. A request is given while the count is under the limit, so the
// most a month comes to is the limit and one bed more. An admin's beds (the
// studio's own account, which looks after the house scripts) are not counted.
const WRITER_CREDITS_A_MONTH = 9_000; // about ten minutes of music
const SITE_CREDITS_A_MONTH = 36_000; // about forty

/** The month the count is kept for: its first instant, UTC. */
const monthStart = (now = Date.now()) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
};
/** The month the count is kept for, in words: "December". */
const monthName = (now = Date.now()) =>
  monthStart(now).toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
/** The day the count starts again, in words: "January 1". */
const nextMonth = (now = Date.now()) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
};

// What the writer is told. The page shows these as they are.
const writerLimitWords = (now = Date.now()) =>
  `You’ve reached this month’s limit for new music and ambience. What you’ve made still plays, and you can generate again on ${nextMonth(now)}. Write to hello@prelogue.studio if you need more.`;
const SITE_LIMIT_WORDS =
  "New music and ambience are at the site’s limit for this month. What you’ve made still plays. Write to hello@prelogue.studio if you need more.";
const NO_COUNT_WORDS = "New music and ambience can’t be made just now. Try again in a little while.";
const TOO_LONG_WORDS = "The sound service found this description too long. Shorten it and generate again.";

// deno-lint-ignore no-explicit-any
type Client = any;

type Place =
  | { given: true; id: string; used: number; siteUsed: number }
  | { given: false; limit: "writer" | "site" | "unknown"; used: number; siteUsed: number };

/**
 * Takes a place in the month's count for one new bed, or says which limit is
 * reached. "unknown": the count gave no answer (its SQL not run, the database
 * not answering). No bed is made then: without a count there is no limit.
 */
async function takePlace(
  supabase: Client,
  bed: { user: string; script: string; kind: "music" | "sfx"; ms: number; credits: number }
): Promise<Place> {
  try {
    const { data, error } = await supabase.rpc("claim_scene_music", {
      p_user: bed.user,
      p_script: bed.script,
      p_kind: bed.kind,
      p_length_ms: bed.ms,
      p_credits: bed.credits,
      p_since: monthStart().toISOString(),
      p_user_cap: WRITER_CREDITS_A_MONTH,
      p_site_cap: SITE_CREDITS_A_MONTH,
    });
    const used = Number(data?.used);
    const siteUsed = Number(data?.site_used);
    if (!error && isFinite(used) && isFinite(siteUsed)) {
      if (data.ok === true && typeof data.id === "string" && data.id) {
        return { given: true, id: data.id, used, siteUsed };
      }
      if (data.ok === false && (data.limit === "writer" || data.limit === "site")) {
        return { given: false, limit: data.limit, used, siteUsed };
      }
    }
    console.error(
      "ambience: the month's count gave no answer; ElevenLabs was not asked:",
      String(error?.code ?? ""),
      String(error?.message ?? "an answer that could not be read").slice(0, 160)
    );
  } catch (err) {
    console.error(
      "ambience: the month's count gave no answer; ElevenLabs was not asked:",
      String((err as Error)?.message ?? err).slice(0, 160)
    );
  }
  return { given: false, limit: "unknown", used: 0, siteUsed: 0 };
}

/** No bed came of the request, and not because it was refused: its place goes back. */
async function giveBack(supabase: Client, id: string | null): Promise<void> {
  if (!id) return;
  try {
    const { error } = await supabase.from("scene_music_generations").delete().eq("id", id);
    if (error) console.warn("ambience: a place was not given back:", String(error.message ?? "").slice(0, 120));
  } catch (err) {
    console.warn("ambience: a place was not given back:", String((err as Error)?.message ?? err).slice(0, 120));
  }
}

/**
 * A request ElevenLabs refused keeps its place, so that a description it will
 * not take cannot be sent without end: a refusal costs nothing there, but
 * repeated ones are what it warned the studio about on Dec 28, 2026. One it
 * could not answer, was too busy for, or turned away over the studio's own
 * account (its key, its credits, its bill) gives the place back: none of that
 * is the writer's doing. Nor is one it found too long: the lengths asked for
 * here are the studio's to keep right.
 */
function keepsPlace(status: number, reason: string): boolean {
  if (textRefused(status, reason)) return true;
  if (lengthRefused(status, reason)) return false;
  if (status === 401 || status === 402 || /quota|credit|payment|subscription/i.test(reason)) return false;
  return status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429;
}

/**
 * True when ElevenLabs refused a description for its length (a limit here is
 * out of date). Its words on 2026-12-31: status "invalid_text_length", code
 * "text_too_long", "Invalid text length received, expected a maximum number of
 * 450 characters but received 500 characters."
 */
function lengthRefused(status: number, reason: string): boolean {
  return (status === 400 || status === 422) && /text_too_long|invalid[ _]text[ _]length/i.test(reason);
}

const easternNow = () =>
  new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" });

/**
 * An account has used its month: the team is told, once for that account and
 * month (the month is in the alert's name, so the next month's is not taken
 * for a repeat). It is a writer who likes the feature or somebody spending
 * the studio's credits, and either is worth knowing.
 */
function tellWriterLimit(supabase: Client, userId: string, used: number) {
  inBackground(
    raiseAlert(supabase, {
      name: `Scene music limit ${userId.slice(0, 8)} (${monthName()})`,
      quietMinutes: 31 * 24 * 60,
      message: [
        "A writer has reached the month's limit for new scene music and ambience.",
        "",
        `At ${easternNow()} ET, account ${userId}: ${used} ElevenLabs credits' worth this month (one account's limit is ${WRITER_CREDITS_A_MONTH}, the whole site's ${SITE_CREDITS_A_MONTH}). ` +
          `They are told they can generate again on ${nextMonth()}, and to write to hello@prelogue.studio if they need more. What they have made still plays.`,
        "",
        "It is a writer who likes the feature, or somebody spending the studio's credits. To see what they made:",
        `  select created_at, script_id, kind, length_ms, credits from public.scene_music_generations where user_id = '${userId}' order by created_at;`,
        "To give them their month back (the beds they made stay):",
        `  delete from public.scene_music_generations where user_id = '${userId}' and created_at >= '${monthStart().toISOString()}';`,
      ].join("\n"),
    })
  );
}

/** The whole site has used its month: the team is told, at most once a day while writers keep asking. */
function tellSiteLimit(supabase: Client, siteUsed: number) {
  const since = monthStart().toISOString();
  inBackground(
    raiseAlert(supabase, {
      name: "Scene music limit (site)",
      quietMinutes: 24 * 60,
      message: [
        "New scene music and ambience have reached the site's limit for the month.",
        "",
        `At ${easternNow()} ET, all accounts together: ${siteUsed} ElevenLabs credits' worth this month (the site's limit is ${SITE_CREDITS_A_MONTH}, one account's ${WRITER_CREDITS_A_MONTH}). ` +
          `Writers who ask for a new bed are told it is at the site's limit and to write to hello@prelogue.studio. What they have made still plays. ElevenLabs is asked for no more until ${nextMonth()}.`,
        "",
        "It means several writers used it in one month, or somebody making accounts to spend the studio's credits. To see who made what:",
        `  select user_id, count(*) as beds, sum(credits) as credits, max(created_at) as latest from public.scene_music_generations where created_at >= '${since}' group by user_id order by credits desc;`,
        "To open it again sooner, raise SITE_CREDITS_A_MONTH in generate-scene-ambience and deploy it, or give an account its month back (the beds it made stay):",
        `  delete from public.scene_music_generations where user_id = '<the account>' and created_at >= '${since}';`,
      ].join("\n"),
    })
  );
}

/** The count is not answering, so no bed can be made: the team is told, at most once a day. */
function tellNoCount(supabase: Client) {
  inBackground(
    raiseAlert(supabase, {
      name: "Scene music count not answering",
      quietMinutes: 24 * 60,
      message: [
        "A writer asked for new scene music or ambience and none was made: the month's count could not be asked.",
        "",
        `At ${easternNow()} ET generate-scene-ambience got no answer from public.claim_scene_music. Without a count there is no limit, so it does not ask ElevenLabs. The writer is told to try again in a little while. What they have made still plays.`,
        "",
        "If the function was deployed just now, its SQL has not been run (supabase/migrations/20261229120000_scene_music_limit.sql). Otherwise the function's log has the database's answer.",
      ].join("\n"),
    })
  );
}

/** A place that stays taken may be the one that uses up a month: say so then, not at the next request. */
function tellIfReached(supabase: Client, userId: string, place: { used: number; siteUsed: number }) {
  if (place.used >= WRITER_CREDITS_A_MONTH) tellWriterLimit(supabase, userId, place.used);
  if (place.siteUsed >= SITE_CREDITS_A_MONTH) tellSiteLimit(supabase, place.siteUsed);
}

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

/** Asks ElevenLabs for the bed: the audio, or its refusal as text. */
async function askForBed(kind: "music" | "sfx", prompt: string, ms: number, key: string): Promise<Made> {
  if (kind === "music") {
    const body = {
      prompt,
      music_length_ms: ms,
      force_instrumental: true, // a bed under dialogue must never sing
      model_id: MUSIC_MODEL,
    };
    const made = await requestAudio(`${ELEVENLABS_BASE}/music?output_format=${OUTPUT_FORMAT}`, key, body);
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
      return await requestAudio(`${ELEVENLABS_BASE}/music`, key, body);
    }
    return made;
  }
  return await requestAudio(`${ELEVENLABS_BASE}/sound-generation?output_format=${OUTPUT_FORMAT}`, key, {
    text: prompt,
    duration_seconds: ms / 1000,
    loop: true, // seamless loop for room tone / weather beds
    model_id: SFX_MODEL,
  });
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
    let callerIsAdmin: boolean | null = null; // not asked yet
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
      callerIsAdmin = true;
    }

    const wholePrompt = prompt.trim().replace(/\s+/g, " ");
    // An ambience is made from what ElevenLabs takes of its description. The
    // bed's name on file and the refusal rules go by what is sent.
    const cleanPrompt = kind === "sfx" ? fitDescription(wholePrompt, SFX_PROMPT_MAX) : wholePrompt;
    if (cleanPrompt !== wholePrompt) {
      console.log(
        `ambience: a sound description of ${Array.from(wholePrompt).length} characters is made from its first ${Array.from(cleanPrompt).length}`
      );
    }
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

      // The month's limits: asked after the refusal rules and before
      // ElevenLabs. These answers too are 200s with the words. An admin's
      // beds are not counted (an account that can't be read is counted).
      if (callerIsAdmin === null) {
        const { data: me } = await supabase
          .from("users")
          .select("is_admin")
          .eq("id", callerId)
          .maybeSingle();
        callerIsAdmin = me?.is_admin === true;
      }
      let place: { id: string; used: number; siteUsed: number } | null = null;
      if (!callerIsAdmin) {
        const credits = costOf(kind, ms);
        const asked = await takePlace(supabase, { user: callerId, script: script_id, kind, ms, credits });
        if (!asked.given) {
          if (asked.limit === "writer") {
            tellWriterLimit(supabase, callerId, asked.used);
            return json({ error: writerLimitWords(), limit: "writer" });
          }
          if (asked.limit === "site") {
            console.error("ambience: the site's limit for the month is reached; ElevenLabs was not asked");
            tellSiteLimit(supabase, asked.siteUsed);
            return json({ error: SITE_LIMIT_WORDS, limit: "site" });
          }
          tellNoCount(supabase);
          return json({ error: NO_COUNT_WORDS });
        }
        place = asked;
        console.log(
          `ambience: a new ${kind} bed of ${ms / 1000}s counted as ${credits} credits ` +
            `(the account's month: ${asked.used} of ${WRITER_CREDITS_A_MONTH}; the site's: ${asked.siteUsed} of ${SITE_CREDITS_A_MONTH})`
        );
      }

      let made: Made;
      try {
        made = await askForBed(kind, cleanPrompt, ms, ELEVENLABS_API_KEY);
      } catch (err) {
        // ElevenLabs could not be reached: no bed, and the place goes back.
        await giveBack(supabase, place?.id ?? null);
        throw err;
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
        if (place) {
          if (keepsPlace(made.status, reason)) tellIfReached(supabase, callerId, place);
          else await giveBack(supabase, place.id);
        }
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
        // A 200 with the words, like the other answers the page shows as they are.
        if (lengthRefused(made.status, reason)) return json({ error: TOO_LONG_WORDS, too_long: true });
        return json({ error: `Generation failed (${made.status})` }, 502);
      }
      // The bed is made and paid for: its place stays whatever happens next.
      if (place) tellIfReached(supabase, callerId, place);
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
