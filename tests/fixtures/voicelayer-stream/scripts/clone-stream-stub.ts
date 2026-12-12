#!/usr/bin/env bun
/**
 * Clone synthesis streaming stub (contract v1, docs/streaming-contract.md).
 *
 * A local HTTP server that speaks the streaming grammar the clone daemon will
 * serve, so a client can be built and tested before the daemon streams. It is
 * stream-only: a POST without `stream: true` gets 501. The audio is a
 * generated low sine with silence gaps — no voice, nothing recorded, nothing
 * read from disk — paced in real time (or faster with --pace).
 *
 *   bun scripts/clone-stream-stub.ts --port 18880 [--token-file PATH | --token VALUE] [--pace 1]
 *
 * Binds 127.0.0.1 only. The token is never printed.
 * Scenarios are chosen per request with the X-Stub-Scenario header; see
 * STUB_SCENARIOS below and the --help text.
 */

import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  STREAM_CHANNELS,
  STREAM_CONTENT_TYPE,
  STREAM_FORMAT,
  STREAM_FRAME_SAMPLES,
  STREAM_PRIORITIES,
  STREAM_SAMPLE_RATE,
  isUuidV4,
  samplesToMs,
  type CancelAckState,
  type CancelReason,
  type EndFrame,
  type StreamPriority,
} from "../src/streaming/contract";

export const STUB_DEFAULT_PORT = 18880;
export const STUB_HOSTNAME = "127.0.0.1";
/** Generated speech rate: samples are proportional to words at this rate. */
export const STUB_WORDS_PER_SECOND = 2.5;
export const STUB_TOMBSTONE_MS = 30_000;
/** Bound on the DELETE reply; past it the reply is {"state":"stopping"}. */
export const STUB_CANCEL_ACK_BOUND_MS = 1_000;
/** Runaway cut: expected length plus this much audio. */
export const STUB_RUNAWAY_EXCESS_SAMPLES = 2 * STREAM_SAMPLE_RATE;
/** After this many consecutive interactive picks while a batch waits, the batch runs. */
export const STUB_BATCH_STARVATION_LIMIT = 3;

export const STUB_SCENARIOS = {
  ok: "normal stream, end ok",
  "runaway": "audio runs past expected length + 2 s; the crossing frame is not sent; end runaway_cut/duration_cap",
  error: "two frames, then end error",
  "slow-first-frame": "first audio frame arrives after 4 s (past the 3 s client budget)",
  "engine-stopped": "two frames, then end cancelled/engine_stopped",
  "engine-gone": "two frames, then the connection closes with no end frame (invalid by design: client error path)",
  unavailable: "503 {\"reason\":\"engine_unavailable\"}",
  "slow-cancel": "a DELETE while running takes 1.5 s to stop generating, so the reply is {\"state\":\"stopping\"} at 1 s; no frame follows it",
} as const;
export type StubScenario = keyof typeof STUB_SCENARIOS;

const FIRST_FRAME_MS = 150;
const SLOW_FIRST_FRAME_MS = 4_000;
const SLOW_CANCEL_STOP_MS = 1_500;
const FAILING_SCENARIO_FRAMES = 2;
/** Undelivered audio frames held per request before generation waits for the reader. */
const DEFAULT_OUTBOUND_FRAMES = 4;

export interface StubOptions {
  /** 0 picks a free port. Default 18880. */
  port?: number;
  /** Bearer token; null or undefined means no auth. */
  token?: string | null;
  /** Multiplier on every pacing delay; 1 is real time, 0.02 is 50× faster. */
  pace?: number;
  /** Set false to reproduce the original silent queue. */
  queueHeartbeats?: boolean;
  /** Max undelivered audio frames queued per request (bounded queue). */
  outboundFrames?: number;
  tombstoneMs?: number;
}

/** Server-side record of what each stream wrote and when cancels were acked (tests). */
export type StubEvent =
  | { kind: "write"; requestId: string; index: number; type: string }
  | { kind: "ack"; requestId: string; state: CancelAckState; linesWritten: number; discarded: number };

export interface StubHandle {
  url: string;
  port: number;
  events: StubEvent[];
  /** Ends live streams with cancelled/engine_stopped, then closes the server. */
  stop(): Promise<void>;
}

type JobState = "queued" | "running" | "done";

interface StopRequest {
  reason: CancelReason;
}

class Outbound {
  private queue: { line: string; samples: number }[] = [];
  private wake: (() => void) | null = null;
  private spaceWaiters: (() => void)[] = [];
  private closed = false;
  fenced = false;
  written = 0;

  readonly stream: ReadableStream<Uint8Array>;

  constructor(
    private readonly capacity: number,
    private readonly onWrite: (index: number, line: string) => void,
    onDisconnect: () => void,
  ) {
    const encoder = new TextEncoder();
    this.stream = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          while (this.queue.length === 0 && !this.closed) {
            await new Promise<void>((resolve) => { this.wake = resolve; });
          }
          const next = this.queue.shift();
          if (next) {
            // The moment a line is handed to the server is its write point.
            controller.enqueue(encoder.encode(`${next.line}\n`));
            this.onWrite(this.written, next.line);
            this.written += 1;
            this.releaseSpace();
          } else {
            controller.close();
          }
        },
        cancel: () => {
          this.closed = true;
          this.fenced = true;
          this.queue = [];
          this.notify();
          this.releaseSpace();
          onDisconnect();
        },
      },
      { highWaterMark: 0 },
    );
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  private releaseSpace(): void {
    const waiters = this.spaceWaiters;
    this.spaceWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private audioQueued(): number {
    return this.queue.filter((entry) => entry.samples > 0).length;
  }

  /** Start/end lines bypass the bound. */
  pushControl(line: string): void {
    if (this.closed) return;
    this.queue.push({ line, samples: 0 });
    this.notify();
  }

  /** Waits while the bounded queue is full. False once fenced or closed: the frame is dropped. */
  async pushAudio(line: string, samples: number): Promise<boolean> {
    while (!this.fenced && !this.closed && this.audioQueued() >= this.capacity) {
      await new Promise<void>((resolve) => this.spaceWaiters.push(resolve));
    }
    if (this.fenced || this.closed) return false;
    this.queue.push({ line, samples });
    this.notify();
    return true;
  }

  /** Cancel fence: no audio is accepted after this, and undelivered audio is dropped. */
  fence(): { frames: number; samples: number } {
    this.fenced = true;
    const dropped = this.queue.filter((entry) => entry.samples > 0);
    this.queue = this.queue.filter((entry) => entry.samples === 0);
    this.releaseSpace();
    return { frames: dropped.length, samples: dropped.reduce((sum, entry) => sum + entry.samples, 0) };
  }

  close(): void {
    this.closed = true;
    this.notify();
    this.releaseSpace();
  }
}

interface Job {
  id: string;
  priority: StreamPriority;
  scenario: StubScenario;
  expectedSamples: number;
  state: JobState;
  arrival: number;
  admittedAt: number;
  /** A batch request running on its anti-starvation turn is not preempted. */
  protected: boolean;
  out: Outbound;
  stop: StopRequest | null;
  /** Samples queued or delivered so far; a cancel fence subtracts what it dropped. */
  offset: number;
  stopSignal: Promise<void>;
  signalStop: () => void;
  generationStopped: Promise<void>;
  markStopped: () => void;
  ended: boolean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Expected samples for `words` at the stub's speaking rate (at least one frame's worth of audio). */
export function expectedSamplesForWords(words: number): number {
  return Math.max(1, Math.ceil((words / STUB_WORDS_PER_SECOND) * STREAM_SAMPLE_RATE));
}

/** A low 110 Hz tone gated into 400 ms bursts with 160 ms gaps; 10 ms ramps avoid clicks. */
export function stubSignal(offset: number, samples: number): Int16Array {
  const out = new Int16Array(samples);
  const burst = 0.4;
  const period = 0.56;
  const ramp = 0.01;
  for (let i = 0; i < samples; i += 1) {
    const t = (offset + i) / STREAM_SAMPLE_RATE;
    const phase = t % period;
    if (phase >= burst) continue;
    const envelope = Math.min(1, phase / ramp, (burst - phase) / ramp);
    out[i] = Math.round(Math.sin(2 * Math.PI * 110 * t) * 0.15 * 32767 * envelope);
  }
  return out;
}

function pcmBase64(offset: number, samples: number): string {
  const pcm = stubSignal(offset, samples);
  // Int16Array is little-endian on every host Bun runs on (arm64, x86-64).
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64");
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}

function tokenMatches(header: string | null, token: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length).trim());
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

export function startCloneStreamStub(options: StubOptions = {}): StubHandle {
  const pace = options.pace ?? 1;
  if (!(pace > 0) || !Number.isFinite(pace)) throw new Error("pace must be a positive number");
  const capacity = options.outboundFrames ?? DEFAULT_OUTBOUND_FRAMES;
  const tombstoneMs = options.tombstoneMs ?? STUB_TOMBSTONE_MS;
  const token = options.token ?? null;
  const events: StubEvent[] = [];

  const queue: Job[] = [];
  const jobs = new Map<string, { job: Job | null; expiresAt: number | null }>();
  const tombstones = new Map<string, number>();
  let running: Job | null = null;
  let arrivals = 0;
  let interactiveStreak = 0;
  let stopping = false;

  const sleep = (ms: number, job?: Job) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms * pace);
    void job?.stopSignal.then(() => { clearTimeout(timer); resolve(); });
  });

  function pruneExpired(now: number): void {
    for (const [id, expiresAt] of tombstones) if (expiresAt <= now) tombstones.delete(id);
    for (const [id, entry] of jobs) if (entry.expiresAt !== null && entry.expiresAt <= now) jobs.delete(id);
  }

  function classRank(priority: StreamPriority): number {
    return STREAM_PRIORITIES.indexOf(priority);
  }

  function ordered(): Job[] {
    return [...queue].sort((a, b) => classRank(a.priority) - classRank(b.priority) || a.arrival - b.arrival);
  }

  function pickNext(): Job | null {
    if (queue.length === 0) return null;
    const batchWaiting = queue.filter((job) => job.priority === "batch").sort((a, b) => a.arrival - b.arrival);
    let next = ordered()[0];
    if (batchWaiting.length > 0 && interactiveStreak >= STUB_BATCH_STARVATION_LIMIT) {
      next = batchWaiting[0];
      next.protected = true;
    }
    if (next.priority === "interactive" && batchWaiting.length > 0) interactiveStreak += 1;
    else interactiveStreak = 0;
    queue.splice(queue.indexOf(next), 1);
    return next;
  }

  function schedule(): void {
    if (running || stopping) return;
    const next = pickNext();
    if (!next) return;
    running = next;
    void runJob(next).finally(() => {
      running = null;
      schedule();
    });
  }

  function finish(job: Job, end: Omit<EndFrame, "type"> | null): void {
    if (job.ended) return;
    job.ended = true;
    job.state = "done";
    if (end) job.out.pushControl(JSON.stringify({ type: "end", ...end }));
    job.out.close();
    job.markStopped();
    const entry = jobs.get(job.id);
    if (entry) entry.expiresAt = Date.now() + tombstoneMs;
  }

  function endFields(status: EndFrame["status"], total: number, extra: Partial<EndFrame> = {}): Omit<EndFrame, "type"> {
    return { status, total_samples: total, duration_ms: samplesToMs(total), ...extra };
  }

  function requestStop(job: Job, reason: CancelReason): void {
    if (job.stop || job.ended) return;
    job.stop = { reason };
    job.signalStop();
  }

  async function runJob(job: Job): Promise<void> {
    job.state = "running";
    const startedAt = performance.now();
    const queueMs = startedAt - job.admittedAt;
    let seq = 0;
    let firstFrameMs: number | undefined;
    const stages = () => ({ queue_ms: Math.round(queueMs), load_ms: 0, ...(firstFrameMs !== undefined ? { first_frame_ms: Math.round(firstFrameMs) } : {}) });

    const stopped = async (): Promise<boolean> => {
      if (!job.stop) return false;
      if (job.stop.reason === "client" && job.scenario === "slow-cancel") {
        await new Promise((resolve) => setTimeout(resolve, SLOW_CANCEL_STOP_MS));
      }
      finish(job, endFields("cancelled", job.offset, { reason: job.stop.reason, stages: stages() }));
      return true;
    };

    if (job.stop) { await stopped(); return; }
    await sleep(job.scenario === "slow-first-frame" ? SLOW_FIRST_FRAME_MS : FIRST_FRAME_MS, job);
    const runawayBound = job.expectedSamples + STUB_RUNAWAY_EXCESS_SAMPLES;

    for (;;) {
      if (await stopped()) return;
      if ((job.scenario === "error" || job.scenario === "engine-stopped" || job.scenario === "engine-gone")
          && seq === FAILING_SCENARIO_FRAMES) {
        if (job.scenario === "error") finish(job, endFields("error", job.offset, { reason: "stub synthesis error", stages: stages() }));
        else if (job.scenario === "engine-stopped") finish(job, endFields("cancelled", job.offset, { reason: "engine_stopped", stages: stages() }));
        else finish(job, null);
        return;
      }
      let samples: number;
      if (job.scenario === "runaway") {
        samples = STREAM_FRAME_SAMPLES;
        if (job.offset + samples > runawayBound) {
          // The frame that crossed the bound is never sent.
          finish(job, endFields("runaway_cut", job.offset, { reason: "duration_cap", cut_at_sample: job.offset, stages: stages() }));
          return;
        }
      } else {
        samples = Math.min(STREAM_FRAME_SAMPLES, job.expectedSamples - job.offset);
        if (samples <= 0) {
          finish(job, endFields("ok", job.offset, { stages: stages() }));
          return;
        }
      }
      const line = JSON.stringify({ type: "audio", seq, sample_offset: job.offset, samples, pcm: pcmBase64(job.offset, samples) });
      if (job.stop) continue;
      const accepted = await job.out.pushAudio(line, samples);
      if (!accepted) {
        // Fenced by a cancel or the reader went away; the loop ends the request.
        if (!job.stop) requestStop(job, "client");
        continue;
      }
      if (firstFrameMs === undefined) firstFrameMs = performance.now() - startedAt;
      job.offset += samples;
      seq += 1;
      // Pace: the next frame becomes due one frame of audio later.
      await sleep(samplesToMs(samples), job);
    }
  }

  function admit(id: string, priority: StreamPriority, scenario: StubScenario, words: number): Response {
    const job: Job = (() => {
      const stopSignal = deferred();
      const generation = deferred();
      const partial = {
        id, priority, scenario,
        expectedSamples: expectedSamplesForWords(words),
        state: "queued" as JobState,
        arrival: arrivals++,
        admittedAt: performance.now(),
        protected: false,
        stop: null,
        offset: 0,
        stopSignal: stopSignal.promise,
        signalStop: stopSignal.resolve,
        generationStopped: generation.promise,
        markStopped: generation.resolve,
        ended: false,
      };
      const out = new Outbound(
        capacity,
        (index, line) => events.push({ kind: "write", requestId: id, index, type: String((JSON.parse(line) as { type: unknown }).type) }),
        () => onDisconnect(id),
      );
      return { ...partial, out };
    })();
    jobs.set(id, { job, expiresAt: null });

    let ahead = 0;
    const preempts = running !== null && priority === "interactive" && running.priority !== "interactive" && !running.protected;
    if (running && !preempts) ahead += 1;
    queue.push(job);
    ahead += ordered().indexOf(job);
    job.out.pushControl(JSON.stringify({
      type: "start", request_id: id, sample_rate: STREAM_SAMPLE_RATE, channels: STREAM_CHANNELS,
      format: STREAM_FORMAT, queue_position: ahead,
    }));
    if (preempts && running) requestStop(running, "preempted");
    schedule();
    return new Response(job.out.stream, { status: 200, headers: { "content-type": STREAM_CONTENT_TYPE, "cache-control": "no-store" } });
  }

  function onDisconnect(id: string): void {
    const job = jobs.get(id)?.job;
    if (!job || job.ended) return;
    // Disconnect = cancel.
    const index = queue.indexOf(job);
    if (index !== -1) {
      queue.splice(index, 1);
      finish(job, null);
      return;
    }
    requestStop(job, "client");
  }

  function tombstoneStream(id: string): Response {
    const lines = [
      { type: "start", request_id: id, sample_rate: STREAM_SAMPLE_RATE, channels: STREAM_CHANNELS, format: STREAM_FORMAT, queue_position: 0 },
      { type: "end", status: "cancelled", total_samples: 0, duration_ms: 0, reason: "client" },
    ];
    const body = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
    return new Response(body, { status: 200, headers: { "content-type": STREAM_CONTENT_TYPE } });
  }

  async function handlePost(request: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { reason: "body is not JSON" });
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { reason: "body must be a JSON object" });
    const fields = body as Record<string, unknown>;
    if (fields.stream === undefined || fields.stream === false) {
      return json(501, { reason: "this stub is stream-only; send stream:true (non-stream synthesis is the real daemon's)" });
    }
    if (fields.stream !== true) return json(400, { reason: "stream must be a boolean" });
    if (typeof fields.text !== "string" || fields.text.trim() === "") return json(400, { reason: "text must be a non-empty string" });
    if (!isUuidV4(fields.request_id)) return json(400, { reason: "request_id must be a UUIDv4" });
    const priority = fields.priority ?? "interactive";
    if (!(STREAM_PRIORITIES as readonly unknown[]).includes(priority)) {
      return json(400, { reason: `priority must be one of ${STREAM_PRIORITIES.join("|")}` });
    }
    const scenarioHeader = request.headers.get("x-stub-scenario")?.trim() || "ok";
    if (!Object.hasOwn(STUB_SCENARIOS, scenarioHeader)) {
      return json(400, { reason: `unknown X-Stub-Scenario; one of ${Object.keys(STUB_SCENARIOS).join("|")}` });
    }
    const scenario = scenarioHeader as StubScenario;
    if (scenario === "unavailable" || stopping) return json(503, { reason: "engine_unavailable" });

    const id = fields.request_id.toLowerCase();
    pruneExpired(Date.now());
    if (jobs.has(id)) return json(409, { reason: "request_id is live or recently used; retry with a new id" });
    if (tombstones.has(id)) {
      tombstones.delete(id);
      // The id is spent: a further POST with it is a 409.
      jobs.set(id, { job: null, expiresAt: Date.now() + tombstoneMs });
      return tombstoneStream(id);
    }
    return admit(id, priority as StreamPriority, scenario, countWords(fields.text));
  }

  async function handleDelete(id: string): Promise<Response> {
    pruneExpired(Date.now());
    const entry = jobs.get(id);
    if (!entry) {
      tombstones.set(id, Date.now() + tombstoneMs);
      return json(200, { state: "unknown" });
    }
    const job = entry.job;
    if (!job || job.ended) return json(200, { state: "done" });

    const state: CancelAckState = job.state === "queued" ? "queued" : "running";
    const dropped = job.out.fence();
    job.offset -= dropped.samples;
    const discarded = dropped.frames;
    const index = queue.indexOf(job);
    if (index !== -1) {
      queue.splice(index, 1);
      finish(job, endFields("cancelled", 0, { reason: "client" }));
    } else {
      requestStop(job, "client");
    }
    const outcome = await Promise.race([
      job.generationStopped.then(() => state),
      new Promise<CancelAckState>((resolve) => setTimeout(() => resolve("stopping"), STUB_CANCEL_ACK_BOUND_MS)),
    ]);
    events.push({ kind: "ack", requestId: id, state: outcome, linesWritten: job.out.written, discarded });
    return json(200, { state: outcome });
  }

  async function handlePatch(request: Request, id: string): Promise<Response> {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { reason: "body is not JSON" });
    }
    if (typeof body !== "object" || body === null || (body as Record<string, unknown>).priority !== "interactive"
        || Object.keys(body).length !== 1) {
      return json(400, { reason: "only {\"priority\":\"interactive\"} is supported (no lowering)" });
    }
    pruneExpired(Date.now());
    const job = jobs.get(id)?.job;
    if (!job) return json(404, { state: "unknown" });
    if (job.ended) return json(409, { state: "done" });
    if (job.priority !== "interactive") {
      job.priority = "interactive";
      // Promoted requests join the interactive class at its tail: no jumping equals.
      if (job.state === "queued") job.arrival = arrivals++;
      if (job.state === "queued" && running && running.priority !== "interactive" && !running.protected) {
        // A promoted request counts as an interactive arrival.
        requestStop(running, "preempted");
      }
    }
    return json(200, { state: job.state, priority: "interactive" });
  }

  const server = Bun.serve({
    hostname: STUB_HOSTNAME,
    port: options.port ?? STUB_DEFAULT_PORT,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health" && request.method === "GET") return json(200, { ok: true, stub: true, stream_only: true });
      if (token !== null && !tokenMatches(request.headers.get("authorization"), token)) {
        return json(401, { reason: "Bearer token required." }, { "www-authenticate": "Bearer" });
      }
      if (url.pathname === "/synthesize") {
        if (request.method === "POST") return handlePost(request);
        return json(405, { reason: "POST only" });
      }
      const match = /^\/synthesize\/([^/]+)$/.exec(url.pathname);
      if (match) {
        const id = decodeURIComponent(match[1]).toLowerCase();
        if (request.method === "DELETE") return handleDelete(id);
        if (request.method === "PATCH") return handlePatch(request, id);
        return json(405, { reason: "DELETE or PATCH only" });
      }
      return json(404, { reason: "not found" });
    },
  });

  const port = server.port;
  if (port === undefined) throw new Error("stub server has no port");
  // A promotion can reorder the queue between beats. Only queued jobs receive state frames.
  const heartbeat = options.queueHeartbeats === false ? undefined : setInterval(() => {
    ordered().forEach((job, index) => job.out.pushControl(JSON.stringify({
      type: "state", request_id: job.id, state: "queued", queue_position: index + 1,
    })));
  }, Math.min(2000, 2000 * pace));
  return {
    url: `http://${STUB_HOSTNAME}:${port}`,
    port,
    events,
    async stop() {
      stopping = true;
      clearInterval(heartbeat);
      for (const job of [...queue]) finish(job, endFields("cancelled", 0, { reason: "engine_stopped" }));
      queue.length = 0;
      if (running) requestStop(running, "engine_stopped");
      await new Promise((resolve) => setTimeout(resolve, 20));
      server.stop(true);
    },
  };
}

const HELP = `clone-stream-stub: local stand-in for the clone daemon's streaming /synthesize (contract v1)

Usage: bun scripts/clone-stream-stub.ts [--port N] [--token-file PATH | --token VALUE] [--pace X]
  --port N          listen port on 127.0.0.1 (default ${STUB_DEFAULT_PORT}; 0 picks a free one)
  --token-file PATH require "Authorization: Bearer <contents of PATH>" (never printed)
  --token VALUE     same, from the flag (visible in the process list; prefer --token-file)
  --pace X          delay multiplier (1 = real time, default)
  --no-queue-heartbeats  reproduce the original silent queue

Stream-only: POST /synthesize needs stream:true (otherwise 501). Endpoints: POST /synthesize,
DELETE /synthesize/{request_id}, PATCH /synthesize/{request_id} {"priority":"interactive"}, GET /health.
Always on: DELETE fence and ack, pre-admission tombstones (30 s), 409 on a live or used id,
one simulated worker with interactive > prefetch > batch and preemption at the next frame.

X-Stub-Scenario header:
${Object.entries(STUB_SCENARIOS).map(([name, text]) => `  ${name.padEnd(17)} ${text}`).join("\n")}
`;

function parseArgs(argv: string[]): StubOptions & { help?: boolean } {
  const options: StubOptions & { help?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    switch (flag) {
      case "--help": case "-h": options.help = true; break;
      case "--port": {
        const port = Number(value());
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be 0-65535");
        options.port = port;
        break;
      }
      case "--token": options.token = value(); break;
      case "--token-file": {
        const token = readFileSync(value(), "utf8").trim();
        if (!token) throw new Error("--token-file is empty");
        options.token = token;
        break;
      }
      case "--pace": options.pace = Number(value()); break;
      case "--no-queue-heartbeats": options.queueHeartbeats = false; break;
      default: throw new Error(`unknown argument ${flag}`);
    }
  }
  return options;
}

if (import.meta.main) {
  let options: ReturnType<typeof parseArgs>;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`clone-stream-stub: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (options.help) {
    console.log(HELP);
    process.exit(0);
  }
  const stub = startCloneStreamStub(options);
  console.log(`clone-stream-stub listening on ${stub.url} (auth: ${options.token ? "bearer token required" : "none"}; pace ${options.pace ?? 1}; stream-only)`);
  const shutdown = () => { void stub.stop().then(() => process.exit(0)); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
