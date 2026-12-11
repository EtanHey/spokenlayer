/**
 * Clone synthesis streaming contract v1: frame types and the grammar validator.
 *
 * The spec is docs/streaming-contract.md. Both the stub server
 * (scripts/clone-stream-stub.ts) and the real clone daemon's streaming mode
 * are checked by validateStream(), so a client built against the stub sees
 * the same grammar the daemon will serve.
 */

export const STREAM_SAMPLE_RATE = 24_000;
export const STREAM_CHANNELS = 1;
export const STREAM_FORMAT = "s16le";
/** About 320 ms of audio per frame; the last frame may be shorter. */
export const STREAM_FRAME_SAMPLES = 7_680;
export const STREAM_CONTENT_TYPE = "application/x-ndjson";

export const STREAM_PRIORITIES = ["interactive", "prefetch", "batch"] as const;
export type StreamPriority = (typeof STREAM_PRIORITIES)[number];

export const END_STATUSES = ["ok", "runaway_cut", "cancelled", "error"] as const;
export type EndStatus = (typeof END_STATUSES)[number];

export const RUNAWAY_REASONS = ["token_cap", "duration_cap", "deadline", "repetition"] as const;
export type RunawayReason = (typeof RUNAWAY_REASONS)[number];

export const CANCEL_REASONS = ["client", "preempted", "superseded", "engine_stopped"] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

/** States a DELETE /synthesize/{request_id} reply can carry. */
export type CancelAckState = "queued" | "running" | "done" | "unknown" | "stopping";

export interface StreamStages {
  queue_ms?: number;
  load_ms?: number;
  first_frame_ms?: number;
  [stage: string]: number | undefined;
}

export interface StartFrame {
  type: "start";
  request_id: string;
  sample_rate: typeof STREAM_SAMPLE_RATE;
  channels: typeof STREAM_CHANNELS;
  format: typeof STREAM_FORMAT;
  queue_position: number;
}

export interface AudioFrame {
  type: "audio";
  seq: number;
  sample_offset: number;
  samples: number;
  /** Base64 of PCM s16le, 24 kHz mono: exactly 2 × samples bytes. */
  pcm: string;
}

export interface EndFrame {
  type: "end";
  status: EndStatus;
  total_samples: number;
  duration_ms: number;
  reason?: string;
  cut_at_sample?: number;
  stages?: StreamStages;
}

export type StreamFrame = StartFrame | AudioFrame | EndFrame;

/** Fields a streaming POST /synthesize body adds to today's body. */
export interface StreamRequestFields {
  stream: true;
  request_id: string;
  priority?: StreamPriority;
}

export interface ValidateStreamOptions {
  /**
   * Index of the first stream line written after the DELETE reply was sent
   * (server side), or received after it arrived once everything already in
   * flight was drained (client side). No audio frame may sit at or after it,
   * and an end frame there must be cancelled/client.
   */
  ackIndex?: number;
  /** The request_id the start frame must carry. */
  requestId?: string;
  /** The client disconnected first, so a missing end frame is allowed. */
  clientDisconnected?: boolean;
}

export interface StreamValidation {
  ok: boolean;
  errors: string[];
  frames: StreamFrame[];
  /** Sum of audio samples delivered. */
  deliveredSamples: number;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function isUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Bytes the base64 string decodes to, or null if it is not strict base64. */
export function base64DecodedLength(pcm: string): number | null {
  if (!BASE64.test(pcm)) return null;
  const padding = pcm.endsWith("==") ? 2 : pcm.endsWith("=") ? 1 : 0;
  return (pcm.length / 4) * 3 - padding;
}

/** Milliseconds of audio in `samples` at the contract sample rate. */
export function samplesToMs(samples: number): number {
  return (samples * 1000) / STREAM_SAMPLE_RATE;
}

/**
 * Check one response body, split into NDJSON lines, against the v1 grammar.
 * Blank trailing lines (a final newline) are ignored.
 */
export function validateStream(
  rawLines: readonly string[],
  options: ValidateStreamOptions = {},
): StreamValidation {
  const errors: string[] = [];
  const frames: StreamFrame[] = [];
  const lines = [...rawLines];
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  let startSeen = 0;
  let endIndex = -1;
  let nextSeq = 0;
  let nextOffset = 0;
  const { ackIndex } = options;
  if (ackIndex !== undefined && !isNonNegativeInt(ackIndex)) {
    errors.push(`ackIndex must be a non-negative integer, got ${String(ackIndex)}`);
  }

  lines.forEach((line, index) => {
    const at = `line ${index}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      errors.push(`${at}: not JSON`);
      return;
    }
    if (!isRecord(parsed)) {
      errors.push(`${at}: not a JSON object`);
      return;
    }
    if (endIndex !== -1) {
      errors.push(`${at}: frame after end (end was line ${endIndex})`);
    }
    switch (parsed.type) {
      case "start": {
        startSeen += 1;
        if (index !== 0) errors.push(`${at}: start is not the first frame`);
        if (startSeen > 1) errors.push(`${at}: second start frame`);
        if (typeof parsed.request_id !== "string" || parsed.request_id === "") {
          errors.push(`${at}: start.request_id missing`);
        } else if (options.requestId !== undefined && parsed.request_id !== options.requestId) {
          errors.push(`${at}: start.request_id ${parsed.request_id} != ${options.requestId}`);
        }
        if (parsed.sample_rate !== STREAM_SAMPLE_RATE) errors.push(`${at}: start.sample_rate must be ${STREAM_SAMPLE_RATE}`);
        if (parsed.channels !== STREAM_CHANNELS) errors.push(`${at}: start.channels must be ${STREAM_CHANNELS}`);
        if (parsed.format !== STREAM_FORMAT) errors.push(`${at}: start.format must be ${STREAM_FORMAT}`);
        if (!isNonNegativeInt(parsed.queue_position)) errors.push(`${at}: start.queue_position must be a non-negative integer`);
        frames.push(parsed as unknown as StartFrame);
        return;
      }
      case "audio": {
        if (startSeen === 0) errors.push(`${at}: audio before start`);
        if (ackIndex !== undefined && index >= ackIndex) {
          errors.push(`${at}: audio after the cancel ack (ack index ${ackIndex})`);
        }
        if (parsed.seq !== nextSeq) {
          errors.push(`${at}: seq ${String(parsed.seq)}, expected ${nextSeq}`);
        }
        if (!isNonNegativeInt(parsed.samples) || parsed.samples === 0) {
          errors.push(`${at}: samples must be a positive integer`);
        }
        if (parsed.sample_offset !== nextOffset) {
          errors.push(`${at}: sample_offset ${String(parsed.sample_offset)}, expected ${nextOffset} (gap or overlap)`);
        }
        if (typeof parsed.pcm !== "string") {
          errors.push(`${at}: pcm missing`);
        } else {
          const bytes = base64DecodedLength(parsed.pcm);
          if (bytes === null) errors.push(`${at}: pcm is not valid base64`);
          else if (isNonNegativeInt(parsed.samples) && bytes !== parsed.samples * 2) {
            errors.push(`${at}: pcm decodes to ${bytes} bytes, expected ${parsed.samples * 2}`);
          }
        }
        // Continue from what the frame claims, so one bad frame reports once.
        nextSeq = (isNonNegativeInt(parsed.seq) ? parsed.seq : nextSeq) + 1;
        const samples = isNonNegativeInt(parsed.samples) ? parsed.samples : 0;
        nextOffset = (isNonNegativeInt(parsed.sample_offset) ? parsed.sample_offset : nextOffset) + samples;
        frames.push(parsed as unknown as AudioFrame);
        return;
      }
      case "end": {
        if (startSeen === 0) errors.push(`${at}: end before start`);
        if (endIndex !== -1) errors.push(`${at}: second end frame`);
        else endIndex = index;
        checkEnd(parsed, at, nextOffset, errors);
        if (ackIndex !== undefined && index >= ackIndex
            && (parsed.status !== "cancelled" || parsed.reason !== "client")) {
          errors.push(`${at}: end after the cancel ack must be cancelled/client`);
        }
        frames.push(parsed as unknown as EndFrame);
        return;
      }
      default:
        errors.push(`${at}: unknown frame type ${JSON.stringify(parsed.type)}`);
    }
  });

  if (lines.length === 0) errors.push("empty stream: no start frame");
  else if (startSeen === 0) errors.push("no start frame");
  if (endIndex === -1 && !options.clientDisconnected) errors.push("no end frame");
  if (endIndex !== -1 && endIndex !== lines.length - 1) errors.push(`end is line ${endIndex}, not the last line`);

  return { ok: errors.length === 0, errors, frames, deliveredSamples: nextOffset };
}

function checkEnd(end: Record<string, unknown>, at: string, delivered: number, errors: string[]): void {
  const status = end.status;
  if (!(END_STATUSES as readonly unknown[]).includes(status)) {
    errors.push(`${at}: end.status ${JSON.stringify(status)} is not one of ${END_STATUSES.join("|")}`);
  }
  if (!isNonNegativeInt(end.total_samples)) {
    errors.push(`${at}: end.total_samples must be a non-negative integer`);
  } else if (end.total_samples !== delivered) {
    errors.push(`${at}: end.total_samples ${end.total_samples} != delivered samples ${delivered}`);
  }
  if (typeof end.duration_ms !== "number" || !Number.isFinite(end.duration_ms)) {
    errors.push(`${at}: end.duration_ms must be a number`);
  } else if (isNonNegativeInt(end.total_samples)
             && Math.abs(end.duration_ms - samplesToMs(end.total_samples)) > 1) {
    errors.push(`${at}: end.duration_ms ${end.duration_ms} does not match total_samples`);
  }
  const reason = end.reason;
  if (status === "ok" && reason !== undefined) errors.push(`${at}: end ok carries a reason`);
  if (status === "runaway_cut" && !(RUNAWAY_REASONS as readonly unknown[]).includes(reason)) {
    errors.push(`${at}: runaway_cut reason ${JSON.stringify(reason)} is not one of ${RUNAWAY_REASONS.join("|")}`);
  }
  if (status === "cancelled" && !(CANCEL_REASONS as readonly unknown[]).includes(reason)) {
    errors.push(`${at}: cancelled reason ${JSON.stringify(reason)} is not one of ${CANCEL_REASONS.join("|")}`);
  }
  if (status === "error" && (typeof reason !== "string" || reason.trim() === "")) {
    errors.push(`${at}: error end needs a reason`);
  }
  if (status === "runaway_cut") {
    if (end.cut_at_sample !== end.total_samples || end.cut_at_sample !== delivered) {
      errors.push(`${at}: runaway_cut needs cut_at_sample == total_samples == delivered samples `
        + `(${String(end.cut_at_sample)}, ${String(end.total_samples)}, ${delivered})`);
    }
  } else if (end.cut_at_sample !== undefined) {
    errors.push(`${at}: cut_at_sample on a ${String(status)} end`);
  }
  if (end.stages !== undefined && !isRecord(end.stages)) {
    errors.push(`${at}: end.stages must be an object`);
  }
}

/** Split an NDJSON body into lines (drops one trailing newline). */
export function splitNdjson(body: string): string[] {
  const lines = body.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
