"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { ReadCheck } from "@/lib/shared/readCheck";

// "This read is right": a writer's own word that a read the check doubts is
// what their script holds (a film with hardly anyone speaking in it is a
// script too). Kept in this browser, pinned to the read it was said of, so a
// different read of the same script asks again. Nothing is lost if it goes:
// the note about the read simply shows again.

const key = (scriptId: string) => `prelogue.read-ok.${scriptId}`;

/** What the writer's word is pinned to. */
export const readMark = (check: ReadCheck) =>
  `${check.facts.pages ?? 0}.${check.facts.speeches}.${check.facts.spokenChars}`;

// For a browser that won't keep it (private browsing): it holds for the visit.
const forNow = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(onChange: () => void) {
  listeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

function kept(scriptId: string): string | null {
  const held = forNow.get(key(scriptId));
  if (held !== undefined) return held;
  try {
    return window.localStorage.getItem(key(scriptId));
  } catch {
    return null;
  }
}

/**
 * Whether the writer has said this read is right, and a way to say so or take
 * it back. False on the server and until the page is live, so the note about a
 * doubted read is in the page as it arrives.
 */
export function useReadAccepted(
  scriptId: string,
  check: ReadCheck | null | undefined
): [boolean, (accepted: boolean) => void] {
  const mark = check ? readMark(check) : "";
  const value = useSyncExternalStore(
    subscribe,
    () => kept(scriptId),
    () => null
  );
  const set = useCallback(
    (accepted: boolean) => {
      forNow.set(key(scriptId), accepted ? mark : "");
      try {
        if (accepted) window.localStorage.setItem(key(scriptId), mark);
        else window.localStorage.removeItem(key(scriptId));
      } catch {
        // Not kept past this visit; it holds until then.
      }
      listeners.forEach((tell) => tell());
    },
    [scriptId, mark]
  );
  return [mark !== "" && value === mark, set];
}
