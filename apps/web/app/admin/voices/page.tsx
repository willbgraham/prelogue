"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getBrowserClient } from "@/lib/supabase/client";

/** What design-voice answers for { action: "left_behind" } (admins only; it only reads). */
type LeftBehind = { voice_id: string; name: string; description: string | null; created_at: string | null; casts: number | null };
type Waiting = {
  voice_id: string;
  queued_at: string | null;
  attempts: number;
  last_tried_at: string | null;
  last_answer: string | null;
  on_account: boolean;
  casts: number | null;
};
type Missing = { voice_id: string; script_id: string };
type Picture = {
  places: { used: number; limit: number } | null;
  on_account: number;
  on_roles: number;
  left_behind: LeftBehind[];
  waiting: Waiting[];
  missing: Missing[];
  copies: number;
  noted: boolean;
  tries: number;
};
type FreeRun = { freed: number; gone: number; kept: number; held: number };

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");
const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

/** Why the list did not come, in words for the owner. */
async function whyNot(err: unknown): Promise<string> {
  const res = (err as { context?: unknown } | null)?.context;
  if (!(res instanceof Response)) return "Couldn’t reach the list. Try again.";
  const body = (await res.json().catch(() => null)) as { error?: unknown; answered?: unknown } | null;
  if (res.status === 502) {
    return typeof body?.answered === "number"
      ? `ElevenLabs did not list the account’s voices (it answered ${body.answered}). Try again in a minute.`
      : "ElevenLabs did not answer. Try again in a minute.";
  }
  // The function that is live before this page's own version is deployed does not know the question.
  if (res.status === 403 || (res.status === 400 && body?.error === "Unknown action")) {
    return "The design-voice function that is live does not have this list yet. It comes with the function’s next deploy.";
  }
  return "Couldn’t load the list. Try again.";
}

type Loaded =
  | { kind: "signed-out" }
  | { kind: "not-admin" }
  | { kind: "problem"; problem: string }
  | { kind: "picture"; picture: Picture };

/** Who is asking, and then the list. The function checks the admin flag again itself. */
async function readPicture(supabase: SupabaseClient): Promise<Loaded> {
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { kind: "signed-out" };
  const { data: me } = await supabase.from("users").select("is_admin").eq("id", user.id).single();
  if (!me?.is_admin) return { kind: "not-admin" };
  const { data, error } = await supabase.functions.invoke("design-voice", { body: { action: "left_behind" } });
  if (error) return { kind: "problem", problem: await whyNot(error) };
  if (!data || !Array.isArray((data as Picture).left_behind)) {
    return { kind: "problem", problem: "Couldn’t load the list. Try again." };
  }
  return { kind: "picture", picture: data as Picture };
}

export default function AdminVoicesPage() {
  const supabase = getBrowserClient();
  const router = useRouter();
  // null while the first answer is on its way (and while "Try again" is).
  const [loaded, setLoaded] = useState<Extract<Loaded, { kind: "problem" | "picture" }> | null>(null);
  const [turn, setTurn] = useState(0);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let left = false;
    readPicture(supabase).then((answer) => {
      if (left) return;
      if (answer.kind === "signed-out") router.push("/sign-in?next=/admin/voices");
      else if (answer.kind === "not-admin") router.push("/");
      else setLoaded(answer);
    });
    return () => {
      left = true;
    };
  }, [supabase, router, turn]);

  /** Tries everything on the waiting list now. It never touches a voice that is only left behind. */
  async function tryAgain() {
    setBusy(true);
    setNote(null);
    const { data, error } = await supabase.functions.invoke("design-voice", {
      body: { action: "free", wait: true, again: true },
    });
    const run = data as FreeRun | null;
    if (error || !run || typeof run.freed !== "number") {
      setNote("Couldn’t try again just now.");
    } else {
      setNote(
        `Freed ${run.freed}. Already gone: ${run.gone}. ElevenLabs would not delete: ${run.kept}. Still in use: ${run.held}.`
      );
    }
    const answer = await readPicture(supabase);
    if (answer.kind === "problem" || answer.kind === "picture") setLoaded(answer);
    setBusy(false);
  }

  if (!loaded) return <main className="mx-auto max-w-5xl px-6 py-16 text-taupe">Loading…</main>;
  const picture = loaded.kind === "picture" ? loaded.picture : null;
  const problem = loaded.kind === "problem" ? loaded.problem : null;

  const inUse = (casts: number | null) =>
    casts === null ? (
      <span className="text-muted">not known</span>
    ) : casts > 0 ? (
      <span className="font-medium text-brick">named in {many(casts, "script’s cast", "scripts’ casts")}</span>
    ) : (
      <span className="text-taupe">in no cast</span>
    );

  return (
    <main className="mx-auto w-full max-w-5xl px-6 py-10">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
        <Link href="/admin/users" className="text-taupe hover:text-brick">People</Link>
        <Link href="/admin/messages" className="text-taupe hover:text-brick">Messages</Link>
        <Link href="/admin/moderation" className="text-taupe hover:text-brick">Moderation</Link>
        <Link href="/admin/live" className="text-taupe hover:text-brick">Live readings</Link>
        <Link href="/admin/renders" className="text-taupe hover:text-brick">Daily renders</Link>
        <Link href="/admin/voices" className="font-medium text-brick">Voices</Link>
      </div>
      <h1 className="mt-5 font-slab text-3xl">Designed voices</h1>
      <p className="mt-1 max-w-3xl text-sm text-taupe">
        A voice a writer designs is kept at ElevenLabs and holds one of the account&rsquo;s places for custom voices.
        This page sets what ElevenLabs holds against what Prelogue&rsquo;s scripts use. It only reads: nothing here
        deletes a voice that was left behind.
      </p>

      {problem && (
        <div className="mt-6 rounded-xl border border-brick/40 bg-brick/5 p-4 text-sm text-brick">
          <p>{problem}</p>
          <button
            onClick={() => {
              setLoaded(null);
              setTurn((n) => n + 1);
            }}
            className="mt-3 rounded-lg border border-brick/40 px-4 py-1.5 text-sm font-medium text-brick hover:bg-brick/5"
          >
            Try again
          </button>
        </div>
      )}

      {picture && (
        <>
          <dl className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              ["Places used at ElevenLabs", picture.places ? `${picture.places.used} of ${picture.places.limit}` : "not known"],
              ["Designed voices held there", String(picture.on_account)],
              ["On roles in scripts", String(picture.on_roles)],
              ["Left behind", String(picture.left_behind.length)],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl border border-tan bg-ivory p-4">
                <dt className="text-xs text-muted">{label}</dt>
                <dd className="mt-1 font-slab text-2xl">{value}</dd>
              </div>
            ))}
          </dl>
          {picture.copies > 0 && (
            <p className="mt-2 text-xs text-muted">
              Not counted: {many(picture.copies, "library voice", "library voices")} designed by someone else and added to
              the account.
            </p>
          )}

          {!picture.noted && (
            <p className="mt-4 rounded-lg bg-ivory px-3 py-2 text-sm text-taupe">
              The voices of deleted scripts are not being noted yet: the SQL that does it (voices_to_free) has not been
              run. Until it is, a deleted script&rsquo;s voices stay at ElevenLabs and show here as left behind.
            </p>
          )}

          <section className="mt-8">
            <h2 className="font-slab text-xl">Left behind ({picture.left_behind.length})</h2>
            <p className="mt-1 max-w-3xl text-sm text-taupe">
              Held at ElevenLabs, on no role of any script, and not waiting to be freed: the voices of scripts deleted
              before Prelogue kept track. Each holds a place. Whether to delete one is your decision, and it is done in
              ElevenLabs; a voice still named in a cast is read with, so deleting it would break that read.
            </p>
            {picture.left_behind.length === 0 ? (
              <p className="mt-3 text-sm text-muted">None.</p>
            ) : (
              <div className="mt-3 overflow-x-auto rounded-xl border border-tan bg-ivory">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 font-medium">Voice</th>
                      <th className="px-4 py-2 font-medium">Made</th>
                      <th className="px-4 py-2 font-medium">Still used?</th>
                      <th className="px-4 py-2 font-medium">Id at ElevenLabs</th>
                    </tr>
                  </thead>
                  <tbody>
                    {picture.left_behind.map((v) => (
                      <tr key={v.voice_id} className="border-t border-tan align-top">
                        <td className="px-4 py-2">
                          <div className="font-medium">{v.name || "(no name)"}</div>
                          {v.description && <div className="mt-0.5 max-w-md text-xs text-muted">{v.description}</div>}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2 text-taupe">{day(v.created_at)}</td>
                        <td className="px-4 py-2">{inUse(v.casts)}</td>
                        <td className="px-4 py-2 font-mono text-xs text-taupe">{v.voice_id}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="mt-8">
            <h2 className="font-slab text-xl">Waiting to be freed ({picture.waiting.length})</h2>
            <p className="mt-1 max-w-3xl text-sm text-taupe">
              Voices whose script or role is gone. These are deleted at ElevenLabs without anyone asking, after a script
              is deleted and before a voice is saved. One that ElevenLabs would not delete is tried again later, up to{" "}
              {picture.tries} times; one a cast still names is kept until no cast does.
            </p>
            {picture.waiting.length === 0 ? (
              <p className="mt-3 text-sm text-muted">None.</p>
            ) : (
              <>
                <div className="mt-3 overflow-x-auto rounded-xl border border-tan bg-ivory">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs text-muted">
                      <tr>
                        <th className="px-4 py-2 font-medium">Id at ElevenLabs</th>
                        <th className="px-4 py-2 font-medium">Since</th>
                        <th className="px-4 py-2 font-medium">Tries</th>
                        <th className="px-4 py-2 font-medium">Last answer</th>
                        <th className="px-4 py-2 font-medium">Still held there?</th>
                        <th className="px-4 py-2 font-medium">Still used?</th>
                      </tr>
                    </thead>
                    <tbody>
                      {picture.waiting.map((w) => (
                        <tr key={w.voice_id} className="border-t border-tan align-top">
                          <td className="px-4 py-2 font-mono text-xs text-taupe">{w.voice_id}</td>
                          <td className="whitespace-nowrap px-4 py-2 text-taupe">{day(w.queued_at)}</td>
                          <td className="px-4 py-2 text-taupe">
                            {w.attempts} of {picture.tries}
                          </td>
                          <td className="px-4 py-2 text-taupe">{w.last_answer ?? "not tried yet"}</td>
                          <td className="px-4 py-2 text-taupe">{w.on_account ? "yes" : "no"}</td>
                          <td className="px-4 py-2">{inUse(w.casts)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button
                    onClick={tryAgain}
                    disabled={busy}
                    className="rounded-lg border border-tan px-4 py-1.5 text-sm font-medium text-taupe hover:bg-elevated disabled:opacity-60"
                  >
                    {busy ? "Trying…" : "Try these again now"}
                  </button>
                  <span className="text-xs text-muted">Only the voices in this list. A voice a cast names is still kept.</span>
                </div>
              </>
            )}
            {note && <p className="mt-3 rounded-lg bg-ivory px-3 py-2 text-sm text-taupe">{note}</p>}
          </section>

          <section className="mt-8">
            <h2 className="font-slab text-xl">On a role, but not at ElevenLabs ({picture.missing.length})</h2>
            <p className="mt-1 max-w-3xl text-sm text-taupe">
              A script&rsquo;s role holds a designed voice that ElevenLabs no longer has, so that role cannot be read
              with it. Designing the role&rsquo;s voice again puts it right.
            </p>
            {picture.missing.length === 0 ? (
              <p className="mt-3 text-sm text-muted">None.</p>
            ) : (
              <div className="mt-3 overflow-x-auto rounded-xl border border-tan bg-ivory">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-muted">
                    <tr>
                      <th className="px-4 py-2 font-medium">Id at ElevenLabs</th>
                      <th className="px-4 py-2 font-medium">Script</th>
                    </tr>
                  </thead>
                  <tbody>
                    {picture.missing.map((m) => (
                      <tr key={`${m.script_id}:${m.voice_id}`} className="border-t border-tan">
                        <td className="px-4 py-2 font-mono text-xs text-taupe">{m.voice_id}</td>
                        <td className="px-4 py-2 font-mono text-xs text-taupe">{m.script_id}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </main>
  );
}
