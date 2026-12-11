import { mkdir, readFile, writeFile, rename, mkdtemp, rm, readdir, stat, utimes } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { predictLiveSeconds } from "../plan/live.js";
import { RunnerSynthesisLimitError, synthesize } from "./local-tts/synthesis.js";
import { readQwen3Health } from "../backends/qwen3-daemon.js";
import { computeContentHashKey, type CacheKeyParams } from "./local-tts/take-cache.js";
import { ffmpegToMonoS16Wav, ffmpegAtempo, ffmpegLoudnessNormalize, measureMeanVolumeDb, ffmpegRun } from "../audio/ffmpeg-run.js";
import { probeAudioDurationSeconds } from "../audio.js";

export interface LiveSynthesisConfig {
  profile: string;
  profileVersion?: string;
  model?: string;
  daemonUrl: string;
  authToken: string;
  referenceClip: string;
  referenceText: string;
  referenceAudioSha256: string;
  timeoutMs: number;
  cacheDir: string;
  cacheMaxBytes?: number;
  params: CacheKeyParams;
}

const LIVE_SYNTHESIS_ATTEMPTS = 2;

export class LivePieceSkippedError extends Error {
  readonly attempts = LIVE_SYNTHESIS_ATTEMPTS;
  constructor(readonly reason: "duration" | "generation-limit") {
    super(`Live speech ${reason} failed twice`);
  }
}

export function isLiveDurationPlausible(text: string, durationSeconds: number) {
  const words = text.trim().split(/\s+/).length;
  const secondsPerWord = durationSeconds / words;
  return Number.isFinite(secondsPerWord) && secondsPerWord >= 0.12 && secondsPerWord <= 1.5;
}

export function mp3DurationSeconds(audio: Buffer): number | undefined {
  let offset = 0;
  if (audio.subarray(0, 3).toString("ascii") === "ID3") {
    if (audio.length < 10 || audio.subarray(6, 10).some(byte => byte > 127)) return;
    offset = 10 + audio[6] * 2 ** 21 + audio[7] * 2 ** 14 + audio[8] * 128 + audio[9];
  }
  let seconds = 0, frames = 0;
  while (offset + 4 <= audio.length) {
    if (offset + 128 === audio.length && audio.subarray(offset, offset + 3).toString("ascii") === "TAG") break;
    const header = audio.readUInt32BE(offset);
    const version = (header >>> 19) & 3, layer = (header >>> 17) & 3;
    const rateIndex = (header >>> 10) & 3, bitrateIndex = (header >>> 12) & 15;
    if ((header >>> 21) !== 0x7ff || version === 1 || layer !== 1 || rateIndex === 3 || bitrateIndex === 0 || bitrateIndex === 15) return;
    const bitrate = (version === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] :
      [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[bitrateIndex] * 1000;
    const rate = [44100, 48000, 32000][rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const length = Math.floor((version === 3 ? 144 : 72) * bitrate / rate) + ((header >>> 9) & 1);
    if (offset + length > audio.length) return;
    const mono = ((header >>> 6) & 3) === 3;
    const side = version === 3 ? mono ? 17 : 32 : mono ? 9 : 17;
    const tag = audio.subarray(offset + 4 + side, offset + 8 + side).toString("ascii");
    if (frames > 0 || (tag !== "Xing" && tag !== "Info")) seconds += (version === 3 ? 1152 : 576) / rate;
    frames++;
    offset += length;
  }
  if (frames >= 2 && (offset === audio.length || offset + 128 === audio.length)) return seconds;
}

class LiveAttemptLimitError extends Error {
  constructor(readonly elapsedMs: number, readonly queuedMs: number, readonly generationLimit: boolean) {
    super("Live synthesis attempt reached its limit");
  }
}

export function liveAttemptTimeoutMs(text: string, configuredMs: number, attempt = 0) {
  // The daemon exposes no start acknowledgement for work queued by direct clients.
  return attempt > 0 ? configuredMs : Math.min(configuredMs, 60_000 + Math.max(20_000, predictLiveSeconds(text) * 3000));
}

export function createLiveSynthesizer(config: LiveSynthesisConfig, cache = true, format: "wav" | "mp3" = "mp3") {
  const contentType = format === "mp3" ? "audio/mpeg" : "audio/wav";
  const cap = config.cacheMaxBytes ?? 64 * 1024 * 1024;
  if (!Number.isSafeInteger(cap) || cap < 0) throw new Error("Invalid live cache byte cap");
  let model = config.model;
  let healthRequest: ReturnType<typeof readQwen3Health> | undefined;
  const rememberModel = async (value: string | undefined) => {
    if (!value) return;
    model = config.model ?? value;
    if (cache) {
      await mkdir(config.cacheDir, { recursive: true });
      const temporary = path.join(config.cacheDir, `model.${crypto.randomUUID()}.tmp`);
      try { await writeFile(temporary, JSON.stringify({ model })); await rename(temporary, path.join(config.cacheDir, "model.json")); }
      finally { await rm(temporary, { force: true }); }
    }
  };
  const health = () => healthRequest ??= readQwen3Health(config).then(async value => {
    await rememberModel(value.model);
    return value;
  }).finally(() => { healthRequest = undefined; });
  let identity: Promise<void> | undefined;
  const resolveIdentity = () => identity ??= (async () => {
    if (model) return;
    if (cache) {
      try {
        const saved: unknown = JSON.parse(await readFile(path.join(config.cacheDir, "model.json"), "utf8"));
        if (saved && typeof saved === "object" && "model" in saved && typeof saved.model === "string" &&
            saved.model.length > 0 && saved.model.length <= 256 && !/[\/\\]/.test(saved.model)) model = saved.model;
      } catch { /* A first run has no saved identity. */ }
    }
    if (!model) await health();
    if (!model) throw new Error("Live cache requires daemon model identity");
  })().catch(error => { identity = undefined; throw error; });
  const filesFor = async (text: string) => {
    await resolveIdentity();
    const key = computeContentHashKey({ spokenText: /\n\s*\n/.test(text) ? `live-paragraph-v1\n${text}` : text, referenceAudioSha256: config.referenceAudioSha256,
      referenceText: config.referenceText, profileId: config.profile, profileVersion: config.profileVersion, model, params: config.params });
    const file = path.join(config.cacheDir, `${key}.${format}`);
    return { file, receipt: `${file}.json`, model };
  };
  let daemonQueue = Promise.resolve();
  const generate = (text: string, signal?: AbortSignal, identityWait?: Promise<unknown>, attempt = 0) => {
    const queuedAt = performance.now();
    const task = daemonQueue.then(async () => {
      await identityWait;
      signal?.throwIfAborted();
      const synthStarted = performance.now();
      const queuedMs = synthStarted - queuedAt;
      const timeoutMs = liveAttemptTimeoutMs(text, config.timeoutMs, attempt);
      const controller = new AbortController();
      const abort = () => controller.abort(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      let expired = false;
      const timer = setTimeout(() => { expired = true; controller.abort(); }, timeoutMs);
      try {
        const raw = await synthesize({ ...config, model, text, timeoutMs, signal: controller.signal });
        return { raw, elapsedMs: performance.now() - synthStarted, queuedMs };
      } catch (error) {
        if (!signal?.aborted && (expired || error instanceof RunnerSynthesisLimitError)) {
          throw new LiveAttemptLimitError(
            performance.now() - synthStarted, queuedMs, error instanceof RunnerSynthesisLimitError,
          );
        }
        throw error;
      } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); }
    });
    daemonQueue = task.then(() => {}, () => {});
    return task;
  };
  const cached = async (text: string, signal?: AbortSignal) => {
    if (!cache) return;
    signal?.throwIfAborted();
    const started = performance.now();
    await initializeCache();
    const { file, receipt } = await filesFor(text);
    try {
      const audio = await readFile(file);
      const metadata: unknown = JSON.parse(await readFile(receipt, "utf8"));
      if (audio.length > 44 && metadata !== null && typeof metadata === "object" && "durationSeconds" in metadata &&
          typeof metadata.durationSeconds === "number" && isLiveDurationPlausible(text, metadata.durationSeconds) &&
          "audioSha256" in metadata && metadata.audioSha256 === createHash("sha256").update(audio).digest("hex")) {
        signal?.throwIfAborted();
        const now = new Date();
        await utimes(file, now, now);
        return { audio, contentType, durationSeconds: metadata.durationSeconds, synthesisMs: 0, processingMs: performance.now() - started, cached: true };
      }
    } catch (error) { if (signal?.aborted) throw error; }
  };
  const evict = async () => {
    const entries = [];
    for (const name of await readdir(config.cacheDir)) {
      if (!/^[a-f0-9]{64}\.(mp3|wav)(\.json)?$/.test(name)) continue;
      const file = path.join(config.cacheDir, name);
      try { entries.push({ file, ...(await stat(file)) }); } catch { /* A concurrent cache reader may see an eviction. */ }
    }
    let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    const audio = entries.filter(entry => !entry.file.endsWith(".json")).sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of audio) {
      if (bytes <= cap) break;
      for (const file of [entry.file, `${entry.file}.json`]) {
        const existing = entries.find(item => item.file === file);
        if (existing) { await rm(file, { force: true }); bytes -= existing.size; }
      }
    }
    for (const entry of entries.filter(entry => entry.file.endsWith(".json"))) {
      if (!entries.some(item => item.file === entry.file.slice(0, -5))) await rm(entry.file, { force: true });
    }
  };
  let initialized: Promise<void> | undefined;
  const initializeCache = () => initialized ??= evict().catch(error => {
    initialized = undefined;
    if (error?.code !== "ENOENT") throw error;
  });
  const store = async (files: Awaited<ReturnType<typeof filesFor>>, audio: Buffer, durationSeconds: number, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    await mkdir(config.cacheDir, { recursive: true });
    const temporary = `${files.file}.${crypto.randomUUID()}.tmp`;
    const temporaryReceipt = `${files.receipt}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporary, audio);
      await writeFile(temporaryReceipt, JSON.stringify({ durationSeconds, model: files.model, audioSha256: createHash("sha256").update(audio).digest("hex") }));
      await rename(temporary, files.file);
      await rename(temporaryReceipt, files.receipt);
      await evict();
    } finally { await rm(temporary, { force: true }); await rm(temporaryReceipt, { force: true }); }
  };
  const renderSingle = async (text: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const started = performance.now();
    const filesPromise = cache ? filesFor(text) : Promise.resolve(undefined);
    const firstRaw = generate(text, signal, filesPromise);
    const files = await filesPromise;
    let synthesisMs = 0, queuedMs = 0;
    let hitGenerationLimit = false;
    for (let attempt = 0; attempt < LIVE_SYNTHESIS_ATTEMPTS; attempt++) {
      signal?.throwIfAborted();
      let raw: Buffer;
      try {
        const generated = await (attempt === 0 ? firstRaw : generate(text, signal, undefined, attempt));
        raw = generated.raw;
        synthesisMs += generated.elapsedMs;
        queuedMs += generated.queuedMs;
      }
      catch (error) {
        signal?.throwIfAborted();
        if (error instanceof LiveAttemptLimitError) {
          synthesisMs += error.elapsedMs;
          queuedMs += error.queuedMs;
          hitGenerationLimit ||= error.generationLimit;
          continue;
        }
        throw error;
      }
      signal?.throwIfAborted();
      const processing = config.params.eqHighshelfHz !== undefined || config.params.eqHighshelfGainDb !== undefined ||
        config.params.atempo !== undefined || config.params.loudnessTargetDb !== undefined;
      let audio = raw;
      let durationSeconds = format === "mp3" && !processing ? mp3DurationSeconds(raw) : undefined;
      let dir: string | undefined;
      try {
        if (durationSeconds === undefined) {
          dir = await mkdtemp(path.join(tmpdir(), "spokenlayer-live-"));
          const input = path.join(dir, "input.audio"), wav = path.join(dir, "piece.wav");
          await writeFile(input, raw);
          await ffmpegToMonoS16Wav(input, wav, 24000, config.params);
          let output = wav;
          if (config.params.atempo !== undefined) {
            output = path.join(dir, "tempo.wav");
            await ffmpegAtempo(wav, output, 24000, config.params.atempo);
          }
          if (config.params.loudnessTargetDb !== undefined) {
            const mean = await measureMeanVolumeDb(output);
            if (mean !== null) {
              const normalized = path.join(dir, "normalized.wav");
              await ffmpegLoudnessNormalize(output, normalized, 24000, config.params.loudnessTargetDb - mean);
              output = normalized;
            }
          }
          durationSeconds = await probeAudioDurationSeconds(output);
          if (format === "mp3") {
            const mp3 = path.join(dir, "piece.mp3");
            await ffmpegRun(["-hide_banner", "-loglevel", "error", "-y", "-i", output, "-codec:a", "libmp3lame", "-b:a", "128k", mp3]);
            output = mp3;
          }
          audio = await readFile(output);
        }
        if (durationSeconds === undefined || !isLiveDurationPlausible(text, durationSeconds)) continue;
        if (audio.length <= 44) throw new Error("Empty live speech audio");
        signal?.throwIfAborted();
        if (files) {
          await store(files, audio, durationSeconds, signal);
        }
        return { audio, contentType, durationSeconds, synthesisMs, processingMs: performance.now() - started - queuedMs, cached: false };
      } finally { if (dir) await rm(dir, { recursive: true, force: true }); }
    }
    throw new LivePieceSkippedError(hitGenerationLimit ? "generation-limit" : "duration");
  };
  const render = async (text: string, signal?: AbortSignal) => {
    const paragraphs = text.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
    if (paragraphs.length < 2) return renderSingle(text, signal);
    const started = performance.now();
    const files = cache ? await filesFor(text) : undefined;
    const parts = [];
    for (const paragraph of paragraphs) parts.push(await cached(paragraph, signal) ?? await renderSingle(paragraph, signal));
    signal?.throwIfAborted();
    const dir = await mkdtemp(path.join(tmpdir(), "spokenlayer-live-paragraph-"));
    try {
      const inputs = [];
      const filters = [], streams = [];
      for (const [index, part] of parts.entries()) {
        const input = path.join(dir, `part-${index}.audio`);
        await writeFile(input, part.audio);
        inputs.push("-i", input);
        filters.push(`[${index}:a]aformat=sample_fmts=s16:sample_rates=24000:channel_layouts=mono[a${index}]`);
        streams.push(`[a${index}]`);
        if (index < parts.length - 1) {
          filters.push(`anullsrc=r=24000:cl=mono:d=${Math.max(1, config.params.sentencePauseSeconds ?? 0.55)}[s${index}]`);
          streams.push(`[s${index}]`);
        }
      }
      filters.push(`${streams.join("")}concat=n=${streams.length}:v=0:a=1[out]`);
      const output = path.join(dir, `piece.${format}`);
      await ffmpegRun(["-hide_banner", "-loglevel", "error", "-y", ...inputs, "-filter_complex", filters.join(";"),
        "-map", "[out]", "-ar", "24000", "-ac", "1", "-codec:a", format === "mp3" ? "libmp3lame" : "pcm_s16le", output]);
      const audio = await readFile(output);
      const durationSeconds = await probeAudioDurationSeconds(output);
      if (durationSeconds === undefined || !Number.isFinite(durationSeconds)) throw new Error("Invalid assembled speech duration");
      signal?.throwIfAborted();
      if (files) await store(files, audio, durationSeconds, signal);
      const synthesisMs = parts.reduce((sum, part) => sum + part.synthesisMs, 0);
      return { audio, contentType, durationSeconds, synthesisMs, processingMs: performance.now() - started, cached: false };
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
  const synthesizePiece = async (text: string, signal?: AbortSignal) => await cached(text, signal) ?? render(text, signal);
  return Object.assign(synthesizePiece, { cached, render, health, warmup: async (signal?: AbortSignal) => { await generate("Ready.", signal); } });
}
