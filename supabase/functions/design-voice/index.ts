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
// Voices whose row is gone. The database notes them (migration voices_to_free: a
// trigger on designed_voices writes each one down, however its row went) and
// they are deleted at ElevenLabs from here: when the site asks after it deletes
// a script (action "free"), and before a voice is saved, which is when a place
// on the account is needed.
const FREE_AT_ONCE = 25; // the most voices one run deletes
const FREE_BEFORE_A_SAVE = 6; // the most a writer's save waits for…
const FREE_WAIT_MS = 6_000; // …and after how long it starts no other (one under way is let finish)
const FREE_TRIES = 8; // after so many refusals a voice is left for a person to look at
const FREE_AGAIN_MS = 10 * 60_000; // one that could not be freed is not tried again sooner
const EL_ANSWER_MS = 8_000; // how long ElevenLabs gets to answer a delete or a list
const VOICES = "https://api.elevenlabs.io/v1/voices";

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
 * Deletes one voice at ElevenLabs, which gives its place on the account back.
 * "gone": it was not there to delete, which serves as well. "kept": ElevenLabs
 * did not delete it (busy, down, the key refused), with what it answered.
 */
async function freeVoice(
  key: string,
  voiceId: string
): Promise<{ outcome: "freed" | "gone" | "kept"; answer: string }> {
  try {
    const res = await fetch(`${VOICES}/${encodeURIComponent(voiceId)}`, {
      method: "DELETE",
      headers: { "xi-api-key": key },
      signal: AbortSignal.timeout(EL_ANSWER_MS),
    });
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return { outcome: "freed", answer: String(res.status) };
    }
    const body = await res.json().catch(() => null);
    const detail = (body as { detail?: unknown } | null)?.detail as Record<string, unknown> | null | undefined;
    // The API names an error in "code" ("status" is its older name for the same word).
    const word = String((detail && typeof detail === "object" ? detail.code ?? detail.status : "") ?? "")
      .replace(/[^A-Za-z0-9_]/g, "")
      .slice(0, 40);
    const gone = res.status === 404 || word === "voice_not_found" || word === "voice_does_not_exist";
    return { outcome: gone ? "gone" : "kept", answer: `${res.status} ${word}`.trim() };
  } catch {
    return { outcome: "kept", answer: "no answer" };
  }
}

/** A voice this function has itself just deleted needs no place on the list of voices to free. */
async function forget(admin: Admin, voiceId: string): Promise<void> {
  try {
    await admin.from("voices_to_free").delete().eq("voice_id", voiceId);
  } catch {
    // Left on the list, it is found gone on the next run and taken off then.
  }
}

/**
 * Marks a voice as this run's to delete. Two runs can start together (two
 * scripts deleted one after the other, a save while a delete is being followed
 * up) and read the same list: the mark is written only if nobody has marked the
 * voice since this run read it, so one run gets the voice and the other leaves
 * it alone, and ElevenLabs is asked once.
 */
async function takeForThisRun(
  admin: Admin,
  row: { voice_id: string; last_tried_at: string | null },
  tried: string
): Promise<boolean> {
  const mark = admin.from("voices_to_free").update({ last_tried_at: tried }).eq("voice_id", row.voice_id);
  const { data, error } = await (row.last_tried_at
    ? mark.eq("last_tried_at", row.last_tried_at)
    : mark.is("last_tried_at", null)
  ).select("voice_id");
  return !error && Array.isArray(data) && data.length === 1;
}

type FreeRun = { freed: number; gone: number; kept: number; held: number };

/**
 * Deletes, at ElevenLabs, the voices the database has noted as having lost
 * their row: never tried first, then the longest untried. A voice a script's
 * cast still names, or a role still holds, is not deleted (the picker lists
 * every voice on the account, so a designed voice can be in another script's
 * cast); it is looked at again later. So is one ElevenLabs would not delete,
 * up to FREE_TRIES times. `again` tries everything on the list now, whatever
 * was tried before.
 *
 * Nothing here can fail its caller: with the list's SQL not yet run, or the
 * database or ElevenLabs not answering, nothing is freed and the list is left
 * as it was.
 */
async function freeWaiting(
  admin: Admin,
  key: string,
  opts: { limit: number; waitMs?: number; again?: boolean }
): Promise<FreeRun> {
  const run: FreeRun = { freed: 0, gone: 0, kept: 0, held: 0 };
  const started = Date.now();
  try {
    let ask = admin.from("voices_to_free").select("voice_id, attempts, last_tried_at");
    if (!opts.again) ask = ask.lt("attempts", FREE_TRIES);
    const { data, error } = await ask
      .order("last_tried_at", { ascending: true, nullsFirst: true })
      .order("queued_at", { ascending: true })
      .limit(opts.limit);
    if (error) {
      // PGRST205: the table is not there, which is the list's SQL not yet run. Anything else is worth a line.
      if (error.code !== "PGRST205") {
        console.warn("design-voice: the voices to free could not be read:", String(error.code ?? ""), String(error.message ?? "").slice(0, 120));
      }
      return run;
    }
    const rows = (data ?? []) as { voice_id: string; attempts: number | null; last_tried_at: string | null }[];
    const due = rows.filter(
      (r) => opts.again || !r.last_tried_at || started - Date.parse(r.last_tried_at) >= FREE_AGAIN_MS
    );
    if (!due.length) return run;

    const { data: uses, error: unsure } = await admin.rpc("designed_voice_uses", {
      p_voice_ids: due.map((r) => r.voice_id),
    });
    if (unsure || !Array.isArray(uses)) {
      // Without this answer a voice in use could be deleted: nothing is, this time.
      console.warn("design-voice: could not tell which voices are still in use, so none was freed:", String(unsure?.code ?? ""), String(unsure?.message ?? "no answer").slice(0, 120));
      return run;
    }
    const unused = new Set(
      (uses as { voice_id: string; casts: number; roles: number }[])
        .filter((u) => u.casts === 0 && u.roles === 0)
        .map((u) => u.voice_id)
    );

    for (const row of due) {
      if (opts.waitMs != null && Date.now() - started > opts.waitMs) break;
      const tried = new Date().toISOString();
      if (!unused.has(row.voice_id)) {
        run.held++;
        await admin.from("voices_to_free").update({ last_tried_at: tried, last_answer: "in use" }).eq("voice_id", row.voice_id);
        continue;
      }
      if (!(await takeForThisRun(admin, row, tried))) continue; // another run has it
      const { outcome, answer } = await freeVoice(key, row.voice_id);
      if (outcome === "kept") {
        run.kept++;
        await admin
          .from("voices_to_free")
          .update({ attempts: (row.attempts ?? 0) + 1, last_tried_at: tried, last_answer: answer })
          .eq("voice_id", row.voice_id);
      } else {
        run[outcome]++;
        await admin.from("voices_to_free").delete().eq("voice_id", row.voice_id);
      }
    }
    if (run.kept) {
      console.warn(`design-voice: ${run.kept} voice${run.kept === 1 ? "" : "s"} could not be freed and will be tried again (freed ${run.freed}, already gone ${run.gone}, in use ${run.held})`);
    } else if (run.freed) {
      console.log(`design-voice: freed ${run.freed} voice${run.freed === 1 ? "" : "s"} (already gone ${run.gone}, in use ${run.held})`);
    }
  } catch (err) {
    console.warn("design-voice: freeing voices stopped:", String((err as Error)?.message ?? err).slice(0, 160));
  }
  return run;
}

type AccountVoice = { voice_id: string; name: string; description: string | null; created_at: string | null };

/**
 * The designed voices on the ElevenLabs account, as ElevenLabs lists them (its
 * category "generated"). A library voice somebody else designed and this
 * account only copied is of that category too: those are counted and left out.
 */
async function designedOnAccount(
  key: string
): Promise<{ ok: true; voices: AccountVoice[]; copies: number } | { ok: false; answered: number }> {
  const voices: AccountVoice[] = [];
  let copies = 0;
  let next = "";
  for (let page = 0; page < 20; page++) {
    const url = new URL("https://api.elevenlabs.io/v2/voices");
    url.searchParams.set("category", "generated");
    url.searchParams.set("page_size", "100");
    url.searchParams.set("include_total_count", "false");
    if (next) url.searchParams.set("next_page_token", next);
    let res: Response;
    try {
      res = await fetch(url.toString(), { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(EL_ANSWER_MS) });
    } catch {
      return { ok: false, answered: 0 };
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, answered: res.status };
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !Array.isArray(body.voices)) return { ok: false, answered: res.status };
    for (const v of body.voices as Record<string, unknown>[]) {
      // The first page can carry the account's default voices along; only designed ones count here.
      if (!v || typeof v.voice_id !== "string" || !v.voice_id || v.category !== "generated") continue;
      const sharing = v.sharing as { status?: unknown } | null | undefined;
      if (v.is_owner === false || /^copied/.test(String(sharing?.status ?? ""))) {
        copies++;
        continue;
      }
      voices.push({
        voice_id: v.voice_id,
        name: typeof v.name === "string" ? v.name : "",
        description: typeof v.description === "string" && v.description ? v.description : null,
        created_at: typeof v.created_at_unix === "number" ? new Date(v.created_at_unix * 1000).toISOString() : null,
      });
    }
    if (body.has_more !== true || typeof body.next_page_token !== "string" || !body.next_page_token) {
      return { ok: true, voices, copies };
    }
    next = body.next_page_token;
  }
  // More pages than an account can hold voices: the list is not to be trusted.
  return { ok: false, answered: 0 };
}

/** The account's custom-voice places, used and allowed; null if this key may not read them. */
async function placesUsed(key: string): Promise<{ used: number; limit: number } | null> {
  try {
    const res = await fetch("https://api.elevenlabs.io/v1/user/subscription", {
      headers: { "xi-api-key": key },
      signal: AbortSignal.timeout(EL_ANSWER_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return typeof body?.voice_slots_used === "number" && typeof body?.voice_limit === "number"
      ? { used: body.voice_slots_used, limit: body.voice_limit }
      : null;
  } catch {
    return null;
  }
}

/** Every row of a table, a few columns of it (the API hands out a thousand rows at a time). */
async function readAll(
  admin: Admin,
  table: string,
  columns: string,
  by: string
): Promise<{ rows: Record<string, unknown>[]; error: { code?: string; message?: string } | null }> {
  const rows: Record<string, unknown>[] = [];
  const PAGE = 1000;
  for (let from = 0; from < 50 * PAGE; from += PAGE) {
    const { data, error } = await admin.from(table).select(columns).order(by, { ascending: true }).range(from, from + PAGE - 1);
    if (error) return { rows, error };
    rows.push(...((data ?? []) as Record<string, unknown>[]));
    if ((data ?? []).length < PAGE) break;
  }
  return { rows, error: null };
}

/**
 * For the site's owner: the designed voices on the ElevenLabs account set
 * against what the database knows. It only reads; it deletes nothing and
 * changes nothing.
 *   left_behind  on the account, on no role and not waiting to be freed: the
 *                voices of scripts deleted before the database noted them
 *   waiting      noted to be freed and not yet freed
 *   missing      on a role here, but not at ElevenLabs
 * `casts` is how many scripts' casts still name a voice (null: not known).
 */
async function accountPicture(admin: Admin, key: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const account = await designedOnAccount(key);
  if (!account.ok) {
    return { status: 502, body: { error: "ElevenLabs did not list the account's voices.", answered: account.answered || null } };
  }
  const roles = await readAll(admin, "designed_voices", "voice_id, script_id", "id");
  if (roles.error) return { status: 500, body: { error: "The designed voices could not be read." } };
  const list = await readAll(admin, "voices_to_free", "voice_id, queued_at, attempts, last_tried_at, last_answer", "voice_id");
  // PGRST205: no such table, which is the SQL that notes them not yet run.
  if (list.error && list.error.code !== "PGRST205") {
    return { status: 500, body: { error: "The list of voices to free could not be read." } };
  }
  const noted = !list.error;
  const waitingRows = noted ? list.rows : [];

  const onAccount = new Set(account.voices.map((v) => v.voice_id));
  const onRoles = new Set(roles.rows.map((r) => String(r.voice_id)));
  const waitingIds = new Set(waitingRows.map((r) => String(r.voice_id)));
  const strangers = account.voices.filter((v) => !onRoles.has(v.voice_id) && !waitingIds.has(v.voice_id));

  let casts: Map<string, number> | null = null;
  const about = [...strangers.map((v) => v.voice_id), ...waitingIds];
  if (!about.length) casts = new Map();
  else {
    try {
      const { data, error } = await admin.rpc("designed_voice_uses", { p_voice_ids: about });
      if (!error && Array.isArray(data)) {
        casts = new Map((data as { voice_id: string; casts: number }[]).map((u) => [String(u.voice_id), Number(u.casts)]));
      }
    } catch {
      // Not known: said so in the answer.
    }
  }
  const namedBy = (id: string) => (casts && casts.has(id) ? (casts.get(id) as number) : null);

  return {
    status: 200,
    body: {
      places: await placesUsed(key),
      on_account: account.voices.length,
      on_roles: roles.rows.length,
      left_behind: strangers.map((v) => ({ ...v, casts: namedBy(v.voice_id) })),
      waiting: waitingRows
        .map((r) => ({
          voice_id: String(r.voice_id),
          queued_at: r.queued_at ?? null,
          attempts: Number(r.attempts ?? 0),
          last_tried_at: r.last_tried_at ?? null,
          last_answer: r.last_answer ?? null,
          on_account: onAccount.has(String(r.voice_id)),
          casts: namedBy(String(r.voice_id)),
        }))
        .sort((a, b) => String(a.queued_at).localeCompare(String(b.queued_at))),
      missing: roles.rows
        .filter((r) => !onAccount.has(String(r.voice_id)))
        .map((r) => ({ voice_id: String(r.voice_id), script_id: String(r.script_id) })),
      copies: account.copies,
      noted,
      tries: FREE_TRIES,
    },
  };
}

/**
 * ElevenLabs Voice Design — writers craft a custom voice for a character from a
 * text prompt. Two actions:
 *   preview: { action:"preview", description }  -> { previews:[{generated_voice_id, audio_base_64, media_type}], text }
 *   create:  { action:"create", name, description, generated_voice_id, script_id, character } -> { voice_id, name }
 * Writer-gated (the caller must have the 'writer' role). Previews are counted:
 * so many a day for a writer and for the whole site (429 past either). A voice
 * is saved only onto the caller's own script (an admin: onto any).
 *
 * And three that look after the account's places, for any signed-in caller
 * unless said otherwise:
 *   recycle:     { action:"recycle", script_id }   -> { recycled }   the script's writer, before deleting it (the phone app)
 *   free:        { action:"free", wait? }          -> { started } or, with wait, { freed, gone, kept, held }
 *                deletes the voices whose row is gone (see freeWaiting); the site asks after it deletes a script
 *   left_behind: { action:"left_behind" }          -> see accountPicture; admins only, and it only reads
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

    const { data: profile } = await admin.from("users").select("roles, is_admin").eq("id", user.id).single();

    // Free the voices whose row is gone. Anyone signed in may ask: it deletes only
    // what the database has noted, and a script's writer need not hold the Writer
    // role any more. The answer does not wait for ElevenLabs unless asked to.
    if (body.action === "free") {
      const work = freeWaiting(admin, ELEVENLABS_API_KEY, {
        limit: FREE_AT_ONCE,
        again: body.again === true && profile?.is_admin === true,
      });
      // deno-lint-ignore no-explicit-any
      const runtime = (globalThis as any).EdgeRuntime;
      if (body.wait !== true && runtime?.waitUntil) {
        runtime.waitUntil(work);
        return json({ started: true });
      }
      return json(await work);
    }

    // What is on the account against what the database knows. The owner's to read.
    if (body.action === "left_behind") {
      if (profile?.is_admin !== true) return json({ error: "Not authorized" }, 403);
      const picture = await accountPicture(admin, ELEVENLABS_API_KEY);
      return json(picture.body, picture.status);
    }

    // Designing (preview / create) is writer-gated.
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

      // A writer on hold sends nothing more to ElevenLabs, and a description
      // it refused for its content is not sent again (the rules are in
      // _shared/voiceRefusals.ts). Asked before a place in the day's count is
      // taken. 403: one of this function's own rules, which the page shows.
      const refusedAs = await refusalKey("voice design", description);
      const may = await maySend(admin, user.id, refusedAs);
      if (may === "held") return json({ error: HELD_WORDS, held: true }, 403);
      if (may === "refused") return json({ error: REFUSED_DESCRIPTION_WORDS, refused: true }, 403);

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
        // What ElevenLabs answered (its code and words, never the description):
        // a refusal here used to leave no trace at all.
        const reason = reasonFrom(r.body);
        console.error(`design-voice: no takes: ElevenLabs answered ${r.status} ${reason}`.trim());
        if (textRefused(r.status, reason)) {
          await noteRefusal(
            admin,
            {
              text_hash: refusedAs,
              script_id: null,
              writer_id: user.id,
              voice_id: "voice design",
              chars: length,
              reason,
            },
            "design"
          );
          return json({ error: REFUSED_DESCRIPTION_WORDS, refused: true }, 403);
        }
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
      // The script's writer on hold: nothing of theirs goes to ElevenLabs, and
      // a save sends the description with it.
      if ((await maySend(admin, script.writer_id, null)) === "held") {
        return json({ error: HELD_WORDS, held: true }, 403);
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

      // A place on the account is needed now, so the voices waiting to be freed go
      // first. Nearly always there are none and this is one read.
      await freeWaiting(admin, ELEVENLABS_API_KEY, { limit: FREE_BEFORE_A_SAVE, waitMs: FREE_WAIT_MS });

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
      if (!r.ok) {
        const reason = reasonFrom(r.body);
        console.error(`design-voice: voice not saved: ElevenLabs answered ${r.status} ${reason}`.trim());
        if (textRefused(r.status, reason)) {
          await noteRefusal(
            admin,
            {
              text_hash: await refusalKey("voice design", label),
              script_id,
              writer_id: script.writer_id,
              voice_id: "voice design",
              chars: chars(label).length,
              reason,
            },
            "design"
          );
          return json({ error: REFUSED_DESCRIPTION_WORDS, refused: true }, 403);
        }
        return json({ error: refusalText(r.body, "Couldn't save the voice") }, 400);
      }
      const voice_id = typeof r.body?.voice_id === "string" ? r.body.voice_id : "";
      if (!voice_id) return json({ error: "Couldn't save the voice" }, 400);
      const savedName = typeof r.body?.name === "string" && r.body.name ? r.body.name : name;

      // Recycle the account slot the role's previous designed voice held. The
      // database notes the voice of the row deleted here as one to free; freed
      // already, it comes off that list. If ElevenLabs did not delete it, it
      // stays on the list and is tried again.
      if (prior) {
        const { outcome } = await freeVoice(ELEVENLABS_API_KEY, prior.voice_id);
        await admin.from("designed_voices").delete().eq("id", prior.id);
        if (outcome !== "kept") await forget(admin, prior.voice_id);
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
