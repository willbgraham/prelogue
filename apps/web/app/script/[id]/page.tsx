import Link from "next/link";
import Image from "next/image";
import { notFound, redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { TableReadPlayer } from "@/components/TableReadPlayer";
import { OwnerUnlock } from "@/components/OwnerUnlock";
import { OwnerPanel } from "@/components/OwnerPanel";
import { CheckoutReturn } from "@/components/CheckoutReturn";
import { ExportReadCard } from "@/components/ExportReadCard";
import { AddEmotionsButton, ChooseCastButton, EDIT_LINES_CLASS, EDIT_LINES_LABEL } from "@/components/ChooseCastButton";
import { ShareButton } from "@/components/ShareButton";
import { ReadForRole } from "@/components/ReadForRole";
import { ScriptLiveReadings } from "@/components/ScriptLiveReadings";
import { ScriptCast } from "@/components/ScriptCast";
import { SiteHeader } from "@/components/SiteHeader";
import { StarRating } from "@/components/StarRating";
import { DeleteScriptButton } from "@/components/DeleteScriptButton";
import { RequestListen } from "@/components/RequestListen";
import { ListenRequests } from "@/components/ListenRequests";
import { InvitedToRead } from "@/components/InvitedToRead";
import { WriterCTA } from "@/components/WriterCTA";
import { UnreadableScript } from "@/components/UnreadableScript";
import { ReadCheckNotice } from "@/components/ReadCheckNotice";
import { checkRead } from "@/lib/shared/readCheck";
import { scriptSourceKind } from "@/lib/parseScript";
import { buildRows } from "@/lib/shared";
import { spokenOf } from "@/lib/spoken";
import { canListen } from "@/lib/listenable";
import type { Script, Character } from "@/lib/shared";
import { labelOf, LISTING_STATUSES, FORMATS, AGE_RATINGS } from "@/lib/constants";

// A script URL handle is either a name slug (new) or a uuid (legacy links).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const scriptCol = (handle: string) => (UUID_RE.test(handle) ? "id" : "slug");

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: direct } = await supabase
    .from("scripts")
    .select("title, logline, synopsis, cover_image_url")
    .eq(scriptCol(id), id)
    .single();
  // Gated showcase scripts are RLS-private; their public card comes via RPC.
  let data = direct;
  if (!data) {
    const { data: listing } = await supabase.rpc("get_script_listing", { p_handle: id });
    data = (Array.isArray(listing) ? listing[0] : listing) ?? null;
  }
  if (!data) return { title: "Prelogue Studio" };
  const description = (data.synopsis as string | null) || data.logline;
  return {
    title: `${data.title} - Prelogue Studio`,
    description,
    openGraph: {
      title: data.title as string,
      description,
      ...(data.cover_image_url ? { images: [data.cover_image_url as string] } : {}),
    },
  };
}

export default async function ScriptPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { id } = await params;
  const supabase = await createClient();

  // RLS: a private script the viewer can't see returns no row. For a gated
  // showcase script that's expected — fall back to its public listing card
  // (poster/logline/writer) with a request-access flow. Anything else → 404.
  const { data: script } = await supabase
    .from("scripts")
    .select(
      "id, slug, title, logline, genre, visibility, listen_gated, full_read_unlocked, parsed_json, voice_config, ambience_config, writer_id, cover_image_url, synopsis, more_details, listing_status, format, page_count, age_rating, copyright_reg_number, rating_avg, rating_count, file_url"
    )
    .eq(scriptCol(id), id)
    .single();
  if (!script) {
    const { data: listingRows } = await supabase.rpc("get_script_listing", { p_handle: id });
    const l = (Array.isArray(listingRows) ? listingRows[0] : listingRows) as
      | {
          id: string;
          slug: string | null;
          title: string;
          genre: string;
          logline: string;
          synopsis: string | null;
          cover_image_url: string | null;
          page_count: number | null;
          format: string | null;
          listing_status: string | null;
          writer_id: string;
          writer_name: string;
          writer_username: string | null;
          writer_avatar: string | null;
        }
      | null
      | undefined;
    if (!l) notFound();
    const lStatus = labelOf(LISTING_STATUSES, l.listing_status);
    const lFormat = labelOf(FORMATS, l.format);
    return (
      <main className="mx-auto w-full max-w-3xl px-6 py-10">
        <SiteHeader />
        <div className="mt-8">
          <Link href="/discover" className="text-sm text-taupe hover:text-ink">
            ← Discover
          </Link>
        </div>

        <div className="mt-6 flex gap-5">
          {l.cover_image_url && (
            <div className="relative h-48 w-32 shrink-0 overflow-hidden rounded-xl border border-tan bg-elevated sm:h-56 sm:w-[9.5rem]">
              <Image
                src={l.cover_image_url}
                alt=""
                fill
                sizes="(min-width: 640px) 152px, 128px"
                className="object-cover"
              />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-brick">{l.genre}</span>
              <span className="rounded-full border border-brick/30 bg-brick/5 px-2.5 py-0.5 text-xs font-medium text-brick">
                🔒 Listen by request
              </span>
              {lStatus && (
                <span className="rounded-full border border-tan px-2.5 py-0.5 text-xs font-medium text-muted">
                  {lStatus}
                </span>
              )}
            </div>
            <h1 className="mt-1 font-slab text-4xl leading-tight">{l.title}</h1>
            <p className="mt-3 text-taupe">{l.logline}</p>
            <div className="mt-3 flex items-center gap-2">
              <span className="h-7 w-7 overflow-hidden rounded-full border border-tan bg-elevated">
                {l.writer_avatar ? (
                  <Image
                    src={l.writer_avatar}
                    alt={l.writer_name}
                    width={28}
                    height={28}
                    className="h-full w-full object-cover"
                  />
                ) : (
                  <span className="flex h-full w-full items-center justify-center text-xs text-taupe">
                    {(l.writer_name || "?").charAt(0).toUpperCase()}
                  </span>
                )}
              </span>
              {l.writer_username ? (
                <Link href={`/u/${l.writer_username}`} className="text-sm text-muted hover:text-brick">
                  by {l.writer_name}
                </Link>
              ) : (
                <span className="text-sm text-muted">by {l.writer_name}</span>
              )}
            </div>
            {(lFormat || l.page_count) && (
              <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
                {lFormat && <span>{lFormat}</span>}
                {l.page_count ? (
                  <span>
                    {l.page_count} {l.page_count === 1 ? "page" : "pages"}
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </div>

        {l.synopsis && (
          <p className="mt-5 whitespace-pre-line leading-relaxed text-ink/90">{l.synopsis}</p>
        )}

        <RequestListen
          scriptId={l.id}
          scriptSlug={l.slug}
          writerName={l.writer_name}
        />
      </main>
    );
  }

  // Canonicalize the URL to the name-based slug (a uuid or stale handle → slug),
  // so visitors always see the name, not the numbers.
  const slug = (script as Script).slug;
  if (slug && id !== slug) {
    // The payment page returns a buyer to the script by its id, with a mark
    // saying what they just paid for (?subscribed=1, ?unlocked=1). The mark has
    // to survive this hop, or the page they land on never learns of it.
    const marks = new URLSearchParams();
    const asked = await searchParams;
    for (const key of ["subscribed", "unlocked"]) {
      if (asked[key] === "1") marks.set(key, "1");
    }
    const query = marks.toString();
    redirect(`/script/${slug}${query ? `?${query}` : ""}`);
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { data: writer } = await supabase
    .from("users")
    .select("display_name, username")
    .eq("id", (script as Script).writer_id)
    .single();

  const { data: characters } = await supabase
    .from("characters")
    .select("id, name, line_count, description")
    .eq("script_id", (script as Script).id)
    .order("line_count", { ascending: false });

  const s = script as Script;
  const isOwner = user?.id === s.writer_id;
  // Same test the player uses: a script with no dialogue or action rows has
  // nothing to play, unlock or export (a scan, or a read that failed).
  const rows = buildRows(s.parsed_json);
  const readable = rows.length > 0;
  // What is read aloud: for the export card's time estimates, and for the
  // credits the unlock card quotes.
  const { lines: spokenLines, chars: spokenChars } = spokenOf(s.parsed_json);
  // Is there anything here this viewer can hear? A public script whose read the
  // writer never unlocked has none for a visitor, unless an actor has recorded
  // lines for it (asked only then: the visitor sees approved reads only).
  let actorReads = 0;
  if (!s.full_read_unlocked && !isOwner && readable) {
    const { count } = await supabase
      .from("submissions")
      .select("id", { count: "exact", head: true })
      .eq("script_id", s.id);
    actorReads = count ?? 0;
  }
  const listenable = canListen({ unlocked: s.full_read_unlocked, isOwner, actorReads });
  // For the writer only: what the read holds, and whether it looks as if the
  // file was read properly (said above the read, before anything is unlocked).
  const source = scriptSourceKind((script as { file_url?: string | null }).file_url);
  const readCheck = isOwner && readable ? checkRead(s.parsed_json, s.page_count, source) : null;
  // A different file can take this one's place here only while nothing is built
  // on the read: a new read moves the lines that emotions, scene music and
  // actors' recorded reads hang on.
  let builtOn =
    !!s.full_read_unlocked ||
    Object.keys(s.voice_config?.line_settings ?? {}).length > 0 ||
    Object.keys(s.ambience_config?.scenes ?? {}).length > 0;
  if (readCheck && !builtOn) {
    const { count } = await supabase
      .from("submissions")
      .select("id", { count: "exact", head: true })
      .eq("script_id", s.id);
    builtOn = (count ?? 0) > 0;
  }
  const statusLabel = labelOf(LISTING_STATUSES, s.listing_status);
  const formatLabel = labelOf(FORMATS, s.format);
  const ageLabel = labelOf(AGE_RATINGS, s.age_rating);

  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-10">
      <SiteHeader />
      <div className="mt-8 flex items-center justify-between gap-3">
        <Link href="/discover" className="text-sm text-taupe hover:text-ink">
          ← Discover
        </Link>
        <ShareButton
          title={`${(script as Script).title} - Prelogue Studio`}
          url={`https://prelogue.studio/script/${(script as Script).slug ?? (script as Script).id}`}
        />
      </div>

      {/* On a phone the read comes straight after the title. The advert sends people
          here to hear a script; on a phone they landed on the poster, the details, the
          synopsis and the ratings, with Play a screen and a half down, and 8 in 100 of
          them pressed it (Dec 2026). So below the `sm` width the poster shrinks, and the
          details, synopsis, ratings and the demo's cast buttons move under the read and
          its "Your turn" card (flex order only: on a computer the page is as it was, and
          a screen reader reads it in the same order everywhere). */}
      <div className="flex flex-col">
        <div className="mt-6 flex gap-4 sm:gap-5">
          {s.cover_image_url && (
            <div className="relative h-[6.75rem] w-[4.5rem] shrink-0 overflow-hidden rounded-lg border border-tan bg-elevated sm:h-56 sm:w-[9.5rem] sm:rounded-xl">
              <Image
                src={s.cover_image_url}
                alt=""
                fill
                sizes="(min-width: 640px) 152px, 72px"
                className="object-cover"
              />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-brick">{s.genre}</span>
              {statusLabel && (
                <span className="rounded-full border border-brick/30 bg-brick/5 px-2.5 py-0.5 text-xs font-medium text-brick">
                  {statusLabel}
                </span>
              )}
            </div>
            <h1 className="mt-1 font-slab text-3xl leading-tight sm:text-4xl">{s.title}</h1>
            <p className="mt-2 text-taupe sm:mt-3">{s.logline}</p>
            {writer?.username && (
              <Link
                href={`/u/${writer.username}`}
                className="mt-2 inline-block text-sm text-muted hover:text-brick"
              >
                by {writer.display_name || writer.username}
              </Link>
            )}
            {(formatLabel || s.page_count || ageLabel) && (
              <div className="mt-3 hidden flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted sm:flex">
                <ScriptFacts format={formatLabel} pages={s.page_count} age={ageLabel} />
              </div>
            )}
            {s.copyright_reg_number && (
              <div className="mt-2 hidden text-xs text-muted sm:block">
                <span className="font-medium">Copyright:</span> {s.copyright_reg_number}
              </div>
            )}
          </div>
        </div>

        <div className="max-sm:order-1">
          {/* On a phone the details sit here, under the read, beside the synopsis. */}
          {(formatLabel || s.page_count || ageLabel || s.copyright_reg_number || s.synopsis) && (
            <div className="mt-10 sm:hidden">
              <h2 className="font-slab text-lg">About this script</h2>
              {(formatLabel || s.page_count || ageLabel) && (
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted">
                  <ScriptFacts format={formatLabel} pages={s.page_count} age={ageLabel} />
                </div>
              )}
              {s.copyright_reg_number && (
                <div className="mt-2 text-xs text-muted">
                  <span className="font-medium">Copyright:</span> {s.copyright_reg_number}
                </div>
              )}
            </div>
          )}

          {s.synopsis && (
            <p className="mt-5 whitespace-pre-line leading-relaxed text-ink/90 max-sm:mt-3">{s.synopsis}</p>
          )}

          <div className="mt-4">
            <StarRating
              scriptId={s.id}
              initialAvg={Number(s.rating_avg ?? 0)}
              initialCount={s.rating_count ?? 0}
            />
          </div>
        </div>

        {/* Demo hero CTA: casting is half the demo's pitch and how a line is said
            is the other half, so offer both before the visitor has scrolled to
            the player (both open the same picker). The demo's owner gets the
            real lines editor, which is where this link used to sit, far below.
            On a phone they come after the read, with the details: the player has
            its own Choose Cast, and Play has to be on the first screen. */}
        {(script as Script).slug === "booth-nine" && (
          <div className="mt-4 flex flex-wrap items-center gap-2 max-sm:order-1">
            <ChooseCastButton />
            {isOwner ? (
              <Link href={`/studio/${s.id}/lines`} className={EDIT_LINES_CLASS}>
                {EDIT_LINES_LABEL}
              </Link>
            ) : (
              listenable && <AddEmotionsButton />
            )}
          </div>
        )}

        {/* Back from the payment page: the script is unlocked here, above the
            read, where the writer is looking (the unlock panel is far below). */}
        {isOwner && readable && <CheckoutReturn scriptId={s.id} unlocked={!!s.full_read_unlocked} />}

        {/* The read comes first: it IS the product, and ad traffic used to have
            to scroll past the cast, actor sign-up and live readings to find the
            play button. */}
        <div className="mt-6">
          {/* For the writer: what was read from their file, and a word if it looks wrong. */}
          {readCheck && (
            <ReadCheckNotice scriptId={s.id} check={readCheck} source={source} canReplace={!builtOn} />
          )}
          {isOwner && !readable ? (
            // The writer gets a way forward, not the player's "hasn't been
            // parsed yet" box with nothing to press.
            <UnreadableScript scriptId={s.id} />
          ) : (
            <TableReadPlayer
              scriptId={(script as Script).id}
              parsed={(script as Script).parsed_json}
              voiceConfig={(script as Script).voice_config}
              ambience={(script as Script).ambience_config ?? null}
              canChangeVoices={
                (script as Script).slug === "booth-nine" ||
                user?.id === (script as Script).writer_id
              }
              isOwner={user?.id === (script as Script).writer_id}
              listenable={listenable}
              // The advert promises the visitor's own script read aloud and lands them on
              // this one: say what it is, on the Play that starts it (phones).
              startHint={
                s.slug === "booth-nine" && !isOwner
                  ? "Hear this sample scene, then hear your own script."
                  : undefined
              }
            />
          )}
        </div>

        {/* Then the ask, while they've just heard it. */}
        {user?.id !== (script as Script).writer_id && <WriterCTA signedIn={!!user} heard={listenable} />}

        {/* Download sits right under the player because that's where a writer who
            just listened looks for it. It used to live only on the casting page —
            a paying customer emailed that she couldn't find it at all. */}
        {user?.id === s.writer_id && s.full_read_unlocked && readable && (
          <ExportReadCard
            scriptId={s.id}
            title={s.title}
            unlocked={!!s.full_read_unlocked}
            pageCount={s.page_count ?? null}
            spokenChars={spokenChars}
            spokenLines={spokenLines}
          />
        )}
      </div>

      <ScriptCast
        scriptId={s.id}
        characters={
          (characters as { id: string; name: string; description?: string | null }[] | null) ?? []
        }
        voiceConfig={s.voice_config}
        canChooseCast={listenable}
      />

      {user?.id === s.writer_id && (
        <div className="mt-6">
          <div className="flex flex-wrap gap-2">
            <Link
              href={`/studio/${s.id}/details`}
              className="rounded-lg border border-brick px-4 py-2 text-sm font-medium text-brick hover:bg-brick/5"
            >
              Edit details →
            </Link>
            {/* On the demo this sits at the top, beside Choose Cast. */}
            {s.slug !== "booth-nine" && (
              <Link
                href={`/studio/${s.id}/lines`}
                className="rounded-lg border border-brick px-4 py-2 text-sm font-medium text-brick hover:bg-brick/5"
              >
                ✏️ Edit lines →
              </Link>
            )}
            <Link
              href={`/studio/${s.id}`}
              className="rounded-lg border border-tan px-4 py-2 text-sm font-medium text-taupe hover:bg-elevated"
            >
              Manage casting &amp; voices →
            </Link>
            <Link
              href={`/studio/${s.id}/live`}
              className="rounded-lg border border-brick px-4 py-2 text-sm font-medium text-brick hover:bg-brick/5"
            >
              Live readings →
            </Link>
          </div>
          {/* Nothing to unlock until there are lines to read. */}
          {readable && (
            <OwnerUnlock
              scriptId={s.id}
              unlocked={!!s.full_read_unlocked}
              pageCount={s.page_count}
              spokenChars={spokenChars}
              readCheck={readCheck}
            />
          )}
          <OwnerPanel
            scriptId={s.id}
            initialVisibility={(s.visibility ?? "public") as "public" | "hidden" | "private"}
            unlocked={!!s.full_read_unlocked}
            initialListenGated={!!s.listen_gated}
          />
          {s.listen_gated && (
            <ListenRequests scriptId={s.id} />
          )}
          <div className="mt-4 flex justify-end">
            <DeleteScriptButton scriptId={s.id} title={s.title} />
          </div>
        </div>
      )}

      {user?.id !== s.writer_id && <InvitedToRead scriptId={s.id} />}

      <div className="mt-6">
        <ReadForRole
          characters={
            (characters as Pick<Character, "id" | "name" | "line_count" | "description">[] | null) ??
            []
          }
        />
      </div>

      <ScriptLiveReadings
        scriptId={s.id}
        characters={(characters as { id: string; name: string }[] | null) ?? []}
      />

      {s.more_details && (
        <div className="mt-8">
          <h2 className="font-slab text-lg">More details</h2>
          <p className="mt-2 whitespace-pre-line leading-relaxed text-ink/90">{s.more_details}</p>
        </div>
      )}
    </main>
  );
}

/** Format, length and age rating: shown in the title block, and on a phone under the read instead. */
function ScriptFacts({
  format,
  pages,
  age,
}: {
  format: string | null;
  pages: number | null | undefined;
  age: string | null;
}) {
  return (
    <>
      {format && <span>{format}</span>}
      {pages ? (
        <span>
          {pages} {pages === 1 ? "page" : "pages"}
        </span>
      ) : null}
      {age && <span>Rated {age}</span>}
    </>
  );
}
