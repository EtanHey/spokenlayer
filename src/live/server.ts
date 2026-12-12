import { planLiveSpeech, type LivePlanOptions } from "../plan/live.js";
import { LivePieceSkippedError, type createLiveSynthesizer } from "../pipelines/live-speech.js";
import { createPcmPrefetch, createPcmRead, JOB_AUDIO_LIMIT, PCM_FORMAT, type PcmPieceResult, type PcmSource } from "./pcm-read.js";
import { version } from "../../package.json";

type Audio = Awaited<ReturnType<ReturnType<typeof createLiveSynthesizer>>>;
type PieceResult = PcmPieceResult | { kind: "ready"; value: Audio } | { kind: "cancelled" } |
  { kind: "skipped"; reason: LivePieceSkippedError["reason"]; attempts: number } |
  { kind: "failed"; reason: "synthesis" };
type PlannedPiece = ReturnType<typeof planLiveSpeech>[number];

function pendingPiece(plan: PlannedPiece) {
  const result = Promise.withResolvers<PieceResult>();
  return { plan, result, settled: false, failure: false };
}

type Job = {
  pieces: ReturnType<typeof pendingPiece>[];
  controller: AbortController;
  client: string;
  name: string;
  slot: ReturnType<typeof Promise.withResolvers<boolean>>;
  phase: "queued" | "playing" | "ended";
  listeners: Set<() => void>;
  delivered: Map<number, { at: number; duration: number }>;
  synthesized: boolean;
  pcm?: ReturnType<typeof createPcmRead>;
  playbackLease: boolean;
  ceiling?: ReturnType<typeof setTimeout>;
  touched: number;
  bytes: number;
  clients: number;
  abandoned?: ReturnType<typeof setTimeout>;
};

export const DEFAULT_LIVE_ORIGINS = ["t3code://app", "t3code-dev://app"];
const JOB_TTL_MS = 10 * 60_000;
const PLAYBACK_CEILING_MS = 30 * 60_000;

export function createLiveServer(options: {
  port?: number;
  profile: string;
  origins?: readonly string[];
  plan?: LivePlanOptions;
  synthesize: (text: string, signal?: AbortSignal) => Promise<Audio>;
  pcm?: PcmSource;
  cached?: (text: string, signal?: AbortSignal) => Promise<Audio | undefined>;
  warmup?: (signal?: AbortSignal) => Promise<void>;
  abandonGraceMs?: number;
  playbackCeilingMs?: number;
  health: () => Promise<{ warm: boolean }>;
}) {
  const origins = new Set(options.origins ?? DEFAULT_LIVE_ORIGINS);
  for (const origin of origins) {
    const url = new URL(origin);
    if (origin !== `${url.protocol}//${url.host}` || !url.host || url.username || url.password || origin.includes("*")) {
      throw new Error("Live origins must be exact origins without paths, credentials or wildcards");
    }
  }
  const jobs = new Map<string, Job>();
  const waiting: Job[] = [];
  const tasks = new Set<Promise<void>>();
  const pcmPrefetch = createPcmPrefetch();
  const prefetches = new Map<string, AbortController>();
  const abortPrefetches = () => {
    for (const controller of prefetches.values()) controller.abort();
  };
  let playing: Job | undefined;
  let stopped = false;
  let warming: Promise<void> | undefined;
  let warmController: AbortController | undefined;
  let warmRetryAfter = 0;
  const changed = () => { for (const job of jobs.values()) for (const listener of job.listeners) listener(); };
  const advance = () => {
    if (!playing && !stopped) {
      playing = waiting.shift();
      if (playing) {
        abortPrefetches();
        const job = playing;
        job.phase = "playing";
        job.ceiling = setTimeout(() => cancel(job), options.playbackCeilingMs ?? PLAYBACK_CEILING_MS);
        job.ceiling.unref();
        job.slot.resolve(true);
      }
    }
    changed();
  };
  const finishPlayback = (job: Job) => {
    clearTimeout(job.ceiling);
    clearTimeout(job.abandoned);
    job.phase = "ended";
    const index = waiting.indexOf(job);
    if (index >= 0) waiting.splice(index, 1);
    job.slot.resolve(false);
    if (playing === job) playing = undefined;
    advance();
  };
  const deliveredEnd = (job: Job) => {
    let end = 0;
    for (const piece of job.pieces) {
      if (piece.failure) continue;
      const delivered = job.delivered.get(piece.plan.index);
      if (!delivered) break;
      end = Math.max(end, delivered.at) + (delivered.duration + piece.plan.padAfterSeconds) * 1000 + 500;
    }
    return end;
  };
  const settle = (piece: ReturnType<typeof pendingPiece>, result: PieceResult) => {
    if (!piece.settled) { piece.settled = true; piece.failure = result.kind !== "ready" && result.kind !== "streamed"; piece.result.resolve(result); }
  };
  const cancel = (job: Job) => {
    void job.pcm?.fence();
    job.controller.abort();
    clearTimeout(job.abandoned);
    job.bytes = 0;
    for (const piece of job.pieces) settle(piece, { kind: "cancelled" });
    finishPlayback(job);
  };
  const idle = (job: Job) => {
    clearTimeout(job.abandoned);
    if (job.controller.signal.aborted || job.clients > 0 || job.phase === "ended") return;

    const grace = options.abandonGraceMs ?? 30_000;
    const tail = job.playbackLease ? 0 : Math.max(0, deliveredEnd(job) - Date.now());
    const useDurationFallback = !job.playbackLease && job.synthesized &&
      job.pieces.every(piece => piece.failure || job.delivered.has(piece.plan.index));
    if (useDurationFallback) {
      job.abandoned = setTimeout(() => finishPlayback(job), tail);
    } else {
      job.abandoned = setTimeout(() => cancel(job), tail + grace);
    }
    job.abandoned.unref();
  };
  const subscribe = (job: Job, signal: AbortSignal) => {
    clearTimeout(job.abandoned);
    job.clients++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      signal.removeEventListener("abort", release);
      job.clients--;
      idle(job);
    };
    signal.addEventListener("abort", release, { once: true });
    if (signal.aborted) release();
    return release;
  };
  const prune = () => {
    for (const [id, job] of jobs) {
      if (job.phase !== "playing" && Date.now() - job.touched > JOB_TTL_MS) { cancel(job); jobs.delete(id); }
    }
  };
  const timer = setInterval(prune, 60_000);
  timer.unref();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 8890,
    maxRequestBodySize: 64 * 1024,
    idleTimeout: 255,
    async fetch(request) {
      const origin = request.headers.get("Origin");
      const host = request.headers.get("Host");
      const clientId = request.headers.get("X-SpokenLayer-Client") ?? "local";
      const clientName = request.headers.get("X-SpokenLayer-Client-Name") ?? origin ?? clientId;
      const client = origin === null ? `native:${clientId}` : `origin:${origin}`;
      if ((host !== `127.0.0.1:${server.port}` && host !== `localhost:${server.port}`) ||
          (origin !== null && !origins.has(origin))) {
        return Response.json({ error: "Forbidden" }, { status: 403 });
      }
      const respond = (body: ConstructorParameters<typeof Response>[0], status = 200,
        headers: Record<string, string> = {}) => {
        const outputHeaders = new Headers(headers);
        outputHeaders.set("Cache-Control", "no-store");
        outputHeaders.set("Vary", "Origin");
        outputHeaders.set("Access-Control-Allow-Origin", origin ?? "*");
        outputHeaders.set("Access-Control-Expose-Headers", "X-SpokenLayer-Synthesis-Ms, X-SpokenLayer-Duration-Seconds, X-SpokenLayer-Cache, X-SpokenLayer-Processing-Ms");
        return new Response(body, { status, headers: outputHeaders });
      };
      const json = (body: object, status = 200) => respond(JSON.stringify(body), status, { "Content-Type": "application/json" });
      if (!/^[a-zA-Z0-9_.:-]{1,80}$/.test(clientId) || clientName.length > 80 || /[\x00-\x1f\x7f]/.test(clientName)) {
        return json({ error: "Invalid client identity" }, 400);
      }
      if (request.method === "OPTIONS") {
        return respond(null, 204, { "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Last-Event-ID, X-SpokenLayer-Client, X-SpokenLayer-Client-Name", "Access-Control-Max-Age": "600" });
      }
      const { pathname, searchParams } = new URL(request.url);
      if (request.method === "GET" && pathname === "/v1/health") {
        try {
          const { warm } = await options.health();
          return json({ ok: true, warm, profile: options.profile, version });
        } catch { return json({ ok: false, warm: false, profile: options.profile, version }, 503); }
      }
      if (request.method === "POST" && pathname === "/v1/warmup") {
        if (!warming) {
          const controller = new AbortController();
          warmController = controller;
          warming = (async () => {
            if ((await options.health()).warm || controller.signal.aborted || Date.now() < warmRetryAfter || playing || prefetches.size || pcmPrefetch.pending) return;
            warmRetryAfter = Date.now() + 60_000;
            if (stopped || controller.signal.aborted) return;
            if (options.warmup) await options.warmup(controller.signal);
            else await options.synthesize("Ready.", controller.signal);
            if ((await options.health()).warm) warmRetryAfter = 0;
          })().catch(error => { if (!controller.signal.aborted) throw error; })
            .finally(() => { warming = undefined; warmController = undefined; });
        }
        try { await warming; return json({ ok: true, warm: (await options.health()).warm }); }
        catch { console.error("live-speech: warmup-failed"); return json({ error: "Warmup failed" }, 502); }
      }
      if (request.method === "POST" && (pathname === "/v1/speak" || pathname === "/v1/prefetch")) {
        if (request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
          return json({ error: "Expected application/json" }, 415);
        }
        let body: unknown;
        try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
        if (body === null || typeof body !== "object" || !("text" in body) || typeof body.text !== "string" ||
            !body.text.trim() || body.text.length > 12_000 || !("format" in body) ||
            (body.format !== "plain" && body.format !== "markdown")) {
          return json({ error: "Expected non-empty text (at most 12000 characters) and format plain or markdown" }, 400);
        }
        let plan: PlannedPiece[];
        try { plan = planLiveSpeech(body.text, body.format, options.plan); }
        catch { return json({ error: "Invalid speech text" }, 400); }
        if (!plan.length) return json({ error: "No speakable text" }, 400);
        const pcm = "playbackFormat" in body && body.playbackFormat === PCM_FORMAT ? options.pcm : undefined;
        if (pathname === "/v1/prefetch") {
          if (pcm) {
            if (stopped || (playing && !playing.synthesized)) return json({ status: "skipped" }, 202);
            warmController?.abort();
            abortPrefetches();
            pcmPrefetch.begin(pcm, client, plan[0].text);
            return json({ status: "prefetching", playbackFormat: PCM_FORMAT }, 202);
          }
          pcmPrefetch.take();
          const { cached } = options;
          if (!cached || stopped || (playing && !playing.synthesized)) {
            return json({ status: "skipped" }, 202);
          }
          prefetches.get(client)?.abort();
          warmController?.abort();
          const controller = new AbortController();
          const signal = AbortSignal.any([controller.signal, request.signal]);
          prefetches.set(client, controller);
          const work = (async () => {
            if (await cached(plan[0].text, signal)) return;
            signal.throwIfAborted();
            await options.synthesize(plan[0].text, signal);
          })();
          const tracked = work.catch(() => {});
          tasks.add(tracked);
          try {
            await work;
            return json({ status: signal.aborted ? "dropped" : "ready" }, 202);
          } catch {
            if (signal.aborted) return json({ status: "dropped" }, 202);
            console.error("live-speech: prefetch-failed");
            return json({ error: "Prefetch failed" }, 502);
          } finally {
            if (prefetches.get(client) === controller) prefetches.delete(client);
            tasks.delete(tracked);
          }
        }
        warmController?.abort();
        const opening = pcmPrefetch.take(client, pcm ? plan[0].text : undefined);
        for (const previous of jobs.values()) if (previous.client === client) cancel(previous);
        prune();
        if (jobs.size >= 8) {
          const oldest = [...jobs].find(([, job]) => job.phase === "ended");
          if (oldest) jobs.delete(oldest[0]);
          else { void opening?.cancel().catch(() => {}); return json({ error: "Speech queue is full" }, 429); }
        }
        const id = crypto.randomUUID();
        const job: Job = { pieces: plan.map(pendingPiece), controller: new AbortController(), client, name: clientName,
          slot: Promise.withResolvers<boolean>(), phase: "queued", listeners: new Set(), delivered: new Map(), synthesized: false,
          playbackLease: !!pcm, touched: Date.now(), bytes: 0, clients: 0 };
        const signal = job.controller.signal;
        if (pcm) {
          job.pcm = createPcmRead(pcm, plan, job.slot.promise, (index, result) => settle(job.pieces[index], result), () => {
            job.synthesized = true;
            idle(job);
          }, opening);
        }
        jobs.set(id, job);
        waiting.push(job);
        advance();
        idle(job);
        if (pcm) return json({ id, pieces: plan, playbackFormat: PCM_FORMAT }, 202);
        const work = (async () => {
          if (!await job.slot.promise || signal.aborted) return;
          const synthesisController = new AbortController();
          const abort = () => synthesisController.abort();
          signal.addEventListener("abort", abort, { once: true });
          const synthesisSignal = synthesisController.signal;
          const renders: Promise<PieceResult>[] = [];
          try {
            const hits = await Promise.all(job.pieces.map(piece => options.cached?.(piece.plan.text, synthesisSignal)));
            const renderPiece = async (index: number): Promise<PieceResult> => {
              const piece = job.pieces[index];
              try {
                const value = hits[index] ?? await options.synthesize(piece.plan.text, synthesisSignal);
                return { kind: "ready", value };
              } catch (error) {
                if (signal.aborted) return { kind: "cancelled" };
                if (error instanceof LivePieceSkippedError) {
                  return { kind: "skipped", reason: error.reason, attempts: error.attempts };
                }
                return { kind: "failed", reason: "synthesis" };
              }
            };
            renders.push(renderPiece(0));
            for (let index = 0; index < job.pieces.length; index++) {
              if (index + 1 < job.pieces.length) renders[index + 1] = renderPiece(index + 1);
              const result = await renders[index];
              if (signal.aborted || stopped) break;
              if (result.kind === "ready") {
                job.bytes += result.value.audio.length;
                if (job.bytes > JOB_AUDIO_LIMIT) { synthesisController.abort(); throw new Error("Speech audio limit"); }
              } else if (result.kind === "failed") {
                synthesisController.abort();
                console.error("live-speech: synthesis-failed");
                for (const pending of job.pieces.slice(index)) settle(pending, result);
                break;
              } else if (result.kind === "skipped") {
                console.log(`live-speech: piece-skipped ${JSON.stringify({
                  jobId: id, index, words: job.pieces[index].plan.text.trim().split(/\s+/).length,
                  reason: result.reason, attempts: result.attempts,
                })}`);
              }
              settle(job.pieces[index], result);
            }
            await Promise.all(renders);

          } catch {
            synthesisController.abort();
            if (!signal.aborted) {
              console.error("live-speech: synthesis-failed");
              for (const pending of job.pieces) settle(pending, { kind: "failed", reason: "synthesis" });
            }
          } finally {
            await Promise.all(renders);
            signal.removeEventListener("abort", abort);
            job.synthesized = true;
            if (job.pieces.every(piece => piece.failure)) finishPlayback(job);
            else idle(job);
          }
        })();
        tasks.add(work);
        void work.finally(() => tasks.delete(work));
        return json({ id, pieces: plan }, 202);
      }
      const match = /^\/v1\/speak\/([a-f0-9-]{36})(?:\/piece\/(0|[1-9]\d*)|\/(events|play-end|stream))?$/.exec(pathname);
      if (!match) return json({ error: "Not found" }, 404);
      const job = jobs.get(match[1]);
      if (!job) return json({ error: "Not found or expired" }, 404);
      if (job.client !== client) return json({ error: "Forbidden" }, 403);
      job.touched = Date.now();
      if (match[3] === "stream") {
        if (!job.pcm) return json({ error: "Not found" }, 404);
        if (request.method === "DELETE") {
          cancel(job);
          try { await job.pcm.fence(); return respond(null, 204); }
          catch { return json({ error: "Upstream cancellation failed" }, 502); }
        }
        if (request.method !== "GET") return json({ error: "Not found" }, 404);
        if (job.phase === "ended") return json({ error: "Playback ended" }, 410);
        const release = subscribe(job, request.signal);
        const abandon = () => {
          if (job.phase === "queued") { cancel(job); return; }
          // A lost socket fences synthesis. The renderer may still have buffered audio to drain.
          void job.pcm?.fence();
          for (const piece of job.pieces) settle(piece, { kind: "failed", reason: "synthesis" });
          job.synthesized = true;
          idle(job);
        };
        const stream = job.pcm.open(() => { request.signal.removeEventListener("abort", abandon); release(); }, abandon);
        if (!stream) { release(); return json({ error: "Stream already opened" }, 409); }
        request.signal.addEventListener("abort", abandon, { once: true });
        if (request.signal.aborted) abandon();
        server.timeout(request, 0);
        return respond(stream, 200, { "Content-Type": "application/x-ndjson", "X-Accel-Buffering": "no" });
      }
      if (request.method === "DELETE" && match[2] === undefined && match[3] === undefined) {
        if (job.pcm) cancel(job);
        else for (const own of jobs.values()) if (own.client === client && !own.pcm) cancel(own);
        return respond(null, 204);
      }
      if (request.method === "POST" && match[3] === "play-end") {
        if (job.phase === "queued") return json({ error: "Speech has not started" }, 409);
        cancel(job);
        return respond(null, 204);
      }
      if (request.method === "GET" && match[3] === "events") {
        const after = Number(request.headers.get("Last-Event-ID") ?? 0);
        const keepOpen = searchParams.get("playback") === "1" && job.phase !== "ended";
        if (!keepOpen && Number.isSafeInteger(after) && after >= job.pieces.length + 1) return respond(null, 204);
        if (job.controller.signal.aborted) return json({ error: "Cancelled" }, 410);
        if (keepOpen) job.playbackLease = true;
        const firstIndex = Number.isSafeInteger(after) && after >= 0 ? Math.min(after, job.pieces.length) : 0;
        server.timeout(request, 0);
        const release = job.pcm && !keepOpen ? () => {} : subscribe(job, request.signal);
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let queueListener: (() => void) | undefined;
        let onJobAbort: (() => void) | undefined;
        const disconnect = () => {
          if (closed) return;
          closed = true;
          if (queueListener) job.listeners.delete(queueListener);
          if (onJobAbort) job.controller.signal.removeEventListener("abort", onJobAbort);
          clearInterval(heartbeat);
          release();
        };
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(": connected\n\n"));
            const emit = (name: string, data: object, sequence: number) => {
              if (!closed) controller.enqueue(encoder.encode(`id: ${sequence}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`));
            };
            queueListener = () => {
              if (!closed && job.phase !== "ended") {
                const position = job === playing ? 0 : waiting.indexOf(job) + 1;
                controller.enqueue(encoder.encode(`event: queued\ndata: ${JSON.stringify({ position, speakingClient: playing?.name ?? null })}\n\n`));
              }
            };
            job.listeners.add(queueListener);
            queueListener();
            const finish = () => {
              if (closed) return;
              disconnect();
              controller.close();
            };
            const reportFailure = () => {
              emit("error", { id: match[1], message: "Synthesis failed" }, job.pieces.length + 1);
              // Buffered PCM can still be playing after synthesis or the audio socket fails.
              if (!job.pcm || !keepOpen || job.phase === "ended") finish();
            };
            onJobAbort = () => {
              emit("cancelled", { id: match[1] }, job.pieces.length + 1);
              finish();
            };
            job.controller.signal.addEventListener("abort", onJobAbort, { once: true });
            heartbeat = setInterval(() => {
              if (!closed) { job.touched = Date.now(); controller.enqueue(encoder.encode(": keepalive\n\n")); }
            }, 15_000);
            heartbeat.unref();
            void (async () => {
              for (const piece of job.pieces.slice(firstIndex)) {
                const result = await piece.result.promise;
                if (closed) return;
                if (job.controller.signal.aborted || result.kind === "cancelled") {
                  emit("cancelled", { id: match[1] }, job.pieces.length + 1); finish(); return;
                }
                if (result.kind === "skipped") {
                  const excerpt = piece.plan.text.replace(/\s+/g, " ").slice(0, 120);
                  emit("piece-failed", { id: match[1], ...piece.plan, reason: result.reason, excerpt }, piece.plan.index + 1);
                  continue;
                }
                if (result.kind === "failed") {
                  reportFailure(); return;
                }
                emit("piece-ready", { id: match[1], ...piece.plan, durationSeconds: result.value.durationSeconds,
                  synthesisMs: result.value.synthesisMs, cached: result.value.cached }, piece.plan.index + 1);
              }
              if (firstIndex === job.pieces.length) {
                const result = await job.pieces.at(-1)!.result.promise;
                if (closed) return;
                if (result.kind === "failed") {
                  reportFailure(); return;
                }
              }
              emit("done", { id: match[1], pieces: job.pieces.length }, job.pieces.length + 1);
              if (!keepOpen || job.phase === "ended") finish();
            })().catch(() => { emit("error", { id: match[1], message: "Speech stream failed" }, job.pieces.length + 1); finish(); });
          },
          cancel: disconnect,
        });
        return respond(stream, 200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
      }
      if (request.method !== "GET" || match[2] === undefined) return json({ error: "Not found" }, 404);
      if (job.controller.signal.aborted) return json({ error: "Cancelled" }, 410);
      if (job.pcm) return json({ error: "Use the negotiated stream" }, 404);
      const piece = job.pieces[Number(match[2])];
      if (!piece) return json({ error: "Piece not found" }, 404);
      server.timeout(request, 0);
      const release = subscribe(job, request.signal);
      const result = await piece.result.promise.finally(release);
      if (job.controller.signal.aborted || result.kind === "cancelled") return json({ error: "Cancelled" }, 410);
      if (result.kind === "failed" || result.kind === "skipped") return json({ error: "Synthesis failed", index: piece.plan.index,
        skip: result.kind === "skipped", reason: result.reason }, result.kind === "skipped" ? 422 : 502);
      if (result.kind === "streamed" || job.phase === "ended") return json({ error: "Playback ended" }, 410);
      if (!job.delivered.has(piece.plan.index)) {
        job.delivered.set(piece.plan.index, { at: Date.now(), duration: result.value.durationSeconds });
        idle(job);
      }
      return respond(result.value.audio, 200, {
        "Content-Type": result.value.contentType,
        "X-SpokenLayer-Duration-Seconds": String(result.value.durationSeconds),
        "X-SpokenLayer-Synthesis-Ms": String(result.value.synthesisMs),
        "X-SpokenLayer-Processing-Ms": String(result.value.processingMs),
        "X-SpokenLayer-Cache": result.value.cached ? "hit" : "miss",
      });
    },
    error() { console.error("live-speech: request-failed"); return Response.json({ error: "Live speech request failed" }, { status: 500 }); },
  });
  return {
    server,
    async stop() {
      stopped = true;
      const dropPrefetch = pcmPrefetch.stop();
      warmController?.abort();
      abortPrefetches();
      clearInterval(timer);
      for (const job of jobs.values()) cancel(job);
      await server.stop(true);
      await Promise.allSettled([...jobs.values()].map(job => job.pcm?.fence()));
      await dropPrefetch;
      await Promise.all(tasks);
      await warming;
    },
  };
}
