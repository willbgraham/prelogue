"use client";

import { useEffect } from "react";
import Script from "next/script";
import { flushPendingEvents } from "@/lib/analytics";
import { pixelScript } from "@/lib/pixelGuard";

/** Meta (Facebook) pixel — ad attribution + conversion optimization. The id is
 *  a public identifier, safe in the bundle. Fires PageView on load; conversion
 *  events are fired from the relevant screens via `track()` in lib/analytics.
 *
 *  A test sign-up must never be reported to the ad platform as a real one, so
 *  the pixel is kept to the real site three ways:
 *  - its script does nothing on a local address (lib/pixelGuard: localhost,
 *    127.0.0.1, a machine on the local network), whatever the settings say;
 *  - a development server (`next dev`) never renders it, at any address;
 *  - NEXT_PUBLIC_META_PIXEL "off" switches it off for a whole build.
 *  Production sets nothing and loads it as before. */
export const META_PIXEL_ID = "1739384400586585";

export function MetaPixel() {
  // Events noted by the page before this one, just before it was left by a
  // full page load (a sign-up, counted as the next page opens).
  useEffect(() => {
    flushPendingEvents();
  }, []);

  if (process.env.NEXT_PUBLIC_META_PIXEL === "off") return null;
  // Never from a development server, at whatever address it is reached.
  if (process.env.NODE_ENV !== "production") return null;
  return (
    <>
      <Script id="meta-pixel" strategy="afterInteractive">
        {pixelScript(META_PIXEL_ID)}
      </Script>
      <noscript>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          height="1"
          width="1"
          style={{ display: "none" }}
          alt=""
          src={`https://www.facebook.com/tr?id=${META_PIXEL_ID}&ev=PageView&noscript=1`}
        />
      </noscript>
    </>
  );
}
