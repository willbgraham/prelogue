"use client";

import { useSyncExternalStore } from "react";
import { SCRIPT_FILE_ACCEPT } from "@/lib/parseScript";

const never = () => () => {};
// A phone or tablet: anything with a touch screen. (A touch laptop is counted
// too, and loses nothing but the filter.)
const onComputer = () => !(navigator.maxTouchPoints > 0);

/**
 * What a script's file picker is asked to show: PDFs and Final Draft files on
 * a computer, and everything on a phone or tablet.
 *
 * A phone's picker goes by the kinds of file its system knows, and .fdx is not
 * one of them: asked for "PDF or .fdx", an iPhone offers the PDFs and greys the
 * Final Draft files out. So there the picker is asked for nothing, and what was
 * picked is checked by its name, as it is everywhere (scriptFileProblem).
 *
 * Undefined on the server and until the page is live, so the two agree.
 */
export function useScriptFileAccept(): string | undefined {
  const computer = useSyncExternalStore(never, onComputer, () => false);
  return computer ? SCRIPT_FILE_ACCEPT : undefined;
}
