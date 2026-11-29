"use client";

import { useEffect } from "react";
import { noteArrival } from "@/lib/arrival";

/**
 * Notes, once per page load, where this visit came from: the tags on the link
 * and the site that sent it. Kept in the visitor's own browser, and handed
 * over only if they sign up (see lib/arrival). Renders nothing.
 */
export function Arrival() {
  useEffect(() => {
    try {
      noteArrival(window.localStorage, window.location.href, document.referrer, new Date());
    } catch {
      /* no storage (some private modes): the sign-in page goes by what it can see */
    }
  }, []);
  return null;
}
