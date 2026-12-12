export type ClonePriority = "interactive" | "prefetch" | "batch";
type State = "queued" | "loading" | "generating";

export interface CloneAudio {
  seq: number;
  sampleOffset: number;
  pcm: Int16Array;
}

export interface CloneEnd {
  status: "ok" | "runaway_cut" | "cancelled" | "error";
  total_samples: number;
  duration_ms: number;
  reason?: string;
  cut_at_sample?: number;
  stages?: Record<string, number>;
}

export class CloneStreamError extends Error {
  constructor(readonly kind: "protocol" | "timeout" | "http" | "disconnect" | "network",
    message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, options);
  }
}

interface Clock {
  now(): number;
  schedule(callback: () => void, ms: number): () => void;
}
const systemClock: Clock = {
  now: () => performance.now(),
  schedule(callback, ms) {
    const timer = setTimeout(callback, Math.ceil(ms));
    return () => clearTimeout(timer);
  },
};

function requireFrame(condition: unknown, message: string): asserts condition {
  if (!condition) throw new CloneStreamError("protocol", message);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function terminal(frame: Record<string, unknown>, samples: number): CloneEnd {
  const { status, total_samples, duration_ms, reason, cut_at_sample, stages } = frame;
  requireFrame(total_samples === samples && typeof duration_ms === "number" && Number.isFinite(duration_ms)
    && Math.abs(duration_ms - samples / 24) <= 1, "Invalid end totals");
  requireFrame(status === "ok" || status === "runaway_cut" || status === "cancelled" || status === "error", "Invalid end status");
  if (status === "runaway_cut") {
    requireFrame(cut_at_sample === samples && ["token_cap", "duration_cap", "deadline", "repetition"].some(r => r === reason),
      "Invalid runaway cut");
  } else {
    requireFrame(cut_at_sample === undefined, "Unexpected cut_at_sample");
    if (status === "ok") requireFrame(reason === undefined, "Unexpected ok reason");
    if (status === "cancelled") requireFrame(["client", "preempted", "superseded", "engine_stopped"].some(r => r === reason),
      "Invalid cancellation reason");
    if (status === "error") requireFrame(typeof reason === "string" && reason.trim(), "Missing error reason");
  }
  requireFrame(stages === undefined || (object(stages) && Object.values(stages).every(Number.isFinite)), "Invalid end stages");
  return { status, total_samples, duration_ms, reason: reason as string | undefined,
    cut_at_sample: cut_at_sample as number | undefined, stages: stages as CloneEnd["stages"] };
}

interface StreamOptions {
  daemonUrl: string;
  authToken: string;
  body: object;
  priority?: ClonePriority;
  onStart?: () => void;
  onAudio: (frame: CloneAudio) => void | Promise<void>;
  signal?: AbortSignal;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  clock?: Clock;
}

/** Starts one attempt immediately. A consumer may pause reads until it has space for more PCM. */
export function startCloneStream(options: StreamOptions) {
  const requestId = crypto.randomUUID();
  const url = options.daemonUrl.replace(/\/+$/, "") + "/synthesize";
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${options.authToken}` };
  const send = options.fetchImpl ?? fetch;
  const clock = options.clock ?? systemClock;
  const controller = new AbortController();
  let muted = false;
  let resumeDrain: (() => void) | undefined;
  let deleteReply: Promise<void> | undefined;
  async function control(method: "DELETE" | "PATCH") {
    const response = await send(url + "/" + requestId, {
      method, headers, signal: AbortSignal.timeout(2000),
      body: method === "PATCH" ? JSON.stringify({ priority: "interactive" }) : undefined,
    });
    await response.arrayBuffer();
    if (!response.ok) throw new CloneStreamError("http", `${method} failed (${response.status})`, response.status);
  }
  function cancel() {
    muted = true;
    resumeDrain?.();
    return deleteReply ??= control("DELETE").catch(error => {
      deleteReply = undefined;
      disconnect();
      throw error;
    });
  }
  function disconnect() {
    controller.abort(new CloneStreamError("disconnect", "Stream disconnected by caller"));
  }

  let state: State | undefined;
  let nextSeq = 0;
  let nextOffset = 0;
  let end: CloneEnd | undefined;
  let frameDeadline = clock.now() + 2000;
  let audioDeadline = Infinity;
  let disarm: (() => void) | undefined;
  function timeout() {
    const message = !state ? "Timed out waiting for start" :
      audioDeadline <= frameDeadline ? "Timed out waiting for first audio" : "Timed out waiting for a frame";
    return new CloneStreamError("timeout", message);
  }
  function arm() {
    disarm?.();
    disarm = clock.schedule(() => controller.abort(timeout()), Math.min(frameDeadline, audioDeadline) - clock.now());
  }
  function setState(value: unknown, now: number) {
    requireFrame(value === "queued" || value === "loading" || value === "generating", "Invalid stream state");
    const rank = { queued: 0, loading: 1, generating: 2 };
    requireFrame(!state || rank[value] >= rank[state], "Stream state moved backwards");
    if (value === state) return;
    state = value;
    if (value === "loading") audioDeadline = now + 10_000;
    if (value === "generating") audioDeadline = Math.min(audioDeadline, now + 3000);
  }
  async function accept(line: string) {
    controller.signal.throwIfAborted();
    const now = clock.now();
    if (now > Math.min(frameDeadline, audioDeadline)) throw timeout();
    requireFrame(line.length <= 128 * 1024, "Oversized NDJSON frame");
    let frame: unknown;
    try { frame = JSON.parse(line); }
    catch { throw new CloneStreamError("protocol", "Invalid NDJSON"); }
    requireFrame(object(frame) && !end, "Invalid frame or frame after end");
    if (frame.type === "start" || frame.type === "state" || frame.request_id !== undefined) {
      requireFrame(typeof frame.request_id === "string" && frame.request_id.toLowerCase() === requestId, "Wrong request_id");
    }
    if (!state) {
      requireFrame(frame.type === "start", "Expected start first");
      requireFrame(frame.sample_rate === 24_000 && frame.channels === 1 && frame.format === "s16le"
        && integer(frame.queue_position), "Invalid start frame");
      // The original v1 stub only signals its initial state via queue_position.
      setState(frame.state === undefined ? (frame.queue_position ? "queued" : "generating") : frame.state, now);
      options.onStart?.();
    } else if (frame.type === "state") {
      requireFrame(nextSeq === 0 && (frame.queue_position === undefined || integer(frame.queue_position)), "Invalid state frame");
      setState(frame.state, now);
    } else if (frame.type === "audio") {
      requireFrame(frame.seq === nextSeq && frame.sample_offset === nextOffset, "Unexpected seq or sample_offset");
      requireFrame(integer(frame.samples) && frame.samples > 0 && typeof frame.pcm === "string", "Invalid PCM frame");
      const bytes = Buffer.from(frame.pcm, "base64");
      requireFrame(bytes.length === frame.samples * 2 && bytes.toString("base64") === frame.pcm, "Invalid PCM data");
      const sampleOffset = nextOffset;
      nextOffset += frame.samples;
      nextSeq++;
      audioDeadline = Infinity;
      if (!muted) {
        const pcm = new Int16Array(frame.samples);
        for (let i = 0; i < pcm.length; i++) pcm[i] = bytes.readInt16LE(i * 2);
        const drain = options.onAudio({ seq: frame.seq, sampleOffset, pcm });
        if (drain) {
          // The frame clock measures upstream silence only while we are pulling.
          disarm?.();
          const wake = Promise.withResolvers<void>();
          resumeDrain = () => wake.resolve();
          controller.signal.addEventListener("abort", resumeDrain, { once: true });
          try {
            if (!muted && !controller.signal.aborted) await Promise.race([drain, wake.promise]);
          } finally {
            controller.signal.removeEventListener("abort", resumeDrain);
            resumeDrain = undefined;
          }
          controller.signal.throwIfAborted();
          frameDeadline = clock.now() + 5000;
          arm();
          return;
        }
      }
    } else if (frame.type === "end") {
      end = terminal(frame, nextOffset);
      disarm?.();
      return;
    } else {
      throw new CloneStreamError("protocol", "Unexpected frame type");
    }
    frameDeadline = now + 5000;
    arm();
  }

  async function read(): Promise<CloneEnd> {
    arm();
    options.signal?.addEventListener("abort", disconnect, { once: true });
    try {
      if (options.signal?.aborted) disconnect();
      controller.signal.throwIfAborted();
      const response = await send(url, {
        method: "POST", headers, signal: controller.signal,
        body: JSON.stringify({ ...options.body, stream: true, request_id: requestId, priority: options.priority ?? "interactive" }),
      });
      if (!response.ok) throw new CloneStreamError("http", `POST failed (${response.status})`, response.status);
      requireFrame(response.body && response.headers.get("content-type")?.split(";")[0].trim() === "application/x-ndjson",
        "Expected an NDJSON response");
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let pending = "";
      const reader = response.body.getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          const lines = (pending + decoder.decode(chunk.value, { stream: true })).split("\n");
          pending = lines.pop()!;
          requireFrame(pending.length <= 128 * 1024, "Oversized NDJSON frame");
          for (const line of lines) await accept(line);
          // The daemon may hold the connection open after `end`; the request is complete.
          if (end) {
            await reader.cancel().catch(() => {});
            return end;
          }
        }
      } finally {
        // A malformed frame still needs a DELETE before the POST is disconnected.
        reader.releaseLock();
      }
      pending += decoder.decode();
      if (pending) await accept(pending);
      controller.signal.throwIfAborted();
      requireFrame(end, "Stream closed without end");
      return end;
    } catch (cause) {
      const failure = controller.signal.aborted ? controller.signal.reason : cause;
      disarm?.();
      try {
        // An explicit cancel already attempted DELETE. Its caller owns any retry.
        if (muted) await deleteReply;
        else if (!(failure instanceof CloneStreamError && failure.kind === "http")) await cancel();
      } catch (deleteError) {
        throw new CloneStreamError(failure instanceof CloneStreamError ? failure.kind : "network",
          "Stream failed and DELETE was unsuccessful", undefined, { cause: new AggregateError([failure, deleteError]) });
      } finally {
        controller.abort();
      }
      throw failure instanceof CloneStreamError ? failure : new CloneStreamError("network", "Clone stream failed", undefined, { cause: failure });
    } finally {
      disarm?.();
      options.signal?.removeEventListener("abort", disconnect);
    }
  }
  return { requestId, done: read(), cancel, promote: () => control("PATCH") };
}
