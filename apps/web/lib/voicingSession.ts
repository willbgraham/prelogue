import type { ScriptRow } from "@/lib/shared/buildRows";
import type { VoiceConfig } from "@/lib/shared/types";
import {
  loadManifest,
  voiceRead,
  type SupabaseClientLike,
  type VoiceCallError,
  type VoiceCueEntry,
  type VoiceRound,
  type VoiceRunResult,
} from "@/lib/shared/voiceCues";

/**
 * The voicing of one read, for one choice of voices, while it is being played.
 *
 * Play used to voice the whole read before a sound came out: eight or nine
 * minutes for a feature, with nothing to hear and the phone free to lock in the
 * meantime (a paying writer on an iPhone never heard their read on the page).
 * Now the read is voiced a run at a time (the server voices up to 80 lines a
 * run, in script order, and rewrites the read's manifest at the end of each),
 * and after every run this reads the manifest again, so the player can start on
 * the first lines and keep going while the rest is voiced.
 *
 * One session runs per page: pressing Play again, or applying the same voices,
 * joins it. A writer last night pressed Apply while Play was voicing and two
 * loops ran side by side, one waiting on the other the whole time.
 */

/** A client that can renew the caller's sign-in as well (the browser client can). */
export type VoicingClient = SupabaseClientLike & {
  auth?: { refreshSession(): Promise<{ data: { session: unknown } | null; error: unknown }> };
};

export type VoicingPhase =
  /** Voicing, or about to try again after a short drop. */
  | "running"
  /** Stopped on a passing trouble. Resume (or the page coming back) carries on. */
  | "paused"
  /** The credits the read draws on ran out. */
  | "credits"
  /** The sign-in expired and could not be renewed. */
  | "signin"
  /** The server has voiced all it will (or given up on what it couldn't). */
  | "done";

export interface VoicingState {
  phase: VoicingPhase;
  /** 0..1 over the lines this session set out to voice. */
  progress: number;
  /** Another run of this read (another tab, the export card) holds it; this one waits its turn. */
  waitingForOther: boolean;
  /** Whether the read is locked (the writer's free taste only), once a run has said. */
  locked: boolean | null;
  /** "paused" and "signin": why, in plain words. */
  reason: string | null;
  /** "credits": what the next run needed, and what was left. */
  needed: number;
  balance: number;
  /** "done": the server's last figures (lines it couldn't voice, stand-ins). */
  result: VoiceRunResult | null;
}

/** What the player does at a row with no clip yet. */
export type GapAction = "wait" | "skip" | "stop";

export interface VoicingSessionOptions {
  client: VoicingClient;
  scriptId: string;
  /** Sent with every run: the voices chosen on this page. Null: the script's saved voices. */
  voiceConfig: VoiceConfig | null;
  /** The voices in force (the chosen ones, else the saved ones): how lines share a clip. */
  voicesInForce?: VoiceConfig | null;
  /** The read's rows, in order (buildRows). */
  rows: ScriptRow[];
  /** From the price check: where the manifest for these voices is, so what is voiced already plays at once. */
  manifestPath?: string | null;
  onChange?: (state: VoicingState) => void;
  /** The cues as they now stand (element_index → cue), after each reading of the manifest. */
  onCues?: (cues: Map<number, VoiceCueEntry>) => void;
  /** Each time another run of this read holds it and this one waits. */
  onWait?: () => void;
  /** How long to wait before each automatic try after a dropped connection or a server error. */
  retryDelaysMs?: number[];
  /** How long to wait between asks while another run holds the read. */
  waitMs?: number;
  /** The longest it waits for the last run's lines before saying the voicing stopped (default 8 s). */
  stopReadMs?: number;
  maxRounds?: number;
}

export const SIGNIN_EXPIRED =
  "Your sign-in has expired. Reload the page to sign in again; everything voiced so far is kept.";
const DROPPED = "Voicing paused: the connection dropped. Nothing is lost, and it carries on where it stopped.";
const NO_ANSWER = "Voicing paused: the voice service didn’t answer. Nothing is lost, and it carries on where it stopped.";

const normalize = (t: string | undefined) => (t || "").replace(/\s+/g, " ").trim();

/** A row the server voices: dialogue or action with words in it (see generate-voice-cues). */
export function isVoiceable(row: ScriptRow): boolean {
  return normalize(row.text) !== "";
}

// "MARSH (V.O.)" speaks in MARSH's voice, as on the server.
const baseName = (name?: string) => (name || "").replace(/(\s*\([^)]*\))+\s*$/g, "").trim().toUpperCase();

/**
 * Which clip a row will be, as near as the page can tell: the server voices a
 * clip once however many lines share it (same voice, same words, same
 * settings), and counts its runs in clips, not lines.
 */
function clipKey(row: ScriptRow, voices: VoiceConfig | null | undefined): string {
  const own = voices?.line_settings?.[String(row.elementIndex)];
  if (own) return `#${row.elementIndex}`; // a line with its own settings has its own clip
  const text = normalize(row.text);
  if (voices?.mode === "single") return `|${text}`;
  const who = row.kind === "narrator" ? "\u0000narrator" : baseName(row.character);
  return `${who}|${text}`;
}

/**
 * The rows the last run tried and could not voice.
 *
 * The server voices the lines still missing in script order, and tries again
 * first, next run, the ones that failed; so among the lines still missing after
 * a run, the ones it failed come first and the ones it has not reached come
 * after. It says how many of each (`failed`, `remaining`), counted in clips.
 * A row among the first `failed` clips still missing was tried: the player
 * passes over it instead of waiting for it. The count is never more than both
 * figures allow, so a line the server has not reached yet is never passed over
 * for one that has failed.
 *
 * Lines refused for their content (`refused`) are neither: the server names
 * them itself and counts them in neither figure, so they are left out here.
 */
export function failedRows(
  rows: ScriptRow[],
  cues: Map<number, unknown>,
  failed: number,
  remaining: number,
  voices?: VoiceConfig | null,
  refused?: ReadonlySet<number>
): Set<number> {
  const out = new Set<number>();
  if (!(failed > 0)) return out;
  const order = new Map<string, number[]>();
  for (const row of rows) {
    if (!isVoiceable(row) || cues.has(row.elementIndex) || refused?.has(row.elementIndex)) continue;
    const k = clipKey(row, voices);
    const at = order.get(k);
    if (at) at.push(row.elementIndex);
    else order.set(k, [row.elementIndex]);
  }
  const cut = Math.min(failed, order.size - Math.max(0, remaining));
  let i = 0;
  for (const idxs of order.values()) {
    if (i++ >= cut) break;
    for (const idx of idxs) out.add(idx);
  }
  return out;
}

export class VoicingSession {
  readonly key: string;
  state: VoicingState = {
    phase: "running",
    progress: 0,
    waitingForOther: false,
    locked: null,
    reason: null,
    needed: 0,
    balance: 0,
    result: null,
  };
  cues = new Map<number, VoiceCueEntry>();

  private readonly o: VoicingSessionOptions;
  private cancelled = false;
  private looping = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retries = 0;
  private renewedSignIn = false;
  private initial = -1;
  private manifestPath: string | null;
  private lastRound: VoiceRound | null = null;
  private failed = new Set<number>();
  /** Rows left out for their content: never voiced, so never waited for. */
  private refused = new Set<number>();
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  /** The run the reading in hand began after (a newer one means it must read again). */
  private readingAfter: VoiceRound | null = null;
  private lastRefreshAt = 0;

  constructor(key: string, options: VoicingSessionOptions) {
    this.key = key;
    this.o = options;
    this.manifestPath = options.manifestPath ?? null;
  }

  /** Begin: what is voiced already is read at once, and the voicing starts beside it. */
  start(): void {
    if (this.manifestPath) void this.refresh();
    void this.loop();
  }

  /** Carry on (Resume, Retry, Play after a top-up). Never starts a second loop. */
  resume(): void {
    if (this.cancelled || this.looping) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retries = 0;
    this.renewedSignIn = false;
    void this.loop();
  }

  /** The page is back (shown again, or online): carry on if voicing stopped on a passing trouble. */
  wake(): void {
    if (this.cancelled || this.looping) return;
    if (this.state.phase === "paused" || this.retryTimer) this.resume();
  }

  /** Stop at the end of the run in hand (other voices were chosen, or the page closed). */
  cancel(): void {
    this.cancelled = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** Read the manifest again if the last reading is older than `ms` (another tab may be voicing this read). */
  refreshIfOlderThan(ms: number): void {
    if (Date.now() - this.lastRefreshAt >= ms) void this.refresh();
  }

  /**
   * What the player does at a row with no clip: wait while the read is being
   * voiced, pass over a line the server couldn't voice or was refused, or stop
   * at the edge of what is voiced when voicing can't go on by itself.
   */
  gapAction(row: ScriptRow): GapAction {
    if (!isVoiceable(row) || this.failed.has(row.elementIndex) || this.refused.has(row.elementIndex)) {
      return "skip";
    }
    switch (this.state.phase) {
      case "running":
      case "paused": // carries on when the page or the connection comes back
        return "wait";
      case "credits":
      case "signin":
        return "stop";
      case "done":
        // Lines it tried and gave up on are passed over; if it stopped short of
        // the end (the provider refusing everything, the demo's daily budget,
        // the writer's voicing on hold), the read stops at the edge rather than
        // walking hundreds of silent lines.
        return (this.state.result?.remaining ?? 0) > 0 ? "stop" : "skip";
    }
  }

  private set(patch: Partial<VoicingState>): void {
    this.state = { ...this.state, ...patch };
    if (!this.cancelled) this.o.onChange?.(this.state);
  }

  private async loop(): Promise<void> {
    if (this.looping || this.cancelled) return;
    this.looping = true;
    let next: "again" | null = null;
    this.set({ phase: "running", reason: null, waitingForOther: false });
    try {
      const run = await voiceRead(this.o.client, this.o.scriptId, {
        voiceConfig: this.o.voiceConfig ?? undefined,
        // A run voices up to 80 lines; a long feature is a couple of thousand.
        maxRounds: this.o.maxRounds ?? 400,
        waitMs: this.o.waitMs,
        shouldCancel: () => this.cancelled,
        onRound: (r) => this.onRound(r),
        onWait: () => {
          if (!this.state.waitingForOther) this.set({ waitingForOther: true });
          this.o.onWait?.();
        },
      });
      if (this.cancelled || run.cancelled) return;
      if (run.manifestPath) this.manifestPath = run.manifestPath;
      await this.refresh(); // the last run's lines are in hand before it says it is done
      if (this.cancelled) return;
      this.set({ phase: "done", progress: 1, waitingForOther: false, result: run });
    } catch (e) {
      if (!this.cancelled) next = await this.onTrouble(e);
    } finally {
      this.looping = false;
    }
    if (next === "again" && !this.cancelled) void this.loop();
  }

  private onRound(r: VoiceRound): void {
    this.lastRound = r;
    // Known at once, before the manifest is read again: a refused row has no clip to wait for.
    this.refused = new Set(r.refusedElements);
    this.retries = 0;
    this.renewedSignIn = false;
    if (r.manifestPath) this.manifestPath = r.manifestPath;
    if (this.initial < 0) this.initial = r.generated + r.failed + r.remaining;
    const p = this.initial <= 0 ? 1 : Math.min(0.99, (this.initial - r.remaining) / this.initial);
    this.set({
      progress: Math.max(this.state.progress, p),
      locked: r.locked,
      waitingForOther: false,
    });
    void this.refresh();
  }

  private async onTrouble(e: unknown): Promise<"again" | null> {
    const err = e as VoiceCallError & { code?: string; needed?: number; balance?: number };
    if (err?.code === "insufficient_credits") {
      await this.inHandBeforeStop();
      if (this.cancelled) return null;
      this.set({
        phase: "credits",
        needed: err.needed ?? 0,
        balance: err.balance ?? 0,
        waitingForOther: false,
        reason: null,
      });
      return null;
    }
    if (err?.status === 401) {
      // The sign-in ran out (a laptop asleep past the hour, a phone in a
      // pocket). Renew it once and carry on; if it can't be, say so.
      if (!this.renewedSignIn && this.o.client.auth) {
        this.renewedSignIn = true;
        try {
          const { data } = await this.o.client.auth.refreshSession();
          if (this.cancelled) return null;
          if (data?.session) return "again";
        } catch {
          /* falls through to the message */
        }
      }
      await this.inHandBeforeStop();
      if (this.cancelled) return null;
      this.set({ phase: "signin", reason: SIGNIN_EXPIRED, waitingForOther: false });
      return null;
    }
    const passing =
      !!err?.network || (typeof err?.status === "number" && (err.status >= 500 || err.status === 429));
    const delays = this.o.retryDelaysMs ?? [3000, 10000];
    if (passing && this.retries < delays.length) {
      // A short drop is not worth a word: try again by itself first.
      const wait = delays[this.retries++];
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        void this.loop();
      }, wait);
      return null;
    }
    const reason = err?.network
      ? DROPPED
      : passing || !err?.message
        ? NO_ANSWER
        : `Voicing paused: ${err.message.replace(/[.\s]+$/, "")}. Nothing is lost.`;
    this.set({ phase: "paused", reason, waitingForOther: false });
    return null;
  }

  /**
   * Before saying the voicing stopped and can't go on by itself (out of credits,
   * signed out): the lines the runs so far voiced are in hand, as before "done".
   * The next run's refusal can come back before the last run's lines are read,
   * and a player waiting at the edge would then stop on a line that is voiced.
   * Waits no longer than `stopReadMs`: a stalled reading must not hide the stop.
   */
  private async inHandBeforeStop(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.refresh(),
        new Promise<void>((done) => {
          timer = setTimeout(done, this.o.stopReadMs ?? 8000);
        }),
      ]);
    } catch {
      /* the stop is said all the same */
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Read the manifest again. Readings never overlap. Asked for during one, it
   * reads once more after it only if a run has landed since that one began
   * (otherwise the reading in hand is already the newest).
   */
  private refresh(): Promise<void> {
    if (this.refreshing) {
      if (this.lastRound !== this.readingAfter) this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      try {
        await this.refreshOnce();
      } finally {
        this.refreshing = null;
      }
      if (this.refreshAgain && !this.cancelled) {
        this.refreshAgain = false;
        await this.refresh();
      }
    })();
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    const path = this.manifestPath;
    if (!path) return;
    // The figures that go with what is read now: taken before it is read, so a
    // later run can only have voiced more than they say (never less).
    const round = this.lastRound;
    this.readingAfter = round;
    this.lastRefreshAt = Date.now();
    let cues: Map<number, VoiceCueEntry> | null = null;
    try {
      cues = await loadManifest(this.o.client, path, this.cues);
    } catch {
      cues = null;
    }
    if (this.cancelled || !cues) return;
    this.cues = cues;
    this.failed = round
      ? failedRows(
          this.o.rows,
          cues,
          round.failed,
          round.remaining,
          this.o.voicesInForce ?? this.o.voiceConfig,
          new Set(round.refusedElements)
        )
      : new Set();
    this.o.onCues?.(cues);
  }
}
