"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  announceReadChanged,
  buildRows,
  unvoicedMessage,
  refusedMessage,
  heldMessage,
  DEFAULT_AMBIENCE_VOLUME,
} from "@/lib/shared";
import type { AmbienceConfig, ParsedScript, VoiceCueEntry, VoiceConfig } from "@/lib/shared";
import type { VoiceFailReason } from "@/lib/shared/voiceCues";
import { getBrowserClient } from "@/lib/supabase/client";
import { signPathsCached } from "@/lib/shared/signedUrlCache";
import { isVoiceable, VoicingSession, type VoicingState } from "@/lib/voicingSession";

// How many cast video clips to hold warm ahead of the playhead.
const PRELOAD_WINDOW = 4;
import { DEMO_VOICE_ALLOWLIST } from "@/lib/shared/demoVoices";
import { VoicePicker } from "@/components/VoicePicker";
import { CastIcon } from "@/components/icons";

// Cap how many times a visitor can re-cast voices per day (cost guard). Voices
// already generated replay free; only a *new* voice config counts.
const MAX_VOICE_CHANGES_PER_DAY = 15;
const DEMO_VOICE_SET = new Set(DEMO_VOICE_ALLOWLIST);

// A cast actor's clip + the non-destructive edits applied at playback.
type ClipInfo = { url: string; trimStart: number; trimEnd: number | null; volume: number };

function voiceChangesToday(): number {
  if (typeof window === "undefined") return 0;
  try {
    const raw = window.localStorage.getItem("prelogue:voiceChanges");
    if (!raw) return 0;
    const o = JSON.parse(raw) as { date?: string; count?: number };
    return o.date === new Date().toISOString().slice(0, 10) ? o.count ?? 0 : 0;
  } catch {
    return 0;
  }
}

function bumpVoiceChanges(): number {
  const next = voiceChangesToday() + 1;
  try {
    window.localStorage.setItem(
      "prelogue:voiceChanges",
      JSON.stringify({ date: new Date().toISOString().slice(0, 10), count: next })
    );
  } catch {
    /* ignore */
  }
  return next;
}

/**
 * iOS runs HTML5 <audio> in the "ambient" audio session by default, which the
 * hardware ring/silent switch mutes. play() still resolves, the lines still
 * type out, the counter still advances — and the reader hears nothing, with no
 * error to catch. "playback" is the session music and podcast apps use: it
 * ignores the silent switch. Safari 16.4+; a harmless no-op everywhere else.
 *
 * A paying customer reported "it has finished generating but I can't hear
 * anything" — silent playback, not a failure — which is exactly this shape.
 */
function claimPlaybackAudioSession() {
  try {
    const s = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (s && s.type !== "playback") s.type = "playback";
  } catch {
    /* unsupported — the "No sound?" hint in the player bar is the fallback */
  }
}

/**
 * 50 ms of silence, played inside the tap on Play. iOS lets an <audio> play
 * from code only once a tap has played it, and the first line now plays when
 * its run is voiced, which can be a minute after the tap that asked for it.
 */
const SILENT_WAV =
  "data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACA" +
  "gICA".repeat(133);

/** Which voicing a choice of voices belongs to: the voices chosen here, else the script's own. */
const voicesKey = (cfg: VoiceConfig | null) => (cfg ? JSON.stringify(cfg) : "default");

/**
 * Manifest-driven table-read player. Walks the voiced rows (buildRows), plays
 * each line's generated audio through one persistent <audio>, and types the
 * Courier "page" in sync (reveal ∝ currentTime/duration). Generation runs on
 * the first Play press (with progress); autoplay is handled by a tap fallback.
 *
 * AI-audio playback (the Booth Nine demo). Cast actors' video clips are layered
 * in later (Phase C).
 */
/**
 * Shown to the writer when a house voice is reading lines the chosen voice
 * wouldn't: which role, why, and the one thing they can do about it.
 */
function standInMessage(lines: number, roles: string[]): string {
  const named = roles.filter((r) => r !== "NARRATOR");
  const narration = roles.includes("NARRATOR");
  const them = lines === 1 ? "it" : "them";
  const why = "(a voice’s owner can restrict what it reads, or withdraw it)";
  if (roles.length === 1 && narration) {
    return `${lines} narration ${lines === 1 ? "line is" : "lines are"} read by a stand-in voice: the narrator’s voice wouldn’t read ${them} ${why}. Choose another narrator voice to keep one voice throughout.`;
  }
  if (roles.length === 1) {
    return `${lines} of ${named[0]}’s lines ${lines === 1 ? "is" : "are"} read by a stand-in voice: the voice chosen for ${named[0]} wouldn’t read ${them} ${why}. Choose another voice for ${named[0]} to keep one voice throughout.`;
  }
  const who = [...named, ...(narration ? ["the narrator"] : [])].join(", ");
  return `${lines} ${lines === 1 ? "line is" : "lines are"} read by stand-in voices (${who}): the voices chosen for those roles wouldn’t read them ${why}. Choose other voices for them to keep one voice throughout.`;
}

export function TableReadPlayer({
  scriptId,
  parsed,
  voiceConfig,
  ambience = null,
  canChangeVoices = false,
  isOwner = false,
  listenable = true,
  startHint,
}: {
  scriptId: string;
  parsed: ParsedScript | null;
  voiceConfig?: VoiceConfig | null;
  // The writer's saved per-scene background beds (scripts.ambience_config).
  ambience?: AmbienceConfig | null;
  // Only the writer (or the public demo) may re-cast the AI voices.
  canChangeVoices?: boolean;
  // The writer: their voice picks persist to scripts.voice_config (survive refresh).
  isOwner?: boolean;
  // Is there anything here this viewer can hear (lib/listenable.ts)? False for a
  // visitor to a script whose read the writer hasn't unlocked: the server voices
  // nothing for them, so the player says so at once and offers no Play. It used
  // to offer one, read "Generating 0%…100%" on a press, and then say "locked".
  listenable?: boolean;
  // A line under the big Play a phone shows before the read starts (the demo says
  // it is a sample). Nothing on a computer, where the stage has no such button.
  startHint?: string;
}) {
  const rows = useMemo(() => buildRows(parsed), [parsed]);
  const characters = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const r of rows) {
      if ((r.kind === "line" || r.kind === "actor" || r.kind === "cue") && r.character) {
        const up = r.character.toUpperCase();
        if (!seen.has(up)) {
          seen.add(up);
          names.push(r.character);
        }
      }
    }
    return names;
  }, [rows]);

  // Role → its spoken lines, for the picker's per-line voice settings.
  // Narrator = the action lines, under the same key the server resolves.
  const linesByRole = useMemo(() => {
    const map: Record<string, { index: number; text: string }[]> = {};
    for (const r of rows) {
      if (r.kind === "narrator") {
        (map["__narrator__"] ??= []).push({ index: r.elementIndex, text: r.text });
      } else if (r.character) {
        (map[r.character.toUpperCase()] ??= []).push({ index: r.elementIndex, text: r.text });
      }
    }
    return map;
  }, [rows]);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // Scene background bed: a second looping <audio> under the voices. Signed
  // URLs per scene load once; playRow swaps the track on scene changes.
  const ambienceRef = useRef<HTMLAudioElement | null>(null);
  const ambienceSceneRef = useRef<number | null>(null);
  const ambienceUrlsRef = useRef<Map<number, string>>(new Map());
  const ambienceMutedRef = useRef(false);
  const manifestRef = useRef<Map<number, VoiceCueEntry>>(new Map());
  // element_index → cast clip (signed URL + non-destructive trim/volume) — built
  // ONLY from the roles the user explicitly cast to an actor (never automatic).
  const clipMapRef = useRef<Map<number, ClipInfo>>(new Map());
  // Preloaded cast clips: signed URL → in-memory blob object URL, so a cast line
  // plays instantly instead of downloading cold when its turn comes (slow links).
  const clipBlobRef = useRef<Map<string, string>>(new Map());
  const preloadAbortRef = useRef<AbortController | null>(null);
  const clipsBySubRef = useRef<Map<string, Map<number, ClipInfo>>>(new Map()); // submissionId → (element_index → clip)
  const castMapRef = useRef<Map<string, string>>(new Map()); // ROLE → submissionId
  const clipEndRef = useRef<number | null>(null); // active clip's trim-end (seconds), or null
  const activeRef = useRef(0);
  const playingRef = useRef(false);
  const activeLineRef = useRef<HTMLDivElement | null>(null);
  const scriptScrollRef = useRef<HTMLDivElement | null>(null);
  const overrideRef = useRef<VoiceConfig | null>(null);
  const preparedKeyRef = useRef<string | null>(null);
  // Paywall preview: is this read locked, and the highest voiced element index
  // (anything past it on a locked script is behind the unlock).
  const lockedRef = useRef(false);
  const previewMaxIdxRef = useRef(Infinity);

  const [ready, setReady] = useState(false);
  // The read's voicing for the voices now chosen (lib/voicingSession). One per
  // page: Play pressed again, or the same voices applied again, joins it.
  const sessionRef = useRef<VoicingSession | null>(null);
  const [voicing, setVoicing] = useState<VoicingState | null>(null);
  // The price check before anything is voiced: "Checking…", one at a time.
  const [checking, setChecking] = useState(false);
  const startingRef = useRef(false);
  const startGenRef = useRef(0);
  // The row the playhead waits at for its line to be voiced, and how many
  // lines before it are still to be voiced.
  const waitingRef = useRef<number | null>(null);
  const [waitingAt, setWaitingAt] = useState<number | null>(null);
  const [aheadOfWait, setAheadOfWait] = useState(0);
  const spendAnswerRef = useRef<((go: boolean) => void) | null>(null);
  const wakeRef = useRef<WakeLockSentinel | null>(null);
  const primedRef = useRef(false);
  const [active, setActive] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [reveal, setReveal] = useState(0);
  const [needsTap, setNeedsTap] = useState(false);
  // On a phone a visitor's script text is folded away until asked for (see the
  // toggle above it): the stage already shows each line as it is read, and the
  // open box put a screen of type between Play and the "Your turn" card.
  const [scriptOpen, setScriptOpen] = useState(false);
  const scriptBoxId = useId();
  const [showSoundHelp, setShowSoundHelp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Lines the voice provider couldn't generate, and why. Surfaced as a
  // retryable banner instead of the read silently skipping those lines.
  const [genWarn, setGenWarn] = useState<{
    missing: number;
    reason?: VoiceFailReason;
    /** Not failures: lines waiting while the writer's voicing is on hold. */
    held?: boolean;
  } | null>(null);
  // Lines a house voice is reading because the chosen voice wouldn't. The read
  // is whole; the writer is told so they can re-cast the role if they'd rather.
  const [standInNote, setStandInNote] = useState<{ lines: number; roles: string[] } | null>(null);
  // Lines the voice provider's content rules refused (left out of the read, and
  // nothing to retry), or the writer's voicing on hold because of them.
  const [refusedNote, setRefusedNote] = useState<{ lines: number; held: boolean } | null>(null);
  // Out of credits: shown with a top-up link instead of a raw error string.
  const [creditWall, setCreditWall] = useState<{ needed: number; balance: number } | null>(null);
  // "This will use N credits" — asked before any spend, never after.
  const [confirmSpend, setConfirmSpend] = useState<{
    needed: number;
    balance: number;
    go: () => void;
    cancel: () => void;
  } | null>(null);
  // Playback reached the paywall preview boundary on a locked script → show an
  // "unlock to continue" card instead of silently skipping the rest.
  const [previewStop, setPreviewStop] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  // Where the picker opens: on the cast list, or straight onto a line with the
  // choice of emotion showing (the demo's "Edit Lines & Add Emotions").
  const [pickerStart, setPickerStart] = useState<"cast" | "lines">("cast");

  // The page can place "Choose Cast" buttons outside this component (e.g. the
  // demo's hero button under the rating row); they open the same picker by
  // dispatching this event rather than threading state through the server page.
  useEffect(() => {
    if (!listenable) return; // nothing to cast for: applying a cast would ask for audio that can't exist
    const open = () => {
      setPickerStart("cast");
      setShowPicker(true);
    };
    const openOnLines = () => {
      setPickerStart("lines");
      setShowPicker(true);
    };
    window.addEventListener("prelogue:choose-cast", open);
    window.addEventListener("prelogue:direct-lines", openOnLines);
    return () => {
      window.removeEventListener("prelogue:choose-cast", open);
      window.removeEventListener("prelogue:direct-lines", openOnLines);
    };
  }, [listenable]);
  const [changesUsed, setChangesUsed] = useState(0);
  const [showVideo, setShowVideo] = useState(false);
  // Preload progress for the cast video clips (0 → total). Transient UI cue.
  const [videosReady, setVideosReady] = useState(0);
  const [videosTotal, setVideosTotal] = useState(0);
  // Ambience: whether any scene bed is loaded (shows the ♪ toggle) + mute.
  const [ambienceLoaded, setAmbienceLoaded] = useState(false);
  const [ambienceMuted, setAmbienceMuted] = useState(false);
  // Actor submissions per role (ROLE → takes) for the picker's "Actors" option.
  const [subsByRole, setSubsByRole] = useState<
    Record<string, { id: string; actor: string; take: number; avatar: string | null; clips: string[] }[]>
  >({});
  // ROLE → the writer's ★ submission id (the default cast + picker badge).
  const [writersCast, setWritersCast] = useState<Record<string, string>>({});

  // Prefetch every currently-cast clip into an in-memory blob (earliest line
  // first, so the first cast line is ready soonest). Idempotent per URL, and
  // silently falls back to on-demand streaming if a fetch fails. Re-run whenever
  // the cast changes; the previous run is aborted so we don't fetch stale clips.
  /**
   * Warm cast video clips from `fromIndex` onward.
   *
   * This used to fetch every clip the moment the page mounted, so a visitor who
   * bounced after three seconds still pulled the entire cast's video. With
   * nothing cacheable that was pure repeat egress. Now it warms a window, and
   * playback tops it up as it advances.
   */
  const preloadClips = useCallback(async (fromIndex = 0, window = PRELOAD_WINDOW) => {
    const urls = [...clipMapRef.current.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([idx]) => idx >= fromIndex)
      .slice(0, window)
      .map(([, info]) => info.url);
    preloadAbortRef.current?.abort();
    const controller = new AbortController();
    preloadAbortRef.current = controller;
    const pending = urls.filter((u) => !clipBlobRef.current.has(u));
    setVideosTotal(urls.length);
    setVideosReady(urls.length - pending.length);
    for (const url of pending) {
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) continue;
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        clipBlobRef.current.set(url, URL.createObjectURL(blob));
        setVideosReady((n) => n + 1);
      } catch {
        if (controller.signal.aborted) return;
        // network/CORS hiccup — leave this clip to stream on demand
      }
    }
  }, []);

  // Revoke preloaded blobs + cancel in-flight prefetches on unmount.
  useEffect(() => {
    const blobs = clipBlobRef.current;
    return () => {
      preloadAbortRef.current?.abort();
      for (const u of blobs.values()) URL.revokeObjectURL(u);
      blobs.clear();
    };
  }, []);

  useEffect(() => {
    setChangesUsed(voiceChangesToday());
  }, []);

  // Bed volume under the voices (writer-set, clamped like the server would).
  const ambienceVolume = Math.min(0.4, Math.max(0, ambience?.volume ?? DEFAULT_AMBIENCE_VOLUME));

  // Sign the writer's saved scene beds once; playback swaps between them.
  useEffect(() => {
    let alive = true;
    const scenes = ambience?.enabled ? (ambience.scenes ?? {}) : {};
    const entries = Object.entries(scenes).filter(([, s]) => s?.path);
    if (!entries.length) return;
    (async () => {
      const { data: signed } = await getBrowserClient()
        .storage.from("scripts")
        .createSignedUrls(
          entries.map(([, s]) => s.path),
          86400
        );
      if (!alive) return;
      const map = new Map<number, string>();
      entries.forEach(([k], i) => {
        const u = signed?.[i]?.signedUrl;
        if (u) map.set(Number(k), u);
      });
      ambienceUrlsRef.current = map;
      setAmbienceLoaded(map.size > 0);
    })();
    return () => {
      alive = false;
    };
  }, [ambience]);

  // Keep the bed matched to the active row's scene: swap tracks on scene
  // changes, keep looping within a scene, stay silent where no bed exists.
  const syncAmbience = useCallback(
    (sceneIdx: number) => {
      const a = ambienceRef.current;
      if (!a) return;
      const url = ambienceUrlsRef.current.get(sceneIdx);
      if (!url) {
        ambienceSceneRef.current = sceneIdx;
        a.pause();
        return;
      }
      if (ambienceSceneRef.current !== sceneIdx) {
        a.src = url;
        a.currentTime = 0;
        ambienceSceneRef.current = sceneIdx;
      }
      a.loop = true;
      a.volume = ambienceMutedRef.current ? 0 : ambienceVolume;
      a.play().catch(() => {}); // the bed is optional — never block the read on it
    },
    [ambienceVolume]
  );

  const toggleAmbienceMute = useCallback(() => {
    const next = !ambienceMutedRef.current;
    ambienceMutedRef.current = next;
    setAmbienceMuted(next);
    const a = ambienceRef.current;
    if (a) a.volume = next ? 0 : ambienceVolume; // keeps looping — unmute is seamless
  }, [ambienceVolume]);

  // Load actor submissions for the picker's "Actors" option. Sign every clip and
  // index it by submission — but splice NOTHING until a role is explicitly cast
  // to an actor in the picker (clipMapRef stays empty by default).
  useEffect(() => {
    let alive = true;
    (async () => {
      const client = getBrowserClient();
      const { data } = await client
        .from("submissions")
        .select(
          "id, take_number, is_writers_choice, moderation_status, clips, character:characters(name), actor:users!submissions_actor_id_fkey(display_name, avatar_url)"
        )
        .eq("script_id", scriptId);
      const subs =
        (data as unknown as {
          id: string;
          take_number: number | null;
          is_writers_choice: boolean;
          moderation_status: string;
          clips:
            | { element_index: number; clip_url: string; trim_start?: number; trim_end?: number; volume?: number }[]
            | null;
          character: { name: string } | null;
          actor: { display_name: string; avatar_url: string | null } | null;
        }[]) ?? [];
      if (!subs.length) return;

      const paths = new Set<string>();
      for (const s of subs) for (const c of s.clips ?? []) paths.add(c.clip_url);
      const signedByPath = await signPathsCached(client, "submissions", [...paths]);

      const clipsBySub = new Map<string, Map<number, ClipInfo>>();
      const byRole: Record<
        string,
        { id: string; actor: string; take: number; avatar: string | null; clips: string[] }[]
      > = {};
      for (const s of subs) {
        const m = new Map<number, ClipInfo>();
        for (const c of s.clips ?? []) {
          const u = signedByPath.get(c.clip_url);
          if (u)
            m.set(c.element_index, {
              url: u,
              trimStart: c.trim_start ?? 0,
              trimEnd: c.trim_end ?? null,
              volume: c.volume ?? 1,
            });
        }
        clipsBySub.set(s.id, m);
        const role = (s.character?.name ?? "").toUpperCase();
        if (role) {
          const ordered = [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, info]) => info.url);
          (byRole[role] ??= []).push({
            id: s.id,
            actor: s.actor?.display_name ?? "Actor",
            take: s.take_number ?? 1,
            avatar: s.actor?.avatar_url ?? null,
            clips: ordered,
          });
        }
      }
      if (!alive) return;
      clipsBySubRef.current = clipsBySub;
      setSubsByRole(byRole);
      // The writer's ★ choices (approved reads only): the read's default cast,
      // and the "Writer's pick" badge in the picker.
      const defaultCast = new Map<string, string>();
      const defaultClips = new Map<number, ClipInfo>();
      for (const s of subs) {
        if (!s.is_writers_choice || s.moderation_status !== "approved") continue;
        const role = (s.character?.name ?? "").toUpperCase();
        if (!role) continue;
        defaultCast.set(role, s.id);
        const m = clipsBySub.get(s.id);
        if (m) for (const [idx, info] of m) defaultClips.set(idx, info);
      }
      setWritersCast(Object.fromEntries(defaultCast));
      // Default the performance to those choices unless the viewer already
      // overrode the cast in this session.
      if (castMapRef.current.size === 0 && defaultCast.size) {
        castMapRef.current = defaultCast;
        clipMapRef.current = defaultClips;
      }
      // Warm only the first few so the opening plays instantly; the rest load
      // as playback reaches them rather than on every page view.
      preloadClips(0);
    })();
    return () => {
      alive = false;
    };
  }, [scriptId, preloadClips]);
  useEffect(() => {
    activeRef.current = active;
    // Auto-scroll the script *within its own box* (don't move the page/stage).
    const line = activeLineRef.current;
    const box = scriptScrollRef.current;
    if (line && box) {
      box.scrollTo({
        top: line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2,
        behavior: "smooth",
      });
    }
  }, [active]);
  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  // The screen stays awake while the read plays or waits for its next lines: a
  // phone that locks stops the page, and the voicing with it. Where a browser
  // refuses (battery saver) or can't, nothing else changes.
  const holdWake = useCallback(async () => {
    if (wakeRef.current || typeof document === "undefined") return;
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (!playingRef.current || wakeRef.current) {
        void sentinel.release().catch(() => {});
        return;
      }
      wakeRef.current = sentinel;
      sentinel.addEventListener("release", () => {
        if (wakeRef.current === sentinel) wakeRef.current = null;
      });
    } catch {
      /* refused or unsupported: the screen may sleep */
    }
  }, []);

  const dropWake = useCallback(() => {
    const sentinel = wakeRef.current;
    wakeRef.current = null;
    if (sentinel) void sentinel.release().catch(() => {});
  }, []);

  const stop = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    waitingRef.current = null;
    setWaitingAt(null);
    audioRef.current?.pause();
    videoRef.current?.pause();
    ambienceRef.current?.pause();
    dropWake();
  }, [dropWake]);

  // Lines before row `pos` still to be voiced (voicing goes in script order, so
  // they come first).
  const stillToVoiceBefore = useCallback(
    (pos: number) => {
      const cues = manifestRef.current;
      const session = sessionRef.current;
      let n = 0;
      for (let i = 0; i < pos && i < rows.length; i++) {
        const r = rows[i];
        if (!cues.has(r.elementIndex) && isVoiceable(r) && session?.gapAction(r) === "wait") n++;
      }
      return n;
    },
    [rows]
  );

  const playRow = useCallback(
    async (pos: number) => {
      if (pos >= rows.length) {
        stop();
        return;
      }
      activeRef.current = pos;
      setActive(pos);
      setReveal(0);
      setNeedsTap(false);
      setPreviewStop(false);
      waitingRef.current = null;
      setWaitingAt(null);

      const row = rows[pos];
      syncAmbience(row.sceneIndex);
      const audio = audioRef.current;
      const video = videoRef.current;
      const clip = clipMapRef.current.get(row.elementIndex);

      // Keep the cast-video window filled ahead of the playhead. Cheap when
      // everything nearby is already warm (it filters what it has).
      if (clipMapRef.current.size) void preloadClips(row.elementIndex);

      // An actor recorded this line — play their video clip (it carries its own
      // audio, replacing the AI voice). Honor the clip's trim + volume.
      if (clip && video) {
        audio?.pause();
        setShowVideo(true);
        // Prefer the preloaded in-memory blob (instant); fall back to streaming.
        video.src = clipBlobRef.current.get(clip.url) ?? clip.url;
        video.volume = clip.volume;
        clipEndRef.current = clip.trimEnd;
        video.currentTime = clip.trimStart;
        try {
          await video.play();
        } catch {
          playingRef.current = false;
          setPlaying(false);
          setNeedsTap(true);
          dropWake();
        }
        return;
      }

      clipEndRef.current = null;
      setShowVideo(false);
      video?.pause();
      const cue = manifestRef.current.get(row.elementIndex);

      if (!audio || !cue?.signedUrl) {
        // Not voiced yet while the read is being voiced: wait here. The session
        // plays it when its run lands (onCues), or says why it can't.
        const session = sessionRef.current;
        const gap = audio && !cue && session ? session.gapAction(row) : "skip";
        if (gap === "wait") {
          waitingRef.current = pos;
          setWaitingAt(pos);
          setAheadOfWait(stillToVoiceBefore(pos));
          return;
        }
        setReveal(row.text.length);
        // Past the free taste on a locked script: stop with an "unlock to
        // continue" card instead of silently walking the rest of the script.
        if (lockedRef.current && row.elementIndex > previewMaxIdxRef.current) {
          playingRef.current = false;
          setPlaying(false);
          setPreviewStop(true);
          dropWake();
          return;
        }
        // The edge of what is voiced, and the voicing can't go on by itself (out
        // of credits, signed out, or it stopped short): stop here, under the note
        // that says why, rather than walk the rest of the read in silence.
        if (gap === "stop") {
          playingRef.current = false;
          setPlaying(false);
          dropWake();
          return;
        }
        // A one-off gap (e.g. a single line that failed to generate): move on.
        window.setTimeout(() => {
          if (playingRef.current) playRow(pos + 1);
        }, 800);
        return;
      }

      audio.src = cue.signedUrl;
      claimPlaybackAudioSession();
      try {
        await audio.play();
      } catch {
        playingRef.current = false;
        setPlaying(false);
        setNeedsTap(true);
        dropWake();
      }
    },
    [rows, stop, syncAmbience, preloadClips, stillToVoiceBefore, dropWake]
  );

  // The session's callbacks outlive a render: they reach playRow through this.
  const playRowRef = useRef(playRow);
  useEffect(() => {
    playRowRef.current = playRow;
  }, [playRow]);

  // Media events (AI audio AND the actor clip video): type the line ∝ playback,
  // advance on end. Whichever element is playing fires these.
  useEffect(() => {
    const audio = audioRef.current;
    const video = videoRef.current;
    const onTime = (e: Event) => {
      const m = e.currentTarget as HTMLMediaElement;
      if (m.src === SILENT_WAV) return; // the tap's silence, not a line
      // Honor a cast clip's trim-end: stop early and advance to the next line.
      if (clipEndRef.current != null && m.currentTime >= clipEndRef.current) {
        clipEndRef.current = null;
        m.pause();
        if (playingRef.current) playRow(activeRef.current + 1);
        return;
      }
      const row = rows[activeRef.current];
      if (row && m.duration > 0) {
        setReveal(Math.ceil(row.text.length * (m.currentTime / m.duration)));
      }
    };
    const onEnded = (e: Event) => {
      if ((e.currentTarget as HTMLMediaElement).src === SILENT_WAV) return;
      const row = rows[activeRef.current];
      if (row) setReveal(row.text.length);
      if (playingRef.current) playRow(activeRef.current + 1);
    };
    for (const m of [audio, video]) {
      m?.addEventListener("timeupdate", onTime);
      m?.addEventListener("ended", onEnded);
    }
    return () => {
      for (const m of [audio, video]) {
        m?.removeEventListener("timeupdate", onTime);
        m?.removeEventListener("ended", onEnded);
      }
    };
  }, [rows, playRow]);

  // Inside the tap that asks for the read (see SILENT_WAV). Once is enough.
  const primeAudio = useCallback(() => {
    const a = audioRef.current;
    if (!a || primedRef.current) return;
    claimPlaybackAudioSession();
    try {
      a.src = SILENT_WAV;
      void a
        .play()
        .then(() => {
          primedRef.current = true;
          if (a.src === SILENT_WAV) a.pause();
        })
        .catch(() => {});
    } catch {
      /* nothing primed: "Tap to play the audio" is still there if a browser asks */
    }
  }, []);

  const startPlayback = useCallback(
    (pos: number) => {
      playingRef.current = true;
      setPlaying(true);
      void holdWake();
      void playRow(pos);
    },
    [playRow, holdWake]
  );

  /** What voicing the read will cost (the whole read), and where its manifest is. Best effort. */
  const priceRead = useCallback(
    async (cfg: VoiceConfig | null) => {
      const client = getBrowserClient();
      const ask = () =>
        client.functions.invoke("generate-voice-cues", {
          body: { script_id: scriptId, dry_run: true, ...(cfg ? { voice_config: cfg } : {}) },
        });
      try {
        let { data, error } = await ask();
        // A sign-in that ran out: renew it and ask again, so an expired session
        // never skips the price and goes straight to spending.
        if ((error as { context?: { status?: number } } | null)?.context?.status === 401) {
          const { data: renewed } = await client.auth.refreshSession();
          if (renewed?.session) ({ data, error } = await ask());
        }
        const priced = data as {
          credits_needed?: number;
          credits_to_finish?: number;
          balance?: number;
          manifest_path?: string;
        } | null;
        return {
          // The whole read, not only its first run of 80 lines (credits_needed):
          // a writer was told "5 credits" for a read that took 29.
          needed: Number(priced?.credits_to_finish ?? priced?.credits_needed ?? 0),
          balance: Number(priced?.balance ?? 0),
          manifestPath: typeof priced?.manifest_path === "string" ? priced.manifest_path : null,
        };
      } catch {
        return { needed: 0, balance: 0, manifestPath: null }; // never block playback on pricing
      }
    },
    [scriptId]
  );

  /** "This will use N credits": true on Generate; false on Cancel, or when a newer question replaces it. */
  const askToSpend = useCallback(
    (needed: number, balance: number) =>
      new Promise<boolean>((resolve) => {
        spendAnswerRef.current?.(false);
        const answer = (go: boolean) => {
          if (spendAnswerRef.current !== answer) return;
          spendAnswerRef.current = null;
          setConfirmSpend(null);
          resolve(go);
        };
        spendAnswerRef.current = answer;
        setConfirmSpend({ needed, balance, go: () => answer(true), cancel: () => answer(false) });
      }),
    []
  );

  /** Start voicing the read for these voices. A voicing for other voices stops at the end of its run. */
  const beginVoicing = useCallback(
    (key: string, cfg: VoiceConfig | null, manifestPath: string | null) => {
      sessionRef.current?.cancel();
      manifestRef.current = new Map();
      lockedRef.current = false;
      previewMaxIdxRef.current = Infinity;
      setError(null);
      setGenWarn(null);
      setStandInNote(null);
      setRefusedNote(null);
      setCreditWall(null);
      setPreviewStop(false);
      const session: VoicingSession = new VoicingSession(key, {
        client: getBrowserClient(),
        scriptId,
        voiceConfig: cfg,
        voicesInForce: cfg ?? voiceConfig ?? null,
        rows,
        manifestPath,
        onCues: (cues) => {
          if (sessionRef.current !== session) return;
          manifestRef.current = cues;
          // Waiting at the edge? Its line may have just been voiced.
          const w = waitingRef.current;
          if (w !== null && playingRef.current) void playRowRef.current(w);
        },
        onWait: () => {
          // Another tab or the export card is voicing this read: its lines count too.
          if (waitingRef.current !== null) session.refreshIfOlderThan(15000);
        },
        onChange: (st) => {
          if (sessionRef.current !== session) return;
          setVoicing(st);
          if (st.locked !== null) lockedRef.current = st.locked;
          if (st.phase === "running") setCreditWall(null);
          if (st.phase === "credits") setCreditWall({ needed: st.needed, balance: st.balance });
          if (st.phase === "done") {
            // Highest voiced element index; past it on a locked script is the
            // paywall. A locked script voices nothing for a visitor, so an empty
            // manifest on a locked script gates from the very first row (-1).
            const cues = manifestRef.current;
            let maxIdx = -1;
            for (const k of cues.keys()) if (k > maxIdx) maxIdx = k;
            previewMaxIdxRef.current = cues.size > 0 ? maxIdx : lockedRef.current ? -1 : Infinity;
            const r = st.result;
            const missing = r ? r.failed + r.remaining : 0;
            setGenWarn(missing > 0 ? { missing, reason: r?.failedReason, held: !!r?.held } : null);
            setStandInNote(
              r && (r.standIns ?? 0) > 0 ? { lines: r.standIns ?? 0, roles: r.standInRoles ?? [] } : null
            );
            setRefusedNote(
              r && (r.held || (r.refusedLines ?? 0) > 0)
                ? { lines: r.refusedLines ?? 0, held: !!r.held }
                : null
            );
          }
          if (st.phase !== "running") {
            // Lines were voiced: what the export card says the read needs is out of date.
            announceReadChanged();
            // Waiting at the edge and the voicing has stopped: play on, pass over, or stop.
            const w = waitingRef.current;
            if (w !== null && playingRef.current) void playRowRef.current(w);
          }
        },
      });
      sessionRef.current = session;
      preparedKeyRef.current = key;
      setVoicing(session.state);
      setReady(true);
      session.start();
    },
    [scriptId, voiceConfig, rows]
  );

  /**
   * Play from `pos`, voicing the read as it goes. The first press prices the
   * whole read and asks before spending; then the voicing runs beside the
   * playback, and pressing Play again (or applying the same voices) joins it.
   * `supersede`: newly chosen voices replace a price check still waiting on an
   * answer. Without it a press while one is on its way does nothing more.
   */
  const startVoicingAndPlay = useCallback(
    async (pos: number, supersede = false) => {
      const cfg = overrideRef.current;
      const key = voicesKey(cfg);
      const current = sessionRef.current;
      if (current && current.key === key && !current.isCancelled) {
        // Voicing (or voiced) for these voices already: play. If it stopped for
        // credits or a sign-in, this press is the go-ahead to try again.
        const phase = current.state.phase;
        if (phase === "credits" || phase === "signin" || phase === "paused") current.resume();
        startPlayback(pos);
        return;
      }
      if (startingRef.current && !supersede) return;
      const gen = ++startGenRef.current;
      spendAnswerRef.current?.(false); // a question still open is answered "no"
      startingRef.current = true;
      setChecking(true);
      try {
        const priced = await priceRead(cfg);
        if (gen !== startGenRef.current) return;
        setChecking(false);
        if (priced.needed > 0 && !(await askToSpend(priced.needed, priced.balance))) return;
        if (gen !== startGenRef.current) return;
        beginVoicing(key, cfg, priced.manifestPath);
        startPlayback(pos);
      } finally {
        if (gen === startGenRef.current) {
          startingRef.current = false;
          setChecking(false);
        }
      }
    },
    [beginVoicing, startPlayback, priceRead, askToSpend]
  );

  // Back on the page, or back online: keep the screen awake again if the read
  // is playing, and carry on voicing if it paused on a dropped connection.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState !== "visible") return;
      if (playingRef.current) void holdWake();
      sessionRef.current?.wake();
    };
    const online = () => sessionRef.current?.wake();
    document.addEventListener("visibilitychange", back);
    window.addEventListener("pageshow", back);
    window.addEventListener("online", online);
    return () => {
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("pageshow", back);
      window.removeEventListener("online", online);
    };
  }, [holdWake]);

  // Leaving the page: the voicing stops at the end of its run, the screen may sleep.
  useEffect(
    () => () => {
      sessionRef.current?.cancel();
      sessionRef.current = null;
      spendAnswerRef.current?.(false);
      dropWake();
    },
    [dropWake]
  );

  const applyVoices = useCallback(
    async (cfg: VoiceConfig, cast: Record<string, string> = {}) => {
      setShowPicker(false);
      primeAudio(); // Apply is a tap: the read it starts may play a minute later
      // Actor-clip map = only the roles explicitly cast to an actor in the picker.
      const castMap = new Map(Object.entries(cast));
      castMapRef.current = castMap;
      const clipMap = new Map<number, ClipInfo>();
      for (const subId of castMap.values()) {
        const clips = clipsBySubRef.current.get(subId);
        if (clips) for (const [idx, info] of clips) clipMap.set(idx, info);
      }
      clipMapRef.current = clipMap;
      preloadClips(); // warm the newly-cast clips so playback stays instant
      // AI-voice changes are writer-or-demo only (the server enforces the same);
      // for everyone else the picker is actor casting, which regenerates nothing
      // and never counts against the daily voice-change cap.
      if (canChangeVoices) {
        // Only a genuinely new voice config regenerates (and costs); re-applying
        // the same voices replays from cache and doesn't count against the cap.
        const newKey = JSON.stringify(cfg);
        const willRegenerate = preparedKeyRef.current !== newKey;
        if (willRegenerate && voiceChangesToday() >= MAX_VOICE_CHANGES_PER_DAY) {
          setError(
            "You've reached today's voice-change limit. Voices you've already tried still replay free — come back tomorrow to try more."
          );
          return;
        }
        overrideRef.current = cfg;
        // The writer's picks ARE the script's real config — persist them so they
        // survive a refresh (RLS also restricts this to the owner). Visitors on the
        // public demo keep a temporary in-memory override only.
        if (isOwner) {
          getBrowserClient()
            .from("scripts")
            .update({ voice_config: cfg })
            .eq("id", scriptId)
            .then(
              () => {},
              () => {}
            );
        }
        if (willRegenerate) {
          setReady(false);
          setChangesUsed(bumpVoiceChanges());
        }
      }
      stop();
      activeRef.current = 0;
      setActive(0);
      setReveal(0);
      setNeedsTap(false);
      // Price the re-cast before spending anything. The same voices applied
      // again join the voicing already running instead of starting another.
      await startVoicingAndPlay(0, true);
    },
    [startVoicingAndPlay, stop, isOwner, scriptId, preloadClips, canChangeVoices, primeAudio]
  );

  // The picker's Save: persist role/line voice settings NOW without regenerating.
  // The override becomes the picker's start config on reopen, and the next
  // Play/Apply prepares with it (keyed on the override JSON).
  const persistConfig = useCallback(
    (cfg: VoiceConfig) => {
      overrideRef.current = cfg;
      if (isOwner) {
        getBrowserClient()
          .from("scripts")
          .update({ voice_config: cfg })
          .eq("id", scriptId)
          .then(
            () => {},
            () => {}
          );
      }
    },
    [isOwner, scriptId]
  );

  // Pause while playing (or while waiting for the next lines); otherwise play,
  // voicing the read as it goes. The voicing carries on through a pause.
  const handlePlay = useCallback(() => {
    if (playingRef.current) {
      stop();
      return;
    }
    primeAudio();
    void startVoicingAndPlay(activeRef.current);
  }, [stop, primeAudio, startVoicingAndPlay]);

  const handleTap = useCallback(() => {
    setNeedsTap(false);
    startPlayback(activeRef.current);
  }, [startPlayback]);

  // Click a line in the script to jump there (forward or back). A line not voiced
  // yet waits for its turn, and says so.
  const jumpTo = useCallback(
    (i: number) => {
      activeRef.current = i;
      setActive(i);
      setReveal(0);
      if (!ready) return; // nothing voiced or voicing yet: just move the cursor; Play starts here
      startPlayback(i);
    },
    [ready, startPlayback]
  );

  const handleRestart = useCallback(() => {
    stop();
    if (audioRef.current) audioRef.current.currentTime = 0;
    const amb = ambienceRef.current;
    if (amb) {
      try {
        amb.currentTime = 0;
      } catch {
        /* no src yet */
      }
    }
    ambienceSceneRef.current = null; // restart re-enters scene 0's bed fresh
    setShowVideo(false);
    activeRef.current = 0;
    setActive(0);
    setReveal(0);
    setNeedsTap(false);
  }, [stop]);

  if (rows.length === 0) {
    return (
      <div className="rounded-xl border border-tan bg-ivory p-5 font-mono text-sm text-muted">
        This script hasn&rsquo;t been parsed into a readable scene yet.
      </div>
    );
  }

  // Stage = the current line typing out (AI/narrator) or, for a cast role, video.
  const activeRow = rows[active];
  // Waiting here for this line to be voiced: it shows whole, quietly, with a note.
  const waitingHere = playing && waitingAt === active;
  const stageText =
    playing && activeRow && !waitingHere ? activeRow.text.slice(0, reveal) : activeRow?.text ?? "";
  const stageCursor = !!(playing && !waitingHere && activeRow && reveal < activeRow.text.length);
  const waitNote =
    voicing?.phase === "paused"
      ? "Voicing paused"
      : voicing?.waitingForOther
        ? "Waiting for another voicing of this read to finish…"
        : aheadOfWait >= 80
          ? `Voicing the ${aheadOfWait} lines before this one first…`
          : "Voicing the next lines…";
  const voicedPct = Math.round((voicing?.progress ?? 0) * 100);

  return (
    <div className="overflow-hidden rounded-xl border border-tan bg-ivory">
      <audio ref={audioRef} preload="auto" />
      <audio ref={ambienceRef} loop preload="auto" />

      {!listenable && (
        <div className="border-b border-tan bg-brick/5 px-5 py-6 text-center">
          <div className="font-slab text-lg">This script has no audio read yet</div>
          <p className="mx-auto mt-1 max-w-md text-sm text-taupe">
            Its writer hasn&rsquo;t unlocked the performance, so there is nothing to play here. You
            can read the script below, or hear what a Prelogue table read sounds like.
          </p>
          <Link
            href="/script/booth-nine"
            className="mt-3 inline-flex rounded-lg border border-brick px-5 py-2 text-sm font-medium text-brick hover:bg-brick/10"
          >
            ▶ Play the free demo scene
          </Link>
        </div>
      )}

      {/* STAGE — actor video, or the current line typing out on a "page" */}
      {listenable && (
      <div className="relative aspect-video w-full bg-black">
        <video
          ref={videoRef}
          playsInline
          preload="auto"
          className={`absolute inset-0 h-full w-full object-contain ${showVideo ? "block" : "hidden"}`}
        />
        {!showVideo && (
          <div className="absolute inset-0 flex flex-col items-center justify-center overflow-y-auto bg-[#faf7ef] px-6 py-8 text-center">
            {activeRow ? (
              <>
                <div className="mb-2 font-mono text-xs font-bold uppercase tracking-wider text-muted">
                  {activeRow.kind === "narrator" ? "Narrator" : activeRow.character}
                </div>
                <p
                  className={`max-w-xl font-mono text-lg leading-relaxed text-ink sm:text-xl ${
                    waitingHere ? "opacity-50" : ""
                  }`}
                >
                  {stageText}
                  {stageCursor && <span className="animate-pulse">▌</span>}
                </p>
                {waitingHere && (
                  <div
                    role="status"
                    data-voicing-wait
                    className="mt-4 inline-flex items-center gap-2 font-mono text-xs text-muted"
                  >
                    <span aria-hidden="true" className="h-2 w-2 animate-pulse rounded-full bg-brick" />
                    {waitNote}
                  </div>
                )}
              </>
            ) : (
              <p className="font-mono text-sm text-muted">Press play to begin the read.</p>
            )}
          </div>
        )}
        {/* Phones, before the read starts: the stage is one big Play. At rest it showed
            the first line in large type, which on a phone reads as a page of text,
            not as something to press. */}
        {!ready && !checking && !confirmSpend && !playing && (
          <button
            type="button"
            data-start-play
            onClick={handlePlay}
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#faf7ef]/95 px-6 text-center sm:hidden"
          >
            <span
              aria-hidden="true"
              className="flex h-16 w-16 items-center justify-center rounded-full bg-brick pl-1 text-2xl text-white shadow-lg"
            >
              ▶
            </span>
            <span className="font-slab text-lg leading-tight text-ink">Play the table read</span>
            {startHint && <span className="max-w-xs text-sm leading-snug text-taupe">{startHint}</span>}
          </button>
        )}
      </div>
      )}

      {/* On a phone the buttons stay on one line each (they used to break into two
          lines apiece), Restart is its arrow alone, and the caching note is left out.
          While playing, "No sound?" and the line count wrap to a line of their own. */}
      {listenable && (
      <div className="flex items-center gap-3 border-b border-tan px-4 py-3 max-sm:flex-wrap max-sm:gap-x-2 max-sm:gap-y-2">
        <button
          onClick={handlePlay}
          disabled={checking || !!confirmSpend}
          data-play
          className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-brick px-4 py-2 text-sm font-medium text-white disabled:opacity-60 max-sm:py-2.5"
        >
          {checking ? "Checking…" : playing ? "❚❚ Pause" : "▶ Play"}
        </button>
        <button
          onClick={handleRestart}
          className="whitespace-nowrap rounded-lg border border-tan px-3 py-2 text-sm text-taupe hover:bg-elevated max-sm:py-2.5"
        >
          ↺<span className="max-sm:sr-only"> Restart</span>
        </button>
        {/* Everyone can open the picker: writers (and the demo) re-cast AI voices;
            on real scripts visitors cast actors into the roles instead. */}
        <button
          onClick={() => setShowPicker(true)}
          className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-brick px-3 py-2 text-sm font-medium text-white hover:bg-brick/90 max-sm:py-2.5"
        >
          <CastIcon className="h-4 w-4" />
          Choose Cast
        </button>
        <div className="ml-auto flex items-center gap-3 whitespace-nowrap font-mono text-xs text-muted">
          {videosTotal > 0 && videosReady < videosTotal && (
            <span title="Caching cast videos for instant playback" className="max-sm:hidden">
              Caching video {videosReady}/{videosTotal}…
            </span>
          )}
          {ambienceLoaded && (
            <button
              onClick={toggleAmbienceMute}
              title={ambienceMuted ? "Unmute scene music" : "Mute scene music"}
              aria-pressed={!ambienceMuted}
              className={`rounded-lg border px-2.5 py-1.5 text-sm ${
                ambienceMuted
                  ? "border-tan text-muted opacity-60"
                  : "border-tan text-taupe hover:bg-elevated"
              }`}
            >
              <span className={ambienceMuted ? "line-through" : ""}>♪</span>
            </button>
          )}
          {playing && (
            <button
              onClick={() => setShowSoundHelp((v) => !v)}
              className="rounded-lg border border-tan px-2.5 py-1.5 text-taupe hover:bg-elevated"
            >
              No sound?
            </button>
          )}
          <span>
            {Math.min(active + 1, rows.length)} / {rows.length}
          </span>
        </div>
      </div>
      )}

      {showSoundHelp && (
        <div className="border-t border-tan bg-elevated px-4 py-3 text-sm text-taupe">
          <p className="font-medium text-ink">The read is playing — if you can&apos;t hear it:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            <li>
              <strong>On iPhone</strong>, check the ring/silent switch on the left edge. Silent mode
              can mute web audio even though the read looks like it&apos;s playing.
            </li>
            <li>Turn the volume up with the phone&apos;s side buttons while the read is playing.</li>
            <li>If you&apos;re on Bluetooth, the sound may be going to headphones or a speaker.</li>
          </ul>
          <p className="mt-2">
            Still nothing? Download the MP3 below and play it in your usual audio app — or email{" "}
            <a className="underline" href="mailto:hello@prelogue.studio">
              hello@prelogue.studio
            </a>
            .
          </p>
        </div>
      )}

      {/* The voicing, while it runs beside the read: how far it has got. */}
      {listenable && voicing?.phase === "running" && (
        <div className="border-b border-tan/40 px-4 py-2" role="status" data-voicing="running">
          <div className="flex items-center justify-between gap-3 text-xs text-taupe">
            <span>
              {voicing.waitingForOther
                ? "Waiting for another voicing of this read to finish…"
                : playing && waitingAt === null
                  ? "Voicing the rest of the read while you listen"
                  : "Voicing the read"}
            </span>
            <span className="font-mono">{voicedPct}%</span>
          </div>
          <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-tan/40">
            <div className="h-full bg-brick transition-all" style={{ width: `${voicedPct}%` }} />
          </div>
        </div>
      )}
      {listenable && (voicing?.phase === "paused" || voicing?.phase === "signin") && (
        <div
          role="status"
          data-voicing={voicing.phase}
          className="flex flex-wrap items-center gap-2 border-b border-tan/40 bg-brick/5 px-4 py-2 text-sm text-brick"
        >
          <span>{voicing.reason}</span>
          {voicing.phase === "paused" ? (
            <button
              onClick={() => sessionRef.current?.resume()}
              className="rounded-md border border-brick px-2 py-0.5 text-xs font-medium hover:bg-brick/10"
            >
              Resume
            </button>
          ) : (
            <button
              onClick={() => window.location.reload()}
              className="rounded-md border border-brick px-2 py-0.5 text-xs font-medium hover:bg-brick/10"
            >
              Reload
            </button>
          )}
        </div>
      )}
      {error && <div className="px-4 py-2 text-sm text-brick">{error}</div>}
      {confirmSpend && (
        <div className="border-t border-tan bg-elevated px-4 py-4 text-center">
          <div className="font-slab text-base">
            This will use {confirmSpend.needed}{" "}
            {confirmSpend.needed === 1 ? "credit" : "credits"}
          </div>
          <p className="mx-auto mt-1 max-w-md text-sm text-taupe">
            You have {confirmSpend.balance}. Only new audio costs credits — replays, and voices
            you&rsquo;ve already used, are free.
          </p>
          <div className="mt-3 flex flex-wrap justify-center gap-2">
            <button
              onClick={confirmSpend.go}
              className="rounded-lg bg-brick px-5 py-2 text-sm font-medium text-white"
            >
              Generate
            </button>
            <button
              onClick={confirmSpend.cancel}
              className="rounded-lg border border-tan px-5 py-2 text-sm font-medium text-taupe hover:bg-ivory"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {creditWall && (
        <div className="border-t border-tan bg-brick/5 px-4 py-4 text-center">
          <div className="font-slab text-base">You&rsquo;re out of credits</div>
          <p className="mx-auto mt-1 max-w-md text-sm text-taupe">
            This needs about {creditWall.needed}{" "}
            {creditWall.needed === 1 ? "credit" : "credits"} and you have{" "}
            {creditWall.balance}. Anything already voiced still plays free.
          </p>
          <Link
            href="/settings/billing"
            className="mt-3 inline-flex rounded-lg bg-brick px-5 py-2 text-sm font-medium text-white"
          >
            Add credits →
          </Link>
        </div>
      )}

      {/* On hold, the writer is told why below; a retry would voice nothing. */}
      {genWarn && !(genWarn.held && isOwner) && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-t border-tan/40 bg-brick/5 px-4 py-2 text-sm text-brick"
        >
          <span>{unvoicedMessage(genWarn.missing, genWarn.reason)}</span>
          <button
            onClick={() => {
              // The lines it couldn't voice are tried again; what is voiced stays.
              setGenWarn(null);
              sessionRef.current?.resume();
            }}
            className="rounded-md border border-brick px-2 py-0.5 text-xs font-medium hover:bg-brick/10"
          >
            Retry
          </button>
        </div>
      )}

      {/* The writer's to know: what was left out and why, or that voicing is paused.
          No Retry: a refused passage is never sent again, and a hold lifts only
          when someone at the studio has looked. */}
      {refusedNote && isOwner && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-t border-tan/40 bg-brick/5 px-4 py-2 text-sm text-brick"
        >
          <span>{refusedNote.held ? heldMessage() : refusedMessage(refusedNote.lines)}</span>
          {/* The hold note is why the read stops where it does: it stays. */}
          {!refusedNote.held && (
            <button
              onClick={() => setRefusedNote(null)}
              className="text-xs text-muted hover:text-ink"
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      {/* Only the writer can re-cast a role, so only the writer is told. */}
      {standInNote && isOwner && !genWarn && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-t border-tan/40 bg-ivory px-4 py-2 text-sm text-taupe"
        >
          <span>{standInMessage(standInNote.lines, standInNote.roles)}</span>
          <button
            onClick={() => setShowPicker(true)}
            className="rounded-md border border-tan px-2 py-0.5 text-xs font-medium text-ink hover:bg-elevated"
          >
            Choose Cast
          </button>
          <button
            onClick={() => setStandInNote(null)}
            className="text-xs text-muted hover:text-ink"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Phones, visitors, a script with a read: the text is folded until asked for.
          Not for the writer (they follow their own script line by line), and not on a
          script with nothing to play (the text is then all there is). */}
      {listenable && !isOwner && (
        <button
          type="button"
          aria-expanded={scriptOpen}
          aria-controls={scriptBoxId}
          onClick={() => setScriptOpen((open) => !open)}
          className="flex w-full items-center justify-between px-4 py-3 text-left text-sm text-taupe hover:bg-elevated sm:hidden"
        >
          <span>{scriptOpen ? "Hide the script" : "Read along with the script"}</span>
          <span aria-hidden="true">{scriptOpen ? "▴" : "▾"}</span>
        </button>
      )}

      {/* SCRIPT — full text; the active line is highlighted and auto-scrolls. */}
      <div
        id={scriptBoxId}
        ref={scriptScrollRef}
        className={`relative max-h-[50vh] overflow-y-auto bg-[#faf7ef] px-4 py-6 sm:px-8 ${
          listenable && !isOwner && !scriptOpen ? "max-sm:hidden" : ""
        }`}
      >
        {rows.map((r, i) => {
          const isActive = i === active;
          return (
            <div
              key={r.elementIndex}
              ref={isActive ? activeLineRef : undefined}
              // With nothing to play, the script is simply there to be read: no
              // line to jump to, none dimmed as "not reached yet".
              {...(listenable
                ? { onClick: () => jumpTo(i), role: "button", title: "Jump to this line" }
                : {})}
              className={
                listenable
                  ? `mb-2 cursor-pointer rounded-lg px-3 py-2 transition-colors hover:bg-tan/20 ${
                      isActive
                        ? "bg-brick/10 ring-1 ring-brick/25"
                        : i < active
                          ? "opacity-70 hover:opacity-100"
                          : "opacity-45 hover:opacity-100"
                    }`
                  : "mb-2 rounded-lg px-3 py-2"
              }
            >
              {r.sceneHeading && (
                <div className="mb-2 font-mono text-xs font-bold uppercase tracking-wider text-ink">
                  {r.sceneHeading}
                </div>
              )}
              {r.kind === "narrator" ? (
                <div>
                  <div className="mb-1 font-mono text-xs font-bold uppercase tracking-wide text-muted">
                    Narrator
                  </div>
                  <p className="font-mono text-[15px] leading-relaxed text-taupe">{r.text}</p>
                </div>
              ) : (
                <div className="text-center">
                  {r.character && (
                    <div className="font-mono text-sm font-bold uppercase tracking-wide text-ink">
                      {r.character}
                    </div>
                  )}
                  <p className="mx-auto mt-1 max-w-md font-mono text-[15px] leading-relaxed text-ink">
                    {r.text}
                  </p>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {previewStop && (
        <div className="border-t border-tan bg-brick/5 px-4 py-5 text-center">
          {manifestRef.current.size === 0 ? (
            <>
              <div className="font-slab text-base">🔒 This read is locked</div>
              <p className="mx-auto mt-1 max-w-md text-sm text-taupe">
                {isOwner
                  ? "Unlock the full read to hear your script performed — every line, every voice."
                  : "The writer hasn't unlocked this read yet. Want to hear Prelogue in action?"}
              </p>
            </>
          ) : (
            <>
              <div className="font-slab text-base">🔒 That&rsquo;s the free preview</div>
              <p className="mx-auto mt-1 max-w-md text-sm text-taupe">
                You&rsquo;ve heard the opening. Unlock the full read to hear the rest of the script.
              </p>
            </>
          )}
          {isOwner ? (
            <button
              onClick={() =>
                document
                  .getElementById("owner-unlock")
                  ?.scrollIntoView({ behavior: "smooth", block: "center" })
              }
              className="mt-3 rounded-lg bg-brick px-5 py-2 text-sm font-medium text-white"
            >
              Unlock the full read →
            </button>
          ) : (
            <Link
              href="/script/booth-nine"
              className="mt-3 inline-flex rounded-lg border border-brick px-5 py-2 text-sm font-medium text-brick hover:bg-brick/10"
            >
              ▶ Play the free demo scene
            </Link>
          )}
        </div>
      )}

      {needsTap && (
        <button
          onClick={handleTap}
          className="w-full border-t border-tan bg-brick/10 px-4 py-3 text-sm font-medium text-brick"
        >
          ▶ Tap to play the audio
        </button>
      )}

      {showPicker && listenable && (
        <VoicePicker
          scriptId={scriptId}
          characters={characters}
          startConfig={overrideRef.current ?? voiceConfig ?? { mode: "per_character" }}
          submissionsByRole={subsByRole}
          linesByRole={linesByRole}
          startCast={Object.fromEntries(castMapRef.current)}
          writersCast={writersCast}
          canChangeVoices={canChangeVoices}
          canPersist={isOwner}
          // Demo visitors (can re-cast, but don't own the script) may only
          // apply pre-generated voices — the rest show locked. Writers on
          // their own scripts get the whole library.
          restrictedVoices={canChangeVoices && !isOwner ? DEMO_VOICE_SET : null}
          onSaveConfig={persistConfig}
          onApply={applyVoices}
          startOn={pickerStart}
          onClose={() => {
            setShowPicker(false);
            setPickerStart("cast");
          }}
          changesLeft={
            canChangeVoices ? Math.max(0, MAX_VOICE_CHANGES_PER_DAY - changesUsed) : undefined
          }
        />
      )}
    </div>
  );
}
