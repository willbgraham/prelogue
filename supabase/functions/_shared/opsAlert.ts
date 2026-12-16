// Tells the team something is wrong, the way the production canary does: a
// contact_messages row with topic ALERT (it shows in /admin/messages, and the
// canary's unanswered-message check skips ALERT rows) and send-contact's email
// to hello@. At most one alert of a name per quiet window, so a failure that
// keeps happening doesn't flood the inbox. Never throws.

// deno-lint-ignore no-explicit-any
type Client = any;

export type AlertOutcome = "sent" | "stored" | "quiet" | "failed";

export async function raiseAlert(
  supabase: Client,
  opts: { name: string; message: string; quietMinutes: number },
): Promise<AlertOutcome> {
  try {
    const since = new Date(Date.now() - opts.quietMinutes * 60_000).toISOString();
    const { data: recent, error: readErr } = await supabase
      .from("contact_messages")
      .select("id")
      .eq("topic", "ALERT")
      .eq("name", opts.name)
      .gte("created_at", since)
      .limit(1);
    // Can't tell whether one already went out: stay quiet rather than risk a
    // flood (the canary still looks every six hours).
    if (readErr) {
      console.error(`alert "${opts.name}": couldn't check for a recent one: ${readErr.message}`);
      return "failed";
    }
    if (recent?.length) return "quiet";

    const id = crypto.randomUUID();
    const { error: insErr } = await supabase.from("contact_messages").insert({
      id,
      name: opts.name,
      email: "hello@prelogue.studio",
      topic: "ALERT",
      message: opts.message,
    });
    if (insErr) {
      console.error(`alert "${opts.name}": couldn't store it: ${insErr.message}`);
      return "failed";
    }
    // Stored from here on: it shows in /admin/messages even if the email doesn't go.
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    try {
      const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/send-contact`, {
        method: "POST",
        headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
        signal: AbortSignal.timeout(15_000),
      });
      const said = await res.json().catch(() => ({}));
      if (res.ok && said?.sent === true) return "sent";
      console.error(`alert "${opts.name}": stored, but the email didn't go: HTTP ${res.status} ${JSON.stringify(said).slice(0, 160)}`);
    } catch (err) {
      console.error(`alert "${opts.name}": stored, but the email didn't go:`, err);
    }
    return "stored";
  } catch (err) {
    console.error(`alert "${opts.name}" failed:`, err);
    return "failed";
  }
}

/** Hands work to the runtime to finish after the response has gone out. */
export function inBackground(work: Promise<unknown>) {
  const guarded = work.catch((err) => console.error("background task failed:", err));
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(guarded);
}
