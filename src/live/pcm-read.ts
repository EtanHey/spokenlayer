import { CloneStreamError, startCloneStream, type CloneAudio, type CloneEnd, type ClonePriority } from "../backends/clone-stream-client.js";
import type { planLiveSpeech } from "../plan/live.js";

export const PCM_FORMAT = "pcm-ndjson-v1";
export const JOB_AUDIO_LIMIT = 32 * 1024 * 1024;
const MAX_RECORD_SAMPLES = 4800; // 200 ms at 24 kHz.
const FADE_SAMPLES = 720; // 30 ms at the negotiated 24 kHz.
type Piece = ReturnType<typeof planLiveSpeech>[number];
export interface PcmSource {
  start(text: string, priority: ClonePriority, onAudio: (audio: CloneAudio) => void | Promise<void>,
    onStart: () => void, signal: AbortSignal): ReturnType<typeof startCloneStream>;
  lookahead?: boolean;
  /** Release a blocked upstream attempt after this long without a pull. */
  pauseReleaseMs?: number;
}
export function clonePcmSource(config: { daemonUrl: string; authToken: string; referenceClip: string; referenceText: string; model?: string }): PcmSource {
  return { start: (text, priority, onAudio, onStart, signal) => startCloneStream({
    daemonUrl: config.daemonUrl, authToken: config.authToken, priority, onAudio, onStart, signal,
    body: { text, reference_wav: config.referenceClip, reference_text: config.referenceText, model: config.model },
  }) };
}

// A parked first piece may complete within this buffer. Longer pieces pause upstream reads.
function startPiece(source: PcmSource, text: string, priority: ClonePriority) {
  let output!: ReadableStreamDefaultController<Int16Array>;
  let space: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let released = false;
  let received = 0;
  let onRelease: (() => void) | undefined;
  const unblock = () => {
    clearTimeout(releaseTimer);
    space?.resolve();
    space = undefined;
  };
  const frames = new ReadableStream<Int16Array>({
    start(controller) { output = controller; },
    pull: unblock,
  }, { highWaterMark: 512 * 1024, size: frame => frame!.byteLength });
  const controller = new AbortController();
  let cancelling: Promise<void> | undefined;
  function stopUpstream() {
    return cancelling ??= handle.cancel().finally(() => controller.abort());
  }
  const admitted = Promise.withResolvers<void>();
  const started = performance.now();
  const handle = source.start(text, priority, ({ pcm }) => {
    received += pcm.length;
    output.enqueue(pcm);
    if ((output.desiredSize ?? 0) > 0) return;
    space = Promise.withResolvers<void>();
    releaseTimer = setTimeout(() => {
      // Keep the local queue intact. Stop owns this same DELETE until it settles.
      released = true;
      onRelease?.();
      void stopUpstream().catch(() => {});
      unblock();
    }, source.pauseReleaseMs ?? 60_000);
    return space.promise;
  }, admitted.resolve, controller.signal);
  let terminal: CloneEnd | undefined;
  let failed = false;
  const done = handle.done.catch(error => {
    // DELETE may end the POST with a cancelled frame or a disconnect.
    if (!released) throw error;
    return undefined;
  }).then(async end => {
    if (released) await cancelling?.catch(() => {});
    output.close();
    // A release can race the final `end`: a piece whose every sample is staged plays once.
    const complete = end?.status === "ok" && end.total_samples === received;
    if (!end || (released && !complete)) return { status: "pause_release" as const };
    terminal = end;
    return end;
  }, error => { failed = true; output.error(error); throw error; }).finally(unblock);
  // Both lookahead and a prefetch can finish before their consumer opens the stream.
  void done.catch(() => {});
  return { text, frames, done, started,
    unavailable: () => failed || (!!cancelling && !released) || terminal?.status === "cancelled" ||
      terminal?.status === "error" || (terminal?.status === "ok" && !terminal.total_samples),
    canKeep: () => terminal?.status === "ok" || released,
    released: () => released,
    onRelease(callback: () => void) { onRelease = callback; },
    cancel() {
      if (cancelling) return cancelling;
      output.error(new Error("PCM attempt cancelled"));
      unblock();
      return stopUpstream();
    },
    async promote() {
      await Promise.race([admitted.promise, done]);
      if (cancelling || failed) throw new Error("Unavailable PCM prefetch");
      if (!terminal) {
        try {
          await handle.promote();
          if (!terminal && !failed && !cancelling) return false;
        } catch (error) {
          // A full staging buffer cannot reach its end until consumed. A remote 409 alone cannot certify a hit.
          if (!(error instanceof CloneStreamError && error.status === 409 && terminal)) throw error;
        }
      }
      if (terminal?.status !== "ok" || !terminal.total_samples) throw new Error("Incomplete PCM prefetch");
      return true;
    },
  };
}

type Attempt = ReturnType<typeof startPiece>;
export function createPcmPrefetch() {
  let staged: { owner: string; attempt: Attempt; expiry: ReturnType<typeof setTimeout> } | undefined;
  const discards = new Set<Promise<void>>();
  function take(owner?: string, text?: string) {
    if (!staged) return;
    const entry = staged;
    staged = undefined;
    // A matching queued job inherits the original expiry until it owns playback.
    if (entry.owner === owner && entry.attempt.text === text) {
      const { attempt, expiry } = entry;
      return {
        ...attempt,
        promote() { clearTimeout(expiry); return attempt.promote(); },
        cancel() { clearTimeout(expiry); return attempt.cancel(); },
      };
    }
    clearTimeout(entry.expiry);
    const discard = entry.attempt.cancel().catch(() => {});
    discards.add(discard);
    void discard.finally(() => discards.delete(discard));
  }
  return { take, async stop() { take(); await Promise.all(discards); }, get pending() { return !!staged; },
    begin(source: PcmSource, owner: string, text: string) {
      if (staged?.owner === owner && staged.attempt.text === text) return;
      take();
      const attempt = startPiece(source, text, "prefetch");
      const discard = () => { if (staged?.attempt === attempt) take(); };
      staged = { owner, attempt, expiry: setTimeout(() => {
        if (staged?.attempt === attempt) take();
        else void attempt.cancel().catch(() => {});
      }, 30_000) };
      void attempt.done.then(end => { if (end.status !== "ok" || !end.total_samples) discard(); }, discard);
    },
  };
}

export type PcmPieceResult =
  | { kind: "streamed"; value: { durationSeconds: number; synthesisMs: number; cached: boolean } }
  | { kind: "skipped"; reason: "runaway_cut" | "pause_release"; attempts: number }
  | { kind: "failed"; reason: "synthesis" };

export function createPcmRead(source: PcmSource, pieces: Piece[], slot: Promise<boolean>,
  settle: (index: number, result: PcmPieceResult) => void, finished: () => void, prefetch?: Attempt) {
  const owned = new Set<Attempt>();
  let fenced = false;
  let claimed = false;
  let cursor = 0;
  let cached = false;
  if (prefetch) owned.add(prefetch);
  const opening = slot.then(async granted => {
    if (!prefetch || !granted || fenced) return;
    try {
      cached = await prefetch.promote();
      return prefetch;
    } catch {
      await prefetch.cancel().catch(() => {});
      owned.delete(prefetch);
    }
  });
  let stopResponse: (() => void) | undefined;
  let deletion: Promise<void> | undefined;
  function fence() {
    if (deletion) return deletion;
    fenced = true;
    stopResponse?.();
    const deletes = [...owned].map(attempt => attempt.cancel());
    owned.clear();
    deletion = Promise.allSettled(deletes).then(results => {
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    });
    void deletion.catch(() => {});
    return deletion;
  }
  function start(index: number) {
    if (fenced) throw new Error("Read cancelled");
    const attempt = startPiece(source, pieces[index].text, "interactive");
    owned.add(attempt);
    return attempt;
  }
  async function* records() {
    function* audio(index: number, bytes: Buffer) {
      const samples = bytes.length / 2;
      if ((cursor + samples) * 2 > JOB_AUDIO_LIMIT) throw new Error("Speech audio limit");
      for (let offset = 0; offset < bytes.length; offset += MAX_RECORD_SAMPLES * 2) {
        const chunk = bytes.subarray(offset, offset + MAX_RECORD_SAMPLES * 2);
        yield { type: "audio", index, samples: chunk.length / 2, pcm: chunk.toString("base64") };
      }
    }
    if (!await slot || fenced) return;
    try {
      let next = await opening;
      // A queued lookahead would run before the replacement and could block it
      // with a full buffer. Keep only work that no longer needs the worker.
      async function discardPendingLookahead() {
        if (!next || next.canKeep()) return;
        const stale = next;
        next = undefined;
        await stale.cancel().catch(() => {});
        owned.delete(stale);
      }
      for (const piece of pieces) {
        if (fenced) return;
        const index = piece.index;
        const speculative = !!next;
        let attempt: Attempt = next ?? start(index);
        next = undefined;
        const begin = cursor;
        yield { type: "piece-start", index };
        const started = attempt.started;
        let skipped = false;
        for (let pass = 0; pass < 2; pass++) {
          attempt.onRelease(() => {
            // Don't hand the freed worker straight to this paused read's queued lookahead.
            if (next && !next.canKeep()) void next.cancel().catch(() => {});
          });
          let tail: Buffer = Buffer.alloc(0);
          let end: Awaited<Attempt["done"]>;
          try {
            if (attempt.unavailable()) throw new Error("Unavailable PCM attempt");
            for await (const pcm of attempt.frames) {
              if (fenced) return;
              if (!next && !attempt.released() && source.lookahead !== false && index + 1 < pieces.length) next = start(index + 1);
              const current = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
              const buffered = tail.length ? Buffer.concat([tail, current]) : current;
              const split = Math.max(0, buffered.length - FADE_SAMPLES * 2);
              tail = buffered.subarray(split);
              if (split) yield* audio(index, buffered.subarray(0, split));
            }
            end = await attempt.done;
            if (fenced) return;
            if (end.status !== "pause_release" && end.status !== "runaway_cut" && !(end.status === "ok" && end.total_samples)) {
              throw new Error("Incomplete PCM piece");
            }
          } catch (error) {
            // An unexposed speculative failure spends the same restart as a cut, but
            // there is nothing to repeat. Keep the single piece-start already sent.
            if (fenced) return;
            if (!speculative || pass !== 0 || cursor !== begin || !attempt.unavailable()) throw error;
            await attempt.cancel().catch(() => {});
            owned.delete(attempt);
            await discardPendingLookahead();
            attempt = start(index);
            continue;
          }
          owned.delete(attempt);
          if (end.status === "runaway_cut" || end.status === "pause_release") {
            const samples = tail.length / 2;
            for (let i = 0; i < samples; i++) {
              tail.writeInt16LE(Math.round(tail.readInt16LE(i * 2) * (samples - 1 - i) / Math.max(1, samples - 1)), i * 2);
            }
          }
          if (tail.length) yield* audio(index, tail);
          if (end.status === "ok") {
            // A release that raced a complete piece still cancelled its lookahead.
            if (attempt.released()) await discardPendingLookahead();
            break;
          }
          const reason = end.status === "pause_release" ? "pause_release" : "runaway_cut";
          const detail = { index, reason, cause: end.status === "runaway_cut" ? end.reason : undefined, cut_at_sample: cursor,
            excerpt: piece.text.replace(/\s+/g, " ").slice(0, 120) };
          if (pass === 0) {
            // The v1 daemon supplies no aligned words. Disclose the repeated fragment before replay.
            yield { type: "retry", ...detail, restart_utf16: 0, repeated_from_piece_start: true };
            await discardPendingLookahead();
            attempt = start(index);
          } else {
            // A release also cancelled the pending lookahead. Discard it here so
            // that intentional cancellation doesn't spend the next piece's restart.
            if (end.status === "pause_release") await discardPendingLookahead();
            skipped = true;
            settle(index, { kind: "skipped", reason, attempts: 2 });
            yield { type: "skip", ...detail };
          }
        }
        if (!skipped) {
          const hit = cached && index === 0;
          settle(index, { kind: "streamed", value: { durationSeconds: (cursor - begin) / 24_000,
            synthesisMs: hit ? 0 : performance.now() - started, cached: hit } });
        }
        yield { type: "piece-end", index, status: skipped ? "skipped" : "ok" };
        if (!skipped && piece.padAfterSeconds) yield { type: "pad", index, seconds: piece.padAfterSeconds };
      }
      yield { type: "read-end", status: "ok" };
      finished();
    } catch {
      if (fenced) return;
      for (const piece of pieces) settle(piece.index, { kind: "failed", reason: "synthesis" });
      await Promise.allSettled([...owned].map(attempt => attempt.cancel()));
      owned.clear();
      if (fenced) return;
      yield { type: "read-end", status: "error", reason: "synthesis" };
      finished();
    }
  }
  return { fence,
    open(release: () => void, abandoned: () => void) {
      if (claimed || fenced) return;
      claimed = true;
      const iterator = records();
      const encoder = new TextEncoder();
      let seq = 0, ended = false;
      const send = (controller: ReadableStreamDefaultController<Uint8Array>, line: { type: string; samples?: number }) => {
        controller.enqueue(encoder.encode(JSON.stringify({ ...line, seq: seq++, sample_offset: cursor }) + "\n"));
        cursor += line.samples ?? 0;
        ended = line.type === "read-end";
      };
      return new ReadableStream<Uint8Array>({
        start(controller) {
          const header = { type: "read-start", version: 1, sample_rate: 24_000, channels: 1, format: "s16le", processing: "daemon-pcm" };
          send(controller, header);
          stopResponse = () => {
            stopResponse = undefined;
            if (!ended) {
              const terminal = { type: "read-end", status: "cancelled" };
              send(controller, terminal);
            }
            controller.close();
            void iterator.return(undefined);
            release();
          };
        },
        async pull(controller) {
          const item = await iterator.next();
          if (fenced) return;
          if (item.done) { stopResponse?.(); return; }
          send(controller, item.value);
        },
        cancel() { stopResponse = undefined; release(); abandoned(); void iterator.return(undefined); },
      }, { highWaterMark: 0 });
    },
  };
}
