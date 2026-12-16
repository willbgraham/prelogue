// Production canary — walks the customer-critical path every few hours so
// breakage emails hello@ before a customer does. Every check below maps to an
// incident a real paying customer actually hit first:
//
//   site/demo down        → the egress restriction outage (login + contact dead)
//   voice list hang       → the ElevenLabs incident (picker spun forever)
//   clip doesn't serve    → the silent-read class (1000-item signing cap)
//   webhook gate wrong    → payments would stop granting unlocks
//   paired ledger debits  → the concurrent-generation double-billing race
//   zombie renders        → the OOM'd MP4 stuck "processing" for hours
//   dead download links   → the emailed NoSuchKey after a re-export
//   unreadable upload     → the scan a subscriber unlocked and tried to export,
//                           and the print-to-PDF scripts the parser died on
//   voice credits low     → Dec 15: ElevenLabs ran out and every read failed
//                           for hours before a writer wrote in
//
// Read-only by design: never generates audio, never spends credits, never
// touches customer rows. Alerts ride the existing contact-form plumbing
// (contact_messages row + send-contact fn → hello@ + /admin/messages), so the
// workflow needs no secrets beyond SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY.
// The process also exits 1 on any failure so GitHub's own workflow-failure
// notification acts as a second channel.
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY. Optional: CANARY_TEST_ALERT=1
// injects a fake failure to prove the alert path end to end.
// CANARY_ONLY=voice-credits runs just that check and prints it, alerting no one
// (for a look from a terminal, e.g. after topping up ElevenLabs).

const URL_BASE = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const SITE = "https://prelogue.studio";
const DEMO_SCRIPT = "b0078900-0000-4000-8000-000000000009";

if (!URL_BASE || !KEY) {
  console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(1);
}

const svc = { apikey: KEY, Authorization: `Bearer ${KEY}` };
const failures = [];
const notes = [];

function fail(check, detail) {
  failures.push(`${check}: ${detail}`);
  console.error(`✗ ${check} — ${detail}`);
}
function ok(check, detail = "") {
  console.log(`✓ ${check}${detail ? ` — ${detail}` : ""}`);
}

async function timed(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label}: no response in ${ms / 1000}s`)), ms)),
  ]);
}

async function rest(path) {
  const res = await timed(fetch(`${URL_BASE}/rest/v1/${path}`, { headers: svc }), 15000, "rest");
  if (!res.ok) throw new Error(`REST ${path.split("?")[0]} → HTTP ${res.status}`);
  return res.json();
}

// ── 1. The site a customer (and the ads) land on ──
async function checkSite() {
  try {
    const home = await timed(fetch(SITE, { redirect: "follow" }), 20000, "homepage");
    if (home.status !== 200) return fail("homepage", `HTTP ${home.status}`);
    const demo = await timed(fetch(`${SITE}/script/booth-nine`), 20000, "demo page");
    if (demo.status !== 200) return fail("demo page", `HTTP ${demo.status} (outage-class: SSR can't reach the backend)`);
    ok("site + demo page");
  } catch (e) {
    fail("site", e.message);
  }
}

// ── 2. Backend alive and unrestricted (the egress-outage signature) ──
async function checkBackend() {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/rest/v1/users?select=id`, {
        method: "HEAD",
        headers: { ...svc, Prefer: "count=exact", Range: "0-0" },
      }),
      15000,
      "rest"
    );
    // A restricted project answers every endpoint with a violation message and
    // no content-range; a healthy HEAD count always carries one.
    if (!res.headers.get("content-range")) {
      return fail("backend", `REST returned no count (status ${res.status}) — project restricted or degraded`);
    }
    const auth = await timed(fetch(`${URL_BASE}/auth/v1/health`, { headers: { apikey: KEY } }), 15000, "auth");
    if (!auth.ok) return fail("auth", `health → HTTP ${auth.status} (sign-in emails likely failing)`);
    ok("backend REST + auth");
  } catch (e) {
    fail("backend", e.message);
  }
}

// ── 3. The demo read generates (dry) and its audio actually serves ──
async function checkDemoRead() {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/functions/v1/generate-voice-cues`, {
        method: "POST",
        headers: { ...svc, "Content-Type": "application/json" },
        body: JSON.stringify({ script_id: DEMO_SCRIPT, dry_run: true }),
      }),
      20000,
      "generate-voice-cues"
    );
    const out = await res.json();
    if (out.error) return fail("demo read", `generate-voice-cues error: ${out.error}`);
    if (!out.manifest_path || !(out.total_lines > 0)) {
      return fail("demo read", `no manifest/lines (total_lines=${out.total_lines})`);
    }
    const mf = await timed(
      fetch(`${URL_BASE}/storage/v1/object/sign/scripts/${out.manifest_path}`, {
        method: "POST",
        headers: { ...svc, "Content-Type": "application/json" },
        body: JSON.stringify({ expiresIn: 300 }),
      }),
      15000,
      "sign manifest"
    ).then((r) => r.json());
    if (!mf.signedURL) return fail("demo read", "couldn't sign the demo manifest");
    const manifest = await timed(fetch(`${URL_BASE}/storage/v1${mf.signedURL}`), 15000, "manifest").then((r) => r.json());
    const clip = manifest?.[0]?.audio_path;
    if (!clip) return fail("demo read", "manifest is empty");
    const cs = await timed(
      fetch(`${URL_BASE}/storage/v1/object/sign/scripts/${clip}`, {
        method: "POST",
        headers: { ...svc, "Content-Type": "application/json" },
        body: JSON.stringify({ expiresIn: 300 }),
      }),
      15000,
      "sign clip"
    ).then((r) => r.json());
    const audio = await timed(
      fetch(`${URL_BASE}/storage/v1${cs.signedURL}`, { headers: { Range: "bytes=0-1023" } }),
      15000,
      "clip fetch"
    );
    if (audio.status !== 206 && audio.status !== 200) {
      return fail("demo read", `clip fetch → HTTP ${audio.status} (silent-read class)`);
    }
    ok("demo read + audio serving", `${out.total_lines} lines`);
  } catch (e) {
    fail("demo read", e.message);
  }
}

// ── 4. Voice list responds fast enough to be a working picker ──
async function checkVoices() {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/functions/v1/list-voices`, {
        method: "POST",
        headers: { ...svc, "Content-Type": "application/json" },
        body: "{}",
      }),
      25000,
      "list-voices"
    );
    const out = await res.json();
    const n = out?.voices?.length ?? 0;
    if (n < 20) return fail("voice picker", `only ${n} voices (provider degraded?)`);
    ok("voice picker", `${n} voices${out.cached ? " (cached)" : ""}`);
  } catch (e) {
    fail("voice picker", `${e.message} — pickers are hanging for users (ElevenLabs-incident class)`);
  }
}

// ── 5. Payment webhook: deployed, JWT off, signature gate intact ──
async function checkWebhook() {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/functions/v1/stripe-webhook`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      15000,
      "stripe-webhook"
    );
    // 400 = reached the signature check (healthy). 401 = someone redeployed
    // without --no-verify-jwt and ALL payments are silently failing to grant.
    if (res.status === 401) return fail("stripe webhook", "401 — redeployed without --no-verify-jwt; unlocks are NOT being granted");
    if (res.status !== 400) return fail("stripe webhook", `unexpected HTTP ${res.status}`);
    ok("stripe webhook gate");
  } catch (e) {
    fail("stripe webhook", e.message);
  }
}

// ── 6. Emailed download links resolve (durable-link class) ──
async function checkDownloadLinks() {
  try {
    const rows = await rest(
      `daily_renders?select=id&status=eq.ready&order=created_at.desc&limit=1`
    );
    if (!rows.length) return ok("download links", "no ready exports to test");
    const res = await timed(
      fetch(`${URL_BASE}/functions/v1/download-export?render=${rows[0].id}`, { redirect: "manual" }),
      15000,
      "download-export"
    );
    if (res.status !== 302) return fail("download links", `expected 302, got ${res.status} (emailed links broken)`);
    ok("download links resolve");
  } catch (e) {
    fail("download links", e.message);
  }
}

// ── 7. Billing tripwire: paired generation debits (double-billing race) ──
async function checkLedger() {
  try {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const rows = await rest(
      `credit_ledger?select=user_id,delta,created_at&reason=eq.generation&created_at=gte.${since}&order=user_id,created_at`
    );
    // Race signature is TIMING, not amount: two concurrent loops land debits
    // near-simultaneously (Susan's incident: 1-4s apart), while a single
    // sequential loop can't debit twice inside ~6s — each batch is 10+ seconds
    // of TTS. (v1 keyed on same-amount-within-30s and false-alarmed on one
    // customer's ordinary run, where adjacent batches often cost the same.)
    let pairs = 0;
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1], b = rows[i];
      if (
        a.user_id === b.user_id &&
        Math.abs(new Date(b.created_at) - new Date(a.created_at)) <= 5_000
      ) {
        pairs++;
      }
    }
    if (pairs >= 3) return fail("billing", `${pairs} near-simultaneous generation debits in 24h — double-billing race may have regressed`);
    ok("billing ledger", `${rows.length} debits, no pair pattern`);
  } catch (e) {
    fail("billing", e.message);
  }
}

// ── 8. Render health: zombies and failure clusters ──
async function checkRenders() {
  try {
    const stale = new Date(Date.now() - 6.5 * 3600_000).toISOString();
    const zombies = await rest(
      `daily_renders?select=id,script_id,created_at&status=eq.processing&created_at=lt.${stale}`
    );
    if (zombies.length) {
      fail("renders", `${zombies.length} render(s) stuck processing >6.5h (zombie class): ${zombies.map((z) => z.id.slice(0, 8)).join(", ")}`);
    }
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const failed = await rest(
      `daily_renders?select=id,error&status=eq.failed&created_at=gte.${since}`
    );
    if (failed.length >= 3) {
      fail("renders", `${failed.length} failed render(s) in 24h — first error: ${(failed[0].error || "?").slice(0, 120)}`);
    } else if (!zombies.length) {
      ok("renders", `${failed.length} failure(s) in 24h, no zombies`);
    }
  } catch (e) {
    fail("renders", e.message);
  }
}

// ── 8b. Is a writer sitting on an upload we couldn't read? ──
// parse-script emails the owner the moment a read fails, but that email is
// sent by the same code that just failed. This is the independent look: any
// script uploaded in the last two days that still has no lines means someone
// is stuck on a page with nothing to play. (A scan refused at upload is
// removed and never shows here; what shows is ours to fix or follow up.)
// The newest twenty minutes are left alone: a scan takes about five to read,
// and that is a wait, not a failure. One still unread after twenty is exactly
// what this is for — a scan reader that died without saying so.
async function checkUploads() {
  try {
    const since = new Date(Date.now() - 48 * 3600_000).toISOString();
    const settled = new Date(Date.now() - 20 * 60_000).toISOString();
    const rows = await rest(
      `scripts?select=id,created_at,scenes:parsed_json->scenes&file_url=not.is.null&created_at=gte.${since}&created_at=lt.${settled}&order=created_at.desc&limit=50`
    );
    const stuck = rows.filter(
      (r) => !Array.isArray(r.scenes) || !r.scenes.some((sc) => Array.isArray(sc?.elements) && sc.elements.length > 0)
    );
    if (stuck.length) {
      return fail(
        "uploads",
        `${stuck.length} script(s) uploaded in the last 48h have no readable lines (${stuck.map((r) => r.id.slice(0, 8)).join(", ")}) — the writer can't play, unlock or export; re-read it or contact them`
      );
    }
    ok("uploads", `${rows.length} in 48h, all readable`);
  } catch (e) {
    fail("uploads", e.message);
  }
}

// ── 9. Can a new visitor actually receive a sign-in code? ──
// The check that was missing for nine weeks (Sep–Nov 2026): auth/health said
// "alive" while every code email failed, ~150 signups bounced off a "{}"
// error, and 14 people reported it into a contact form that couldn't notify.
// This runs the real signup request against the email provider's sink address
// (it accepts mail and delivers nowhere), so it exercises GoTrue → SMTP →
// provider end to end without spamming a real inbox. Each provider has its own
// sink, so the address comes from email-health (check 10) instead of living
// here; the fallback covers an email-health that predates that field.
const FALLBACK_SINK = "delivered@resend.dev";

// This costs one real email per run, and it runs every time. A version that
// rationed it to one daily time window (to fit a 100-a-month free plan) tested
// nothing at all: GitHub delays and drops scheduled runs — about half of them —
// so no run started inside the window. If the allowance is ever that tight
// again, ration by time since the last real send, never by clock time.
async function checkSignupEmail(sink) {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/auth/v1/otp`, {
        method: "POST",
        headers: { apikey: KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ email: sink || FALLBACK_SINK, create_user: true }),
      }),
      20000,
      "signup otp"
    );
    if (res.ok) return ok("signup email (sign-in codes send)");
    const body = await res.json().catch(() => ({}));
    const why = body.msg || body.error_code || body.message || `HTTP ${res.status}`;
    if (res.status === 429) {
      // "…you can only request this after N seconds" is the one-minute cooldown
      // on a single address, and the only address asking twice in a minute is
      // this check itself (two runs back to back). It says nothing about real
      // visitors; a run that hit it once alerted the owner for no reason.
      if (/after \d+ seconds?/i.test(why)) {
        return ok("signup email", "not re-tested: the last test was under a minute ago");
      }
      return fail("signup email", `rate-limited (${why}) — some visitors can't get a sign-in code right now; raise the Auth email rate limit`);
    }
    fail("signup email", `${why} — NO ONE can sign up or log in`);
  } catch (e) {
    fail("signup email", e.message);
  }
}

// ── 10. Is the email provider itself alive? (covers function emails) ──
// Resolves to that provider's sink address for check 9, or null.
async function checkEmailProvider() {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/functions/v1/email-health`, {
        method: "POST",
        headers: { ...svc, "Content-Type": "application/json" },
        body: "{}",
      }),
      15000,
      "email-health"
    );
    const out = await res.json();
    const who = out.provider ? ` (${out.provider})` : "";
    if (out.ok) ok(`email provider${who}`);
    else fail("email provider", `${out.reason || "unhealthy"}${who} — export emails, nudges, notifications and the contact form are not sending`);
    return out.sink || null;
  } catch (e) {
    fail("email provider", e.message);
    return null;
  }
}

// ── 10b. Does the voice provider still have credits? ──
// Dec 15, 2026: the ElevenLabs account ran out at 5:46 PM ET and every writer's
// voicing failed for hours; this canary never voices anything, so it never saw
// it. voice-quota asks ElevenLabs for the account's own figures (free, voices
// nothing) and judges them: low, out, or a subscription that isn't active.
async function checkVoiceCredits() {
  try {
    const res = await timed(
      fetch(`${URL_BASE}/functions/v1/voice-quota`, {
        method: "POST",
        headers: { ...svc, "Content-Type": "application/json" },
        body: "{}",
      }),
      20000,
      "voice-quota"
    );
    const out = await res.json().catch(() => ({}));
    if (!out.ok) {
      return fail("voice credits", `couldn't read the ElevenLabs account — ${out.reason || out.error || `HTTP ${res.status}`}`);
    }
    if (out.level !== "ok") return fail("voice credits", out.summary);
    ok("voice credits", out.summary);
  } catch (e) {
    fail("voice credits", e.message);
  }
}

// ── 11. Contact-form messages that never reached hello@ ──
// A stored message with no notified_at means a customer wrote in and nobody
// was told. Bounded to a week so old history can't alarm forever.
async function checkContactBacklog() {
  try {
    const since = new Date(Date.now() - 7 * 24 * 3600_000).toISOString();
    const older = new Date(Date.now() - 3600_000).toISOString();
    const rows = await rest(
      `contact_messages?select=id,name&notified_at=is.null&topic=neq.ALERT&created_at=gte.${since}&created_at=lt.${older}`
    );
    if (rows.length) {
      return fail("contact form", `${rows.length} customer message(s) in the last week were never emailed to hello@ — read them at /admin/messages`);
    }
    ok("contact form notifications");
  } catch (e) {
    fail("contact form", e.message);
  }
}

// ── Alert via the contact-form plumbing (email to hello@ + admin panel) ──
async function alert() {
  const body = [
    `The canary found ${failures.length} problem(s) at ${new Date().toISOString()}:`,
    "",
    ...failures.map((f) => `• ${f}`),
    "",
    notes.length ? `Notes: ${notes.join("; ")}` : "",
    "Run details: GitHub → Actions → Production canary.",
  ].join("\n");
  const id = crypto.randomUUID();
  const ins = await fetch(`${URL_BASE}/rest/v1/contact_messages`, {
    method: "POST",
    headers: { ...svc, "Content-Type": "application/json" },
    body: JSON.stringify({
      id,
      name: "Production Canary",
      email: "hello@prelogue.studio",
      topic: "ALERT",
      message: body,
    }),
  });
  if (!ins.ok) {
    console.error(`could not store alert (HTTP ${ins.status}) — relying on the workflow-failure email`);
    return;
  }
  const send = await fetch(`${URL_BASE}/functions/v1/send-contact`, {
    method: "POST",
    headers: { ...svc, "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  }).then((r) => r.json()).catch((e) => ({ error: String(e) }));
  console.error(`alert email: ${JSON.stringify(send)}`);
}

// Checks that can be run on their own (CANARY_ONLY=<name>): printed, never alerted.
const ALONE = { "voice-credits": checkVoiceCredits };

(async () => {
  if (process.env.CANARY_ONLY) {
    const check = ALONE[process.env.CANARY_ONLY];
    if (!check) {
      console.error(`CANARY_ONLY: no check called "${process.env.CANARY_ONLY}" (try: ${Object.keys(ALONE).join(", ")})`);
      process.exit(2);
    }
    await check();
    process.exit(failures.length ? 1 : 0);
  }
  await Promise.all([checkSite(), checkBackend(), checkWebhook()]);
  await checkDemoRead();
  await Promise.all([checkVoices(), checkDownloadLinks(), checkLedger(), checkRenders(), checkUploads()]);
  const [sink] = await Promise.all([checkEmailProvider(), checkContactBacklog(), checkVoiceCredits()]);
  await checkSignupEmail(sink);

  if (process.env.CANARY_TEST_ALERT === "1") fail("test", "synthetic failure (CANARY_TEST_ALERT=1) — the alert path works");

  if (failures.length) {
    await alert();
    process.exit(1);
  }
  console.log("canary: all clear");
})();
