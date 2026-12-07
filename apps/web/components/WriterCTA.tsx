import Link from "next/link";
import { PLANS_FROM, UNLOCK_PRICE } from "@/lib/shared/plans";
import { SendToDesk } from "@/components/SendToDesk";

/**
 * The ask, placed directly under the table read — the moment someone has just
 * heard what the product does. Ad traffic lands on the demo, plays it, and
 * previously had nothing to click afterwards.
 *
 * On a phone, someone who isn't signed in is offered the email box first: their
 * script is most likely on their computer. Upload and sign in follow it (flex
 * order, below the `md` width where the box shows; on a computer nothing moves).
 */
export function WriterCTA({
  signedIn,
  heard = true,
}: {
  signedIn: boolean;
  /** False on a page with nothing to play (lib/listenable.ts): there was no read to point back at. */
  heard?: boolean;
}) {
  return (
    <section className="mt-8 flex flex-col rounded-2xl border-2 border-brick bg-brick/5 p-6 text-center sm:p-8">
      <div className="font-mono text-xs uppercase tracking-widest text-brick">Your turn</div>
      <h2 className="mx-auto mt-2 max-w-lg font-slab text-2xl leading-snug sm:text-3xl">
        {heard ? <>That&rsquo;s a table read. Now hear yours.</> : <>Hear your own script read aloud.</>}
      </h2>
      <p className="mx-auto mt-3 max-w-md text-taupe">
        Upload your screenplay and it reads itself back{heard ? " the same way" : ""}: every
        character cast, every line performed. It stays private, and you keep all rights.
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3 max-md:order-2 max-md:mt-5">
        <Link
          href="/studio/upload"
          className="rounded-xl bg-brick px-6 py-3 font-medium text-white"
        >
          Upload your script
        </Link>
        {!signedIn && (
          <Link
            href="/sign-in?next=/studio/upload"
            className="rounded-xl border border-tan px-6 py-3 font-medium text-taupe hover:bg-ivory"
          >
            Sign in
          </Link>
        )}
      </div>
      {/* On a phone the script is somewhere else: the way on is an email to open at the computer. */}
      {!signedIn && <SendToDesk signedIn={false} className="mx-auto mt-5 w-full max-w-md max-md:order-1" />}
      <p className="mt-4 font-mono text-[11px] uppercase tracking-wider text-muted max-md:order-3">
        {`Private by default · plans from ${PLANS_FROM}/mo or ${UNLOCK_PRICE} once`}
      </p>
    </section>
  );
}
