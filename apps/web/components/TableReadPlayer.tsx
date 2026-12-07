"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  announceReadChanged,
  buildRows,
  prepareVoiceCues,
  unvoicedMessage,
  DEFAULT_AMBIENCE_VOLUME,
} from "@/lib/shared";
import type { AmbienceConfig, ParsedScript, VoiceCueEntry, VoiceConfig } from "@/lib/shared";
import type { VoiceFailReason } from "@/lib/shared/voiceCues";
import { getBrowserClient } from "@/lib/supabase/client";
import { signPathsCached } from "@/lib/shared/signedUrlCache";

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
  const [preparing, setPreparing] = useState(false);
  const [progress, setProgress] = useState(0);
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
  const [genWarn, setGenWarn] = useState<{ missing: number; reason?: VoiceFailReason } | null>(
    null
  );
  // Lines a house voice is reading because the chosen voice wouldn't. The read
  // is whole; the writer is told so they can re-cast the role if they'd rather.
  const [standInNote, setStandInNote] = useState<{ lines: number; roles: string[] } | null>(null);
  // Out of credits: shown with a top-up link instead of a raw error string.
  const [creditWall, setCreditWall] = useState<{ needed: number; balance: number } | null>(null);
  // "This will use N credits" — asked before any spend, never after.
  const [confirmSpend, setConfirmSpend] = useState<{
    needed: number;
    balance: number;
    go: () => void;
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

  const stop = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    audioRef.current?.pause();
    videoRef.current?.pause();
    ambienceRef.current?.pause();
  }, []);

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
        }
        return;
      }

      clipEndRef.current = null;
      setShowVideo(false);
      video?.pause();
      const cue = manifestRef.current.get(row.elementIndex);

      // No audio for this line. If we've crossed the paywall preview boundary on
      // a locked script, stop with an "unlock to continue" card instead of
      // silently walking the rest of the (unvoiced) script.
      if (!audio || !cue?.signedUrl) {
        setReveal(row.text.length);
        if (lockedRef.current && row.elementIndex > previewMaxIdxRef.current) {
          playingRef.current = false;
          setPlaying(false);
          setPreviewStop(true);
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
      }
    },
    [rows, stop, syncAmbience, preloadClips]
  );

  // Media events (AI audio AND the actor clip video): type the line ∝ playback,
  // advance on end. Whichever element is playing fires these.
  useEffect(() => {
    const audio = audioRef.current;
    const video = videoRef.current;
    const onTime = (e: Event) => {
      const m = e.currentTarget as HTMLMediaElement;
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
    const onEnded = () => {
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

  const ensureReady = useCallback(async () => {
    // Re-generate whenever the chosen voices change (keyed on the override).
    const key = overrideRef.current ? JSON.stringify(overrideRef.current) : "default";
    if (preparedKeyRef.current === key) {
      setReady(true); // already prepared (e.g. a cast-only re-apply)
      return true;
    }
    setPreparing(true);
    setError(null);
    setGenWarn(null);
    setStandInNote(null);
    setPreviewStop(false);
    try {
      const client = getBrowserClient();
      const m = await prepareVoiceCues(client, scriptId, {
        onProgress: setProgress,
        voiceConfig: overrideRef.current ?? undefined,
        onResult: (r) => {
          lockedRef.current = r.locked;
          const missing = r.failed + r.remaining;
          setGenWarn(missing > 0 ? { missing, reason: r.failedReason } : null);
          setStandInNote(
            (r.standIns ?? 0) > 0 ? { lines: r.standIns ?? 0, roles: r.standInRoles ?? [] } : null
          );
        },
      });
      manifestRef.current = m;
      announceReadChanged(); // lines were just voiced: the export card's note is out of date
      // Highest voiced element index; past it on a locked script is the paywall.
      // A locked script now voices NOTHING (no free preview), so an empty
      // manifest on a locked script gates from the very first row (-1).
      let maxIdx = -1;
      for (const k of m.keys()) if (k > maxIdx) maxIdx = k;
      previewMaxIdxRef.current = m.size > 0 ? maxIdx : lockedRef.current ? -1 : Infinity;
      preparedKeyRef.current = key;
      setReady(true);
      setPreparing(false);
      return true;
    } catch (e) {
      setPreparing(false);
      announceReadChanged(); // some lines may have been voiced before it stopped
      const err = e as Error & { code?: string; needed?: number; balance?: number };
      if (err?.code === "insufficient_credits") {
        setCreditWall({ needed: err.needed ?? 0, balance: err.balance ?? 0 });
        return false;
      }
      setError(e instanceof Error ? e.message : "Couldn't prepare the audio.");
      return false;
    }
  }, [scriptId]);

  const applyVoices = useCallback(
    async (cfg: VoiceConfig, cast: Record<string, string> = {}) => {
      setShowPicker(false);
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
      // Price the re-cast before spending anything.
      if (!(await confirmIfCostly())) return;
      await ensureReady(); // regenerates with the new voices (keyed on override)
      playingRef.current = true;
      setPlaying(true);
      playRow(0);
    },
    [ensureReady, playRow, stop, isOwner, scriptId, preloadClips, canChangeVoices]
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

  /** Price the pending generation first. Returns true when it's free (or the
   *  writer already agreed to spend); false when we're waiting on a decision. */
  const confirmIfCostly = useCallback(async (): Promise<boolean> => {
    // Nothing to price on the demo or a script that's fully cached.
    if (preparedKeyRef.current === (overrideRef.current ? JSON.stringify(overrideRef.current) : "default")) {
      return true;
    }
    try {
      const { data } = await getBrowserClient().functions.invoke("generate-voice-cues", {
        body: {
          script_id: scriptId,
          dry_run: true,
          ...(overrideRef.current ? { voice_config: overrideRef.current } : {}),
        },
      });
      // The whole read, not only its first run of 80 lines (credits_needed):
      // a writer was told "5 credits" for a read that took 29.
      const priced = data as { credits_needed?: number; credits_to_finish?: number } | null;
      const needed = Number(priced?.credits_to_finish ?? priced?.credits_needed ?? 0);
      const balance = Number((data as { balance?: number } | null)?.balance ?? 0);
      if (needed <= 0) return true;
      return await new Promise<boolean>((resolve) => {
        setConfirmSpend({
          needed,
          balance,
          go: () => {
            setConfirmSpend(null);
            resolve(true);
          },
        });
      });
    } catch {
      return true; // pricing is best-effort; never block playback on it
    }
  }, [scriptId]);

  const handlePlay = useCallback(async () => {
    if (playing) {
      stop();
      return;
    }
    if (!(await confirmIfCostly())) return;
    await ensureReady();
    playingRef.current = true;
    setPlaying(true);
    playRow(activeRef.current);
  }, [playing, ensureReady, playRow, stop, confirmIfCostly]);

  const handleTap = useCallback(() => {
    setNeedsTap(false);
    playingRef.current = true;
    setPlaying(true);
    playRow(activeRef.current);
  }, [playRow]);

  // Click a line in the script to jump there (forward or back).
  const jumpTo = useCallback(
    (i: number) => {
      activeRef.current = i;
      setActive(i);
      setReveal(0);
      if (!ready) return; // not generated yet — just move the cursor; Play starts here
      playingRef.current = true;
      setPlaying(true);
      playRow(i);
    },
    [ready, playRow]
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
  const stageText = playing && activeRow ? activeRow.text.slice(0, reveal) : activeRow?.text ?? "";
  const stageCursor = !!(playing && activeRow && reveal < activeRow.text.length);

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
                <p className="max-w-xl font-mono text-lg leading-relaxed text-ink sm:text-xl">
                  {stageText}
                  {stageCursor && <span className="animate-pulse">▌</span>}
                </p>
              </>
            ) : (
              <p className="font-mono text-sm text-muted">Press play to begin the read.</p>
            )}
          </div>
        )}
        {/* Phones, before the read starts: the stage is one big Play. At rest it showed
            the first line in large type, which on a phone reads as a page of text,
            not as something to press. */}
        {!ready && !preparing && !playing && (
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
          disabled={preparing}
          className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-brick px-4 py-2 text-sm font-medium text-white disabled:opacity-60 max-sm:py-2.5"
        >
          {preparing
            ? `Generating ${Math.round(progress * 100)}%`
            : playing
              ? "❚❚ Pause"
              : "▶ Play"}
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

      {preparing && (
        <div className="h-1 w-full bg-tan/40">
          <div
            className="h-full bg-brick transition-all"
            style={{ width: `${Math.round(progress * 100)}%` }}
          />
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
              onClick={() => setConfirmSpend(null)}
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

      {genWarn && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-t border-tan/40 bg-brick/5 px-4 py-2 text-sm text-brick"
        >
          <span>{unvoicedMessage(genWarn.missing, genWarn.reason)}</span>
          <button
            onClick={() => {
              preparedKeyRef.current = null;
              setGenWarn(null);
              ensureReady();
            }}
            className="rounded-md border border-brick px-2 py-0.5 text-xs font-medium hover:bg-brick/10"
          >
            Retry
          </button>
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
