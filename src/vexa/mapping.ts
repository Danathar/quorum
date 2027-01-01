/** Map Vexa requests, statuses, and WebSocket frames to and from quorum contracts. */

import { BLOCKED_MESSAGE, LOBBY_TIMEOUT_MESSAGE } from "../errors.js";
import type { Logger } from "../log.js";
import type { MeetingState, Registry } from "../meeting.js";
import type { Metrics } from "../metrics.js";
import type { CreateBotRequest, VexaClient } from "./client.js";
import type { VexaFrame, VexaStream } from "./stream.js";

export const MS_PER_S = 1000;

/** Completion reasons that mean the platform refused a guest bot (contract state `blocked`). */
const BLOCKED_REASONS = new Set(["platform_join_refused", "auth_session_missing"]);
const LOBBY_TIMEOUT_REASONS = new Set(["awaiting_admission_timeout"]);

export interface MappedState {
  state: MeetingState;
  reason?: string;
}

/**
 * The message the two states that mean the meeting would not take the bot carry on their state
 * event (the contract's state events hold a human-readable `message` next to their `reason`):
 * both name the companion alternative, so a client following `/events` sees the same pointer
 * the `blocked` / `lobby_timeout` tool errors give, not a dead end (#236).
 */
export function refusalMessage(mapped: MappedState): { message: string } | undefined {
  if (mapped.state === "blocked") {
    return { message: BLOCKED_MESSAGE };
  }
  if (mapped.state === "failed" && mapped.reason === "lobby_timeout") {
    return { message: LOBBY_TIMEOUT_MESSAGE };
  }
  return undefined;
}

/** Vexa MeetingStatus (plus completion_reason / failure_stage) to the contract state. */
export function mapVexaStatus(
  status: string,
  completionReason?: string | null,
  failureStage?: string | null,
): MappedState {
  const reason = completionReason ?? undefined;
  switch (status) {
    case "requested":
    case "scheduled":
      return { state: "requested" };
    case "joining":
      return { state: "joining" };
    case "awaiting_admission":
      return { state: "lobby" };
    case "needs_help":
    case "needs_human_help":
      return { state: "lobby", reason: "needs_help" };
    case "active":
      return { state: "live" };
    case "stopping":
      return { state: "ended", reason: "stopping" };
    case "completed":
    case "failed": {
      if (reason && BLOCKED_REASONS.has(reason)) {
        return { state: "blocked", reason };
      }
      if (reason && LOBBY_TIMEOUT_REASONS.has(reason)) {
        return { state: "failed", reason: "lobby_timeout" };
      }
      if (status === "completed") {
        return reason ? { state: "ended", reason } : { state: "ended" };
      }
      const why = reason ?? (failureStage ? `failed_while_${failureStage}` : undefined);
      return why ? { state: "failed", reason: why } : { state: "failed" };
    }
    default:
      return { state: "joining", reason: status };
  }
}

export interface VexaSegment {
  segment_id?: unknown;
  speaker?: unknown;
  text?: unknown;
  start?: unknown;
  end?: unknown;
  start_time?: unknown;
  end_time?: unknown;
  completed?: unknown;
  source?: unknown;
  absolute_start_time?: unknown;
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
}

export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function person(name: unknown): { id: string; name: string } {
  const n = str(name)?.trim() || "unknown";
  return { id: n, name: n };
}

/** A seconds value at or above this is an epoch time rather than a session offset (Vexa chat.py). */
const EPOCH_THRESHOLD_S = 1_000_000_000;

/** Epoch milliseconds of a chat segment, derived the way Vexa derives chat_message.timestamp. */
export function chatTimestamp(seg: VexaSegment): number | undefined {
  const start = typeof seg.start === "number" ? seg.start : undefined;
  if (start !== undefined && start >= EPOCH_THRESHOLD_S) {
    return Math.round(start * MS_PER_S);
  }
  const abs = Date.parse(str(seg.absolute_start_time) ?? "");
  return Number.isNaN(abs) ? undefined : abs;
}

export interface VexaAdapterOptions {
  client: VexaClient;
  stream: VexaStream;
  registry: Registry;
  log: Logger;
  metrics?: Metrics | undefined;
  lobbyTimeoutS: number;
  echoWindowS: number;
  /** How long a confirmed chat.post waits for the bot's verdict (QUORUM_CHAT_CONFIRM_TIMEOUT_MS). */
  chatConfirmTimeoutMs?: number;
  /** Interval between delivery-record reads while waiting (QUORUM_CHAT_CONFIRM_POLL_MS). */
  chatConfirmPollMs?: number;
  /** How long a say waits for the bot to finish the line (QUORUM_SAY_CONFIRM_TIMEOUT_MS). */
  sayConfirmTimeoutMs?: number;
  /** How often a line's playback record is read (QUORUM_SAY_POLL_MS). */
  sayPollMs?: number;
  /** Longest a leave waits for speech and chat on their way (QUORUM_LEAVE_DRAIN_TIMEOUT_MS). */
  leaveDrainTimeoutMs?: number;
  /** Delay before the one retry of a reconnect resync (QUORUM_VEXA_RESYNC_RETRY_MS). */
  resyncRetryMs?: number;
}

/** A non-negative whole number of milliseconds, or undefined. */
export function durationOf(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
}

/**
 * The reserved line the bot plays as its listening tone instead of synthesizing it. The bot's
 * trigger is BOT_LISTENING_TONE_TRIGGER (hivecommons/vexa listening-tone.ts, default
 * "[[listening-tone]]"); deploy/base/values.yaml sets runtime.listeningToneTrigger to this
 * exact line, and test/deploy-pins.test.ts keeps the two equal. It rides the existing speak
 * route, so no contract changes; it is never a word a person would have said to be spoken.
 */
export const LISTENING_TONE_TEXT = "[[hive:listening-tone]]";

/** One say on its way through a meeting's queue, as barge-in (say.cancel) sees it. */
export interface VexaLine {
  /** The line went to the bot: only the stop route can end it now. */
  sent: boolean;
  /** say.cancel dropped it before it was sent, or the bot was told to stop it. */
  cancelled: boolean;
  /** Answers the say's caller `{cancelled: true}`; a no-op once the caller has its answer. */
  settle: () => void;
}

/** The meeting reference a frame carries: platform and native id, else Vexa's numeric id. */
export interface FrameMeetingRef {
  platform?: string;
  nativeId?: string;
  vexaId?: number;
}

/**
 * Reads the meeting reference out of a frame the way every consumer of the /ws stream must: the
 * nested `meeting` object first, each field falling back to the frame's own copy. Shared by the
 * adapter's routing and the join probe so the two cannot drift apart on what a frame names.
 */
export function frameMeetingRef(frame: VexaFrame): FrameMeetingRef {
  const ref = (frame.meeting ?? {}) as Record<string, unknown>;
  const vexaId = Number(ref.id ?? frame.meeting_id);
  return {
    platform: str(ref.platform) ?? str(frame.platform),
    nativeId: str(ref.native_id) ?? str(frame.native) ?? str(frame.native_meeting_id),
    ...(Number.isFinite(vexaId) ? { vexaId } : {}),
  };
}

/**
 * The transcript segments a frame carries, with their finality; `[]` for frames that carry none.
 * A `transcript` frame batches `confirmed` and `pending` segments; a standalone
 * `transcription_segment` frame is one segment. Shared by the adapter and the join probe.
 */
export function frameSegments(frame: VexaFrame): { seg: VexaSegment; final: boolean }[] {
  if (frame.type === "transcript") {
    const confirmed = Array.isArray(frame.confirmed) ? (frame.confirmed as VexaSegment[]) : [];
    const pending = Array.isArray(frame.pending) ? (frame.pending as VexaSegment[]) : [];
    return [
      ...confirmed.map((seg) => ({ seg, final: true })),
      ...pending.map((seg) => ({ seg, final: false })),
    ];
  }
  if (frame.type === "transcription_segment") {
    return [{ seg: frame as VexaSegment, final: frame.completed !== false }];
  }
  return [];
}

/** The join every consumer sends to `POST /bots`; the adapter's `meeting.join` and the probe alike. */
export interface JoinBotSpec {
  platform: string;
  nativeId: string;
  botName: string;
  /**
   * The bot's own admission bound in **milliseconds**: Vexa resolves it into the invocation's
   * `waitingRoomTimeout`, which the bot consumes as `waitingRoomTimeoutMs` (join-driver.ts), so a
   * lobby-stuck bot leaves on its own after this long.
   */
  lobbyTimeoutMs: number;
  passcode?: string;
  meetingUrl?: string;
  teamsBaseHost?: string;
  /** Ask for the voice agent (the adapter's `voice` join argument). */
  voice?: boolean;
}

/** Builds the `POST /bots` body, so the probe exercises byte-for-byte the join meetings depend on. */
export function buildCreateBotRequest(spec: JoinBotSpec): CreateBotRequest {
  return {
    platform: spec.platform,
    native_meeting_id: spec.nativeId,
    bot_name: spec.botName,
    recording_enabled: false,
    automatic_leave: { max_wait_for_admission: spec.lobbyTimeoutMs },
    ...(spec.voice ? { voice_agent_enabled: true } : {}),
    ...(spec.passcode ? { passcode: spec.passcode } : {}),
    ...(spec.meetingUrl ? { meeting_url: spec.meetingUrl } : {}),
    ...(spec.teamsBaseHost ? { teams_base_host: spec.teamsBaseHost } : {}),
  };
}
