import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Deletes a script as its writer (`delete_script` checks the ownership), then
 * asks for the ElevenLabs voices that were designed for it to be freed.
 *
 * Each designed voice holds one of the account's custom-voice places. When a
 * script goes, the database itself notes its designed voices (migration
 * voices_to_free), whatever deleted the script; the follow-up here only gets
 * them freed now rather than when the next voice is saved. So the delete never
 * waits for ElevenLabs and cannot be failed by it: the follow-up is sent and
 * not waited for, and its outcome is not the writer's concern.
 *
 * Every place the site deletes a script goes through here.
 */
export async function deleteScript(
  supabase: SupabaseClient,
  scriptId: string
): Promise<{ error: { message: string } | null }> {
  const { error } = await supabase.rpc("delete_script", { p_script_id: scriptId });
  if (error) return { error: { message: error.message } };
  freeDesignedVoices(supabase);
  return { error: null };
}

/** Sent and not waited for. The function answers at once and does the work after. */
export function freeDesignedVoices(supabase: SupabaseClient): void {
  try {
    void supabase.functions.invoke("design-voice", { body: { action: "free" } }).catch(() => {});
  } catch {
    // Nothing to do: the voices are noted in the database and freed at the next chance.
  }
}
