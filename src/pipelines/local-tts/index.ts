import { writeFile, mkdir, stat, rename, copyFile, cp, mkdtemp, rm, readFile, link, symlink, unlink, readlink, lstat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { runWhisperCliWordTimingsWithIdentity } from "../../word-timings.js";
import { CUT_ENDING_DEFAULTS, pitchRunaway, wordMismatches, type RecognisedWord, type WordCheckSetting } from "../../quality/take-checks.js";
import { cutJoinsInKeptPieces, cutTakeEnd, readKeptPieces } from "../../quality/check-take.js";
import { openingPitch, openingPitchReason } from "../../quality/opening-pitch.js";
import type { TakeCheckReceipt } from "./take-cache.js";
import { prepareWordCheckText, type SpeechChannels, type TermRule } from "../../text-normalize.js";
import { ffmpegToMonoS16Wav, ffmpegAtempo } from "../../audio/ffmpeg-run.js";
import { synthesize } from "./synthesis.js";
import { RunnerFailure, TakeCheckError } from "./failure.js";
import { DEFAULT_COLON_PAUSE_SECONDS, MAX_BREATHING_PIECE_WORDS, splitPauseSeconds } from "../../plan/breathing.js";
import { applyBreathingInPlace, planBreathingPieces } from "./breathing.js";
import { loudnessNormalizeInPlace } from "./loudness.js";
import { hashReferenceClip, hashTakeWav, computeContentHashKey, readTakeChecksVersion, TAKE_CHECKS_VERSION, writeTakeCacheReceipt,
  writeTakeChecksVersion, type CacheKeyParams } from "./take-cache.js";
import { assertKeepPiecesDir, keepPieces, wavSamples } from "./keep-pieces.js";

export interface ResolvedLocalTtsVoice extends CacheKeyParams {
  referenceClip: string;
  referenceText: string;
  daemonUrl: string;
  profileId?: string;
  profileVersion?: string;
  model?: string;
}

export interface LocalTtsRenderOptions {
  takeChecks?: { pitchCeilingHz: number; retries: number; rejectFades?: boolean; wordCheckSetting?: WordCheckSetting; commonWords?: ReadonlySet<string> };
  recogniseTake?: (wav: string) => Promise<readonly RecognisedWord[]>;
  text: string;
  output: string;
  sampleRate: number;
  resolved: ResolvedLocalTtsVoice;
  authToken: string;
  cacheDir: string;
  cache: boolean;
  /** Render even on a cache HIT and replace the cached take with the new one. Needs `cache`. */
  refreshCache?: boolean;
  /** Copy each piece's audio as joined, plus `pieces.json`, into this new or empty directory. */
  keepPiecesDir?: string;
  timeoutMs: number;
  prepareSpeechChannels: (text: string, pronunciationRules: TermRule[]) => SpeechChannels;
}

export type LocalTtsRenderResult =
  | { kind: "cache-hit"; cacheKey: string; cachePath: string; bytes: number; piecesNote: string }
  | { kind: "rendered"; cacheKey: string; bytes: number; atempoNote: string; breathingNote: string; loudnessNote: string; cacheNote: string; piecesNote: string };

const PIECES_ON_HIT = "cache hit: no pieces were rendered";

function rateKey(base: string, rate: number): string {
  return rate === 24000 ? base : createHash("sha256").update(`${base}:${rate}`).digest("hex");
}

// Old keys had no rate. Only their WAV header can identify the frozen take.
async function legacySampleRate(args: LocalTtsRenderOptions, wav: string): Promise<number | undefined> {
  if (!existsSync(wav)) return undefined;
  const sampleRate = await wavSamples(wav).then(info => info.sampleRate, () => undefined);
  if (!sampleRate) {
    if (args.refreshCache) return undefined;
    if (args.takeChecks) throw new TakeCheckError("cached WAV has no readable sample rate; no retry performed");
    // Unchecked legacy entries without a readable header retain default-only reuse.
    return 24000;
  }
  return sampleRate;
}

async function publishCopy(from: string, to: string, mode: "replace" | "exclusive"): Promise<void> {
  const staged = path.join(path.dirname(to), `.${path.basename(to)}.${randomUUID()}`);
  let copied = false;
  try {
    await copyFile(from, staged, constants.COPYFILE_EXCL);
    copied = true;
    // Without hard links, a relative symlink gives a complete copy its public
    // name without replacing a winner. The hidden sibling now backs that name.
    if (mode === "exclusive") await symlink(path.basename(staged), to);
    else await rename(staged, to);
  } catch (error) {
    // An exclusive copy may have failed partway, or found someone else's file.
    if (copied || (error as NodeJS.ErrnoException).code !== "EEXIST") await unlink(staged).catch(() => {});
    throw error;
  }
}

async function publishLegacyFile(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOENT") throw error;
    await publishCopy(from, to, "exclusive");
  }
}

async function preserveLegacyTake(dir: string, base: string, rate: number): Promise<boolean> {
  const from = path.join(dir, base);
  const to = path.join(dir, rateKey(base, rate));
  try {
    await publishLegacyFile(`${from}.wav`, `${to}.wav`);
  } catch (error) {
    // A newer take wins. A missing or unusable destination cannot release the old name.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
    const wav = `${to}.wav`;
    if (!existsSync(wav)) {
      // Restore only our missing sibling. Unlinking the public name could evict a concurrent winner.
      const lost = await readlink(wav).catch(() => undefined);
      if (lost && path.basename(lost) === lost && lost.startsWith(`.${path.basename(wav)}.`)) {
        await publishLegacyFile(`${from}.wav`, path.join(dir, lost)).catch(() => {});
      }
    }
    return wavSamples(wav).then(info => info.sampleRate === rate && info.samples > 0, () => false);
  }
  // A missing digest-bound stamp just means the next checked hit must re-judge the take.
  await publishLegacyFile(`${from}.checks.json`, `${to}.checks.json`).catch(() => {});
  return true;
}

// Both the unchecked store and a checked retry must protect the legacy name.
async function storeTake(args: LocalTtsRenderOptions, key: string, output: string): Promise<boolean> {
  const file = path.join(args.cacheDir, `${key}.wav`);
  if (args.sampleRate === 24000) {
    const rate = await legacySampleRate(args, file);
    if (rate && rate !== 24000 && !await preserveLegacyTake(args.cacheDir, key, rate)) {
      if (args.refreshCache) throw new RunnerFailure(`--refresh-cache cannot preserve the frozen ${rate} Hz take`);
      return false;
    }
  }
  await mkdir(args.cacheDir, { recursive: true });
  await publishCopy(output, file, "replace");
  return true;
}

/** Decode any audio file to mono float samples at `rate`; throws on any decode failure. */
function decodeMono(file: string, rate: number): Float32Array {
  const decoded = spawnSync("ffmpeg", ["-v", "error", "-nostdin", "-i", file,
    "-ar", String(rate), "-ac", "1", "-f", "f32le", "pipe:1"], { maxBuffer: 256 * 1024 * 1024 });
  if (decoded.error || decoded.status !== 0 || !decoded.stdout.length) throw new Error(`decode failed: ${file}`);
  const samples = new Float32Array(decoded.stdout.length / 4);
  for (let i = 0; i < samples.length; i++) samples[i] = decoded.stdout.readFloatLE(i * 4);
  return samples;
}

/** Profile pauses, or undefined when only the length bound may split the take. */
function breathingPads(resolved: ResolvedLocalTtsVoice): { sentencePad: number; commaPad: number; colonPad: number } | undefined {
  if (resolved.sentencePauseSeconds === undefined && resolved.commaPauseSeconds === undefined
    && resolved.colonPauseSeconds === undefined) return undefined;
  return { sentencePad: resolved.sentencePauseSeconds ?? 0.55, commaPad: resolved.commaPauseSeconds ?? 0.22,
    colonPad: resolved.colonPauseSeconds ?? DEFAULT_COLON_PAUSE_SECONDS };
}

/** Whether a take of `spokenText` is joined from breathing pieces, so it has joins to judge. */
function hasJoins(spokenText: string, resolved: ResolvedLocalTtsVoice): boolean {
  const pads = breathingPads(resolved);
  return planBreathingPieces(spokenText, pads?.sentencePad, pads?.commaPad, pads?.colonPad, splitPauseSeconds(pads?.commaPad), resolved.splitting).length >= 2;
}

/** Render one resolved voice configuration without owning the caller's process. */
async function renderUnchecked(args: LocalTtsRenderOptions, referenceAudioSha256: string, store = true): Promise<LocalTtsRenderResult & { joinGainDb?: number }> {
  const { output, resolved, authToken, cacheDir, prepareSpeechChannels, keepPiecesDir } = args;
  if (args.refreshCache && !args.cache) throw new RunnerFailure("--refresh-cache cannot be combined with --no-cache");
  if (keepPiecesDir !== undefined) await assertKeepPiecesDir(keepPiecesDir);
  // Pronunciation normalization (the TERM_MAP respellings) MUST happen here,
  // before the daemon, exactly as renderSegment does. The DISPLAY is unaffected:
  // the build reads the script .md, not this runner's TTS-feed text.
  const channels = prepareSpeechChannels(args.text, []);
  const spokenText = channels?.synthInput;
  if (typeof spokenText !== "string" || !spokenText.trim())
    throw new RunnerFailure("speech preparation must return a nonblank synthInput string synchronously");

  // CONTENT-HASH FREEZE (determinism layer). The key is computed over the literal
  // spoken text + reference identity + the OUTPUT-affecting synth params. On a HIT
  // we copy the FROZEN accepted take to the output and skip the non-deterministic
  // daemon entirely; on a MISS we synth normally, then store the final WAV under the
  // key — freezing this take for every future identical request.
  const cacheParams: CacheKeyParams = {
    splitting: resolved.splitting,
    eqHighshelfHz: resolved.eqHighshelfHz,
    eqHighshelfGainDb: resolved.eqHighshelfGainDb,
    loudnessTargetDb: resolved.loudnessTargetDb,
    atempo: resolved.atempo,
    sentencePauseSeconds: resolved.sentencePauseSeconds,
    commaPauseSeconds: resolved.commaPauseSeconds,
    colonPauseSeconds: resolved.colonPauseSeconds,
    takeChecks: args.takeChecks,
  };
  const baseKey = computeContentHashKey({
    spokenText,
    referenceAudioSha256,
    referenceText: resolved.referenceText,
    profileId: resolved.profileId,
    profileVersion: resolved.profileVersion,
    model: resolved.model,
    params: cacheParams,
  });
  const cacheKey = rateKey(baseKey, args.sampleRate);
  const cachePath = path.join(cacheDir, `${cacheKey}.wav`);
  const legacyPath = path.join(cacheDir, `${baseKey}.wav`);
  const legacyRate = args.cache && !args.refreshCache && (cacheKey === baseKey || !existsSync(cachePath))
    ? await legacySampleRate(args, legacyPath) : undefined;
  if (cacheKey !== baseKey && legacyRate === args.sampleRate) {
    // A read-only cache can still serve the original at its own rate.
    await preserveLegacyTake(cacheDir, baseKey, legacyRate);
  }
  const hitPath = legacyRate === args.sampleRate && !existsSync(cachePath)
    ? legacyPath : cachePath;
  if (args.cache && !args.refreshCache && existsSync(hitPath)
    && (cacheKey !== baseKey || legacyRate === args.sampleRate)) {
    await copyFile(hitPath, output);
    const hitInfo = await stat(output).catch(() => undefined);
    if (!hitInfo || hitInfo.size === 0) {
      throw new RunnerFailure(`cache HIT but frozen WAV is empty or unreadable: ${cachePath}`);
    }
    // Commit synth provenance only after the selected WAV is known non-empty.
    // A failed rerun must never pair new sidecar bytes with an older output.
    await writeFile(`${output}.spoken.txt`, spokenText, "utf8");
    // A HIT renders nothing, so it has no pieces to keep: say so instead of re-rendering.
    const keptPieces = keepPiecesDir === undefined ? undefined : { dir: keepPiecesDir, count: 0, skipped: PIECES_ON_HIT };
    await writeTakeCacheReceipt(output, cacheKey, { cacheEnabled: args.cache, keptPieces });
    const piecesNote = keptPieces ? ` pieces=skipped(${PIECES_ON_HIT})` : "";
    return { kind: "cache-hit", cacheKey, cachePath: hitPath, bytes: hitInfo.size, piecesNote };
  }

  const audioBuf = await synthesize({
    daemonUrl: resolved.daemonUrl,
    authToken,
    referenceClip: resolved.referenceClip,
    referenceText: resolved.referenceText,
    model: resolved.model,
    text: spokenText,
    timeoutMs: args.timeoutMs,
  });

  // Write raw daemon audio to a temp file beside output, then transcode to mono s16 WAV.
  const rawPath = `${output}.raw`;
  await writeFile(rawPath, audioBuf);
  try {
    await ffmpegToMonoS16Wav(rawPath, output, args.sampleRate, {
      eqHighshelfHz: resolved.eqHighshelfHz,
      eqHighshelfGainDb: resolved.eqHighshelfGainDb,
    });
  } finally {
    try {
      await (await import("node:fs/promises")).unlink(rawPath);
    } catch {
      /* best effort */
    }
  }

  // PER-PROFILE ATEMPO (speed) + BREATHING (pauses), applied AFTER the mono-s16 pass
  // (so they share the EQ'd body) and BEFORE loudness normalization.
  //   - atempo: pitch-PRESERVING tempo change (no timbre / identity shift).
  //   - breathing: re-synthesize the segment as sentence/clause pieces and interleave
  //     PCM-silence breaths. A profile without pauses is re-synthesized only when the
  //     segment is over MAX_BREATHING_PIECE_WORDS (the model's ~10 s length wall).
  // When breathing is active it applies atempo PER PIECE (so the silence pads keep
  // their EXACT profile durations); the standalone atempo pass below runs ONLY when
  // breathing did not assemble (so a non-breathing profile still gets its speed change).
  let atempoNote =
    resolved.atempo !== undefined ? ` atempo=${resolved.atempo}` : "";
  let breathingNote = "";
  let piecesKept: number | undefined;
  const breathing =
    resolved.sentencePauseSeconds !== undefined ||
    resolved.commaPauseSeconds !== undefined ||
    resolved.colonPauseSeconds !== undefined;
  const sentencePad = resolved.sentencePauseSeconds ?? 0.55;
  const commaPad = resolved.commaPauseSeconds ?? 0.22;
  const colonPad = resolved.colonPauseSeconds ?? DEFAULT_COLON_PAUSE_SECONDS;
  const splitPause = splitPauseSeconds(breathing ? commaPad : undefined);
  const breath = await applyBreathingInPlace({
    output,
    sampleRate: args.sampleRate,
    spokenText,
    pads: breathing ? { sentence: sentencePad, comma: commaPad, colon: colonPad } : undefined,
    splitPause,
    splitting: resolved.splitting,
    daemonUrl: resolved.daemonUrl,
    authToken,
    referenceClip: resolved.referenceClip,
    referenceText: resolved.referenceText,
    model: resolved.model,
    timeoutMs: args.timeoutMs,
    eqHighshelfHz: resolved.eqHighshelfHz,
    eqHighshelfGainDb: resolved.eqHighshelfGainDb,
    atempo: resolved.atempo,
    onJoined: keepPiecesDir === undefined ? undefined : async (pieces) => {
      piecesKept = await keepPieces(keepPiecesDir, pieces);
    },
  });
  const breathingApplied = breath.applied;
  if (breathing) {
    breathingNote = breath.applied
      ? ` breathing=${breath.pieces}pc(sent=${sentencePad}s,comma=${commaPad}s,colon=${colonPad}s)`
      : ` breathing=skipped(${breath.pieces}pc)`;
  } else if (breath.applied) {
    breathingNote = ` long-split=${breath.pieces}pc(max=${MAX_BREATHING_PIECE_WORDS}w,pause=${splitPause}s)`;
  }

  // Standalone atempo: only when breathing did NOT assemble (breathing applies atempo
  // per-piece internally). atempo unset => skipped (behavior unchanged).
  if (resolved.atempo !== undefined && !breathingApplied) {
    const tmpPath = `${output}.atempo.wav`;
    try {
      await ffmpegAtempo(output, tmpPath, args.sampleRate, resolved.atempo);
      await rename(tmpPath, output);
    } catch (err) {
      try {
        await (await import("node:fs/promises")).unlink(tmpPath);
      } catch {
        /* best effort */
      }
      throw err;
    }
  }
  // Not cut into pieces: the whole take, as it stands before loudness, is the one piece.
  if (keepPiecesDir !== undefined && !breathingApplied) {
    piecesKept = await keepPieces(keepPiecesDir, [{ text: spokenText, audioPath: output }]);
  }

  // Loudness normalization (profile-gated). Order matters: highshelf EQ ran FIRST
  // (above, shaping the tone), THEN we RMS-normalize so the final body is exactly
  // the target regardless of the EQ — making body loudness consistent across every
  // segment. Unset target => behavior unchanged (skipped).
  let loudnessNote = "";
  let joinGainDb = 0;
  if (resolved.loudnessTargetDb !== undefined) {
    const norm = await loudnessNormalizeInPlace(
      output,
      args.sampleRate,
      resolved.loudnessTargetDb,
    );
    // alimiter's default level=true makes up its 0.95 ceiling (ffmpeg-args.ts).
    // At the audibility floor it is linear; loud peak limiting cannot affect that floor.
    if (norm.applied) joinGainDb = (norm.gainDb ?? 0) - 20 * Math.log10(0.95);
    loudnessNote = norm.applied
      ? ` loudness=${resolved.loudnessTargetDb}dB (measured ${norm.measuredDb?.toFixed(2)}dB, gain ${norm.gainDb?.toFixed(2)}dB)`
      : ` loudness=${resolved.loudnessTargetDb}dB (skipped: unmeasurable)`;
  }

  const info = await stat(output).catch(() => undefined);
  if (!info || info.size === 0)
    throw new RunnerFailure(`output WAV is empty or missing: ${output}`);

  // Persist the literal daemon input only after every output-affecting pass and
  // final non-empty validation has succeeded. Downstream gates derive approved
  // aliases from these bytes, so publishing them before the WAV is accepted is unsafe.
  await writeFile(`${output}.spoken.txt`, spokenText, "utf8");

  // CONTENT-HASH FREEZE (MISS or REFRESH): store the FINAL processed WAV under the key so
  // this accepted take is frozen for every future identical request. Atomic via temp+rename
  // so a crash mid-write never leaves a truncated frozen take, and a failed store leaves the
  // old entry in place. On a MISS the store is best-effort: a failure must never fail an
  // otherwise-good synth. On a REFRESH replacing the entry is the point, so a failure fails.
  let cacheNote = "";
  if (args.cache && store) {
    let stored = false;
    try {
      stored = await storeTake(args, cacheKey, output);
    } catch (error) {
      if (args.refreshCache)
        throw new RunnerFailure(`--refresh-cache could not store the new take for key=${cacheKey}: ${error instanceof Error ? error.message : String(error)}`);
    }
    cacheNote = !stored ? ` cache MISS (store failed key=${cacheKey})`
      : args.refreshCache ? ` cache REFRESH->frozen key=${cacheKey}` : ` cache MISS->frozen key=${cacheKey}`;
  }
  const keptPieces = keepPiecesDir === undefined ? undefined : { dir: keepPiecesDir, count: piecesKept ?? 0 };
  await writeTakeCacheReceipt(output, cacheKey, { cacheEnabled: args.cache, refreshed: args.refreshCache === true, keptPieces });
  const piecesNote = keptPieces ? ` pieces=${keptPieces.count} kept in ${keptPieces.dir}` : "";

  return { kind: "rendered", cacheKey, bytes: info.size, atempoNote, breathingNote, loudnessNote, cacheNote, piecesNote, joinGainDb };
}

async function existingEntry(file: string) {
  try {
    const entry = await lstat(file);
    if (!entry.isFile() && !entry.isSymbolicLink() && !entry.isDirectory())
      throw new RunnerFailure(`cannot replace a special file during checked publication: ${file}`);
    return entry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

// The receipt is the commit point. Withdraw it before touching its WAV and
// restore it only after both old files are back. A failed rename leaves the
// original destination intact, so record undo steps only for completed moves.
async function publishCheckedFiles(
  wav: string, destination: string, pieces: string, piecesDir: string | undefined,
  undo: Array<() => Promise<void>>,
): Promise<void> {
  if (piecesDir && existsSync(pieces)) {
    await mkdir(path.dirname(piecesDir), { recursive: true });
    const previousDir = await existingEntry(piecesDir);
    const staged = await stat(pieces, { bigint: true });
    await rename(pieces, piecesDir);
    undo.push(async () => {
      const current = await lstat(piecesDir, { bigint: true });
      if (current.dev !== staged.dev || current.ino !== staged.ino || current.mtimeNs !== staged.mtimeNs)
        throw new Error(`pieces directory changed during publication: ${piecesDir}`);
      await rename(piecesDir, pieces);
      if (previousDir) await mkdir(piecesDir, { mode: previousDir.mode });
    });
  }

  const previous = path.join(path.dirname(wav), "previous.wav");
  const receipt = `${destination}.cache.json`;
  const oldReceipt = await existingEntry(receipt);
  if (oldReceipt?.isFile() || oldReceipt?.isSymbolicLink()) {
    await rename(receipt, `${previous}.cache.json`);
    undo.push(() => rename(`${previous}.cache.json`, receipt));
  }

  for (const suffix of ["", ".spoken.txt"]) {
    const from = wav + suffix, to = destination + suffix, backup = previous + suffix;
    const old = await existingEntry(to);
    if (old?.isSymbolicLink()) await symlink(await readlink(to), backup);
    else if (old?.isFile()) {
      await link(to, backup).catch(() => copyFile(to, backup, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE));
    }
    await rename(from, to);
    undo.push(() => old ? rename(backup, to) : rename(to, from));
  }
}

/** Pitch is a gate; word mismatches rank bounded retries without freezing a rejected take. */
export async function renderLocalTts(args: LocalTtsRenderOptions): Promise<LocalTtsRenderResult> {
  // Memoised for this run only: retries reuse it; subsequent runs read fresh bytes.
  const referenceAudioSha256 = await hashReferenceClip(args.resolved.referenceClip);
  const checks = args.takeChecks;
  if (!checks) return renderUnchecked(args, referenceAudioSha256);
  if (!Number.isFinite(checks.pitchCeilingHz) || checks.pitchCeilingHz <= 0
    || !Number.isSafeInteger(checks.retries) || checks.retries < 0 || checks.retries > 10)
    throw new TakeCheckError("take checks require a positive pitch ceiling and 0..10 retries");
  if (args.refreshCache && !args.cache) throw new RunnerFailure("--refresh-cache cannot be combined with --no-cache");
  if (args.keepPiecesDir !== undefined) await assertKeepPiecesDir(args.keepPiecesDir);
  const evidence: TakeCheckReceipt = { attempts: 0, failures: [], gaveUp: false };
  const stage = await mkdtemp(`${args.output}.checks-`);
  const undo: Array<() => Promise<void>> = [];
  const output = path.join(stage, "take.wav");
  // Pieces are always kept in the stage: the cut-join check reads them; --keep-pieces publishes them.
  const pieces = path.join(stage, "pieces");
  let refresh = args.refreshCache;
  let key = "";
  const wordAttempts: { source: "cache" | "render"; attempt: number; editCount: number | null }[] = [];
  let best: { count: number; result: LocalTtsRenderResult; source: "cache" | "render";
    recognition: TakeCheckReceipt["recognition"];
    wordMatch: NonNullable<TakeCheckReceipt["wordMatch"]>; pitchNote: TakeCheckReceipt["pitchNote"];
    cutEnding: TakeCheckReceipt["cutEnding"]; cutJoins: TakeCheckReceipt["cutJoins"] } | undefined;
  try {
    for (;;) {
      // The existing synthesis path sends a fresh request; the backend supplies variance (no seed API).
      let result = await renderUnchecked({ ...args, output, keepPiecesDir: pieces,
        cache: args.cache && evidence.attempts === 0 && evidence.failures.length === 0, refreshCache: refresh }, referenceAudioSha256, false);
      key = result.cacheKey;
      let source: "cache" | "render" = result.kind === "cache-hit" ? "cache" : "render";
      if (source === "render") evidence.attempts++;
      // A take frozen under older checks: re-made when it has joins (they can't be judged
      // without its pieces), else re-judged whole below and recorded as current once kept.
      let stampChecks = source === "render";
      if (source === "cache") {
        const stampKey = result.kind === "cache-hit" ? path.basename(result.cachePath, ".wav") : key;
        const recordedVersion = await readTakeChecksVersion(args.cacheDir, stampKey, output);
        if (recordedVersion === null || recordedVersion < TAKE_CHECKS_VERSION) {
          const remake = hasJoins(await readFile(`${output}.spoken.txt`, "utf8"), args.resolved);
          evidence.cachedChecks = { recordedVersion, currentVersion: TAKE_CHECKS_VERSION, action: remake ? "re-made" : "re-judged" };
          if (remake) {
            evidence.failures.push({ source, attempt: evidence.attempts,
              reason: `checks-version:${JSON.stringify({ recorded: recordedVersion, current: TAKE_CHECKS_VERSION })}` });
            await rm(pieces, { recursive: true, force: true });
            refresh = false;
            continue;
          }
          stampChecks = true;
        }
      }
      const { pitch, opening } = (() => {
        try {
          const samples = decodeMono(output, 8000);
          return { pitch: pitchRunaway(samples, 8000, checks.pitchCeilingHz), opening: openingPitch(samples, 8000) };
        } catch {
          throw new TakeCheckError("take check execution failed; no retry performed");
        }
      })();
      const tooShort = pitch.windows.length === 0;
      if (tooShort) evidence.pitchNote = "not judged: shorter than one window";
      else delete evidence.pitchNote;
      let reason = tooShort ? undefined : pitch.worstMedianHz === null ? "pitch-unmeasurable" : pitch.failed ? "pitch-over-ceiling"
        : opening.failed ? openingPitchReason(opening) : undefined;
      const pitchFailed = reason !== undefined;
      let wordFailed = false;
      let recognised: readonly RecognisedWord[] = [];
      let recognition: TakeCheckReceipt["recognition"];
      if (!reason) {
        try {
          const spoken = await readFile(`${output}.spoken.txt`, "utf8");
          const expected = prepareWordCheckText(args.text, spoken,
            text => args.prepareSpeechChannels(text, []).synthInput);
          if (!/[a-z0-9]/i.test(expected)) {
            wordAttempts.push({ source, attempt: evidence.attempts, editCount: null });
            evidence.wordMatch = { pass: true, setting: checks.wordCheckSetting ?? "a", attempts: wordAttempts,
              edits: [], note: "not judged: no Latin-script words", model: "not-run" };
          } else {
            if (args.recogniseTake) {
              recognised = await args.recogniseTake(output);
            } else {
              const modelPath = path.join(os.homedir(), ".cache/whisper/ggml-large-v3-turbo.bin");
              if (!existsSync(modelPath)) throw new Error(`take checks require model: ${modelPath}`);
              const wavSha256 = await hashTakeWav(output).catch(() => undefined);
              const { words, identity } = await runWhisperCliWordTimingsWithIdentity(output, {
                output_directory: stage, whisper_model: modelPath,
              });
              recognised = words;
              if (identity && wavSha256) recognition = { words, identity, wavSha256 };
            }
            const wordMatch = wordMismatches(expected, recognised,
              { setting: checks.wordCheckSetting, commonWords: checks.commonWords });
            wordAttempts.push({ source, attempt: evidence.attempts, editCount: wordMatch.edits.length });
            wordFailed = !wordMatch.pass;
            evidence.wordMatch = { pass: wordMatch.pass, setting: wordMatch.setting, attempts: wordAttempts,
              model: args.recogniseTake ? "injected-recognizer" : "ggml-large-v3-turbo.bin",
              edits: wordMatch.edits.map(({ kind, sentIndex, recognisedIndex, start, end }) => ({ kind, sentIndex, recognisedIndex, start, end })) };
            if (!wordMatch.pass) reason = `word-mismatch:${JSON.stringify(wordMatch.edits.map(({ kind, sentIndex, start, end }) => ({ kind, sentIndex, start, end })))}`;
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : "unknown recognition error";
          throw new TakeCheckError(`word check execution failed; no retry performed: ${detail}`);
        }
        // Cut ending: the same take-end check `check-take` runs; a cut take is never kept as best.
        const cut = (() => {
          try {
            return cutTakeEnd(output, recognised, { rejectFades: checks.rejectFades ?? false });
          } catch {
            throw new TakeCheckError("cut-ending check execution failed; no retry performed");
          }
        })();
        evidence.cutEnding = cut;
        // Cut joins: each breathing piece's own ending, as joined, judged like the take's ending.
        evidence.cutJoins = source === "cache"
          ? { failed: false, piecesChecked: 0, cuts: [], note: "not judged: a cache hit keeps no pieces" }
          : await (async () => {
            try {
              return cutJoinsInKeptPieces(pieces, await readKeptPieces(pieces), recognised,
                { minTailDbfs: CUT_ENDING_DEFAULTS.minTailDbfs - (result.joinGainDb ?? 0), rejectFades: checks.rejectFades ?? false });
            } catch {
              throw new TakeCheckError("cut-join check execution failed; no retry performed");
            }
          })();
        if (cut.failed) {
          wordFailed = false;
          reason = `cut-ending:${JSON.stringify({ reason: cut.reason, tailRelDb: cut.tailRelDb, fadeDbPer10ms: cut.fadeDbPer10ms,
            audioEndSeconds: cut.audioEndSeconds, lastWordEndSeconds: cut.lastWordEndSeconds })}`;
        } else if (evidence.cutJoins.failed) {
          wordFailed = false;
          reason = `cut-join:${JSON.stringify(evidence.cutJoins.cuts[0])}`;
        }
      } else {
        delete evidence.cutEnding;
        delete evidence.cutJoins;
      }
      if (pitchFailed) wordAttempts.push({ source, attempt: evidence.attempts, editCount: null });
      if (reason) evidence.failures.push({ source, attempt: evidence.attempts, reason });
      if (wordFailed && evidence.wordMatch && (!best || evidence.wordMatch.edits.length < best.count)) {
        best = { count: evidence.wordMatch.edits.length, result, source, recognition,
          wordMatch: evidence.wordMatch, pitchNote: evidence.pitchNote, cutEnding: evidence.cutEnding, cutJoins: evidence.cutJoins };
        await copyFile(output, path.join(stage, "best.wav"));
        await copyFile(`${output}.spoken.txt`, path.join(stage, "best.spoken.txt"));
        await rm(path.join(stage, "best-pieces"), { recursive: true, force: true });
        if (existsSync(pieces)) await cp(pieces, path.join(stage, "best-pieces"), { recursive: true });
      }
      if (reason && best && evidence.attempts >= checks.retries + 1) {
        await copyFile(path.join(stage, "best.wav"), output);
        await copyFile(path.join(stage, "best.spoken.txt"), `${output}.spoken.txt`);
        await rm(pieces, { recursive: true, force: true });
        if (existsSync(path.join(stage, "best-pieces"))) await cp(path.join(stage, "best-pieces"), pieces, { recursive: true });
        result = best.result; source = best.source;
        recognition = best.recognition;
        evidence.wordMatch = { ...best.wordMatch, keptBest: true, attempts: wordAttempts };
        if (best.pitchNote) evidence.pitchNote = best.pitchNote;
        else delete evidence.pitchNote;
        if (best.cutEnding) evidence.cutEnding = best.cutEnding;
        else delete evidence.cutEnding;
        if (best.cutJoins) evidence.cutJoins = best.cutJoins;
        else delete evidence.cutJoins;
        reason = undefined;
      }
      if (!reason) {
        const shouldCache = args.cache && !evidence.wordMatch?.keptBest;
        const storeFailed = shouldCache && source === "render" && !await storeTake(args, key, output);
        const cacheAccepted = shouldCache && !storeFailed;
        // Bind the record to our checked candidate even if another writer replaces the cache WAV.
        if (cacheAccepted && stampChecks) {
          const stampKey = result.kind === "cache-hit" ? path.basename(result.cachePath, ".wav") : key;
          await writeTakeChecksVersion(args.cacheDir, stampKey, output);
        }
        const keptPieces = args.keepPiecesDir === undefined ? undefined : source === "cache"
          ? { dir: args.keepPiecesDir, count: 0, skipped: PIECES_ON_HIT }
          : { dir: args.keepPiecesDir, count: JSON.parse(await readFile(path.join(pieces, "pieces.json"), "utf8")).pieces.length };
        await publishCheckedFiles(output, args.output, pieces, args.keepPiecesDir, undo);
        if (recognition && recognition.wavSha256 === await hashTakeWav(args.output).catch(() => undefined)) {
          evidence.recognition = recognition;
        }
        const receipt = await writeTakeCacheReceipt(output, key, { cacheEnabled: cacheAccepted,
          refreshed: args.refreshCache && cacheAccepted, keptPieces, takeChecks: evidence });
        await rename(receipt, `${args.output}.cache.json`);
        undo.length = 0;
        const pitchNote = evidence.pitchNote ? ` pitch=${evidence.pitchNote}` : "";
        return result.kind === "cache-hit" ? { ...result,
          piecesNote: (keptPieces ? ` pieces=skipped(${PIECES_ON_HIT})` : "") + pitchNote }
          : { ...result, cacheNote: storeFailed ? ` cache MISS (store failed key=${key})`
            : cacheAccepted ? ` cache checked->frozen key=${key}` : evidence.wordMatch?.keptBest ? " cache skipped: kept best word-mismatch take" : "",
            piecesNote: (keptPieces ? ` pieces=${keptPieces.count} kept in ${args.keepPiecesDir}` : "") + pitchNote };
      }
      await rm(pieces, { recursive: true, force: true });
      if (evidence.attempts >= checks.retries + 1) {
        evidence.gaveUp = true;
        throw new RunnerFailure(`take checks gave up after bounded retries: ${JSON.stringify(evidence)}`);
      }
      refresh = false;
    }
  } finally {
    try {
      for (const restore of undo.reverse()) await restore();
    } catch (error) {
      // Never discard the only surviving backups if rollback itself failed.
      throw new RunnerFailure(`could not undo checked publication, retained ${stage}: ${String(error)}`);
    }
    await rm(stage, { recursive: true, force: true });
  }
}
