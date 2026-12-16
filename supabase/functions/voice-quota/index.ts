// How many ElevenLabs credits the studio has left. Service-role only; voices
// nothing and costs nothing.
//
// Exists because of Dec 15, 2026: the account ran out at 5:46 PM ET and every
// writer's voicing failed until it was topped up hours later. The canary calls
// this every six hours and alerts when the account is low, out, or its
// subscription isn't active (see _shared/voiceQuota.ts for the thresholds).
import { isServiceRole } from "../_shared/serviceRole.ts";
import { readVoiceCredits } from "../_shared/voiceQuota.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (!isServiceRole(req.headers.get("Authorization"))) return json({ error: "Not authorized" }, 403);
  const out = await readVoiceCredits(Deno.env.get("ELEVENLABS_API_KEY"));
  return json(out, out.ok ? 200 : 502);
});
