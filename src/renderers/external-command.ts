import { spawn } from "node:child_process";
import { access, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveWithinRoot } from "../path-safety.js";

import { probeAudioDurationSeconds } from "../audio.js";
import type {
  NormalizedNarrationSegment,
  RenderManifestSegment,
  WordTiming,
  WordsFile,
} from "../schema.js";
import { normalizeForSpeech } from "../text-normalize.js";
import { getWordsFromScript } from "../timing/script-words.js";
import type { RenderSegmentOptions } from "./types.js";

export type { ExternalCommandConfig } from "../core/render-types.js";
import type { ExternalCommandConfig } from "../core/render-types.js";

interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function estimateDurationFromWords(wordCount: number): number {
  return Number((Math.max(wordCount, 1) / 2.5).toFixed(2));
}

function safeOutputExt(value: string | undefined): string {
  const normalized = (value || "wav").trim().replace(/^\./, "");
  if (!/^[A-Za-z0-9]+$/.test(normalized)) {
    return "wav";
  }
  return normalized.toLowerCase();
}

function expandTemplate(value: string, tokens: Record<string, string>): string {
  return value.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => tokens[key] ?? match);
}

function estimateWordTimings(words: string[], durationSeconds: number): WordTiming[] {
  const normalized = words.length ? words : ["[segment]"];
  const unit = durationSeconds / normalized.length;
  return normalized.map((word, index) => ({
    index,
    word,
    start: Number((unit * index).toFixed(3)),
    end: Number((unit * (index + 1)).toFixed(3)),
  }));
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function runCommand(
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      escalation = setTimeout(() => {
        if (settled) return;
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        // A descendant may still have an inherited pipe open after the command exits.
        child.stdout.destroy();
        child.stderr.destroy();
        settled = true;
        resolve({ code: 1, stdout, stderr, timedOut: true });
      }, 500);
    }, options.timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      resolve({
        code: code ?? 1,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

const FINISHED = ".spokenlayer-take-finished";
type Take = { dir: string; identity: string };

function externalRoot(artifactsDir: string, segmentId: string): string {
  return path.join(resolveWithinRoot(artifactsDir, "segments", segmentId), "external");
}

async function takeIdentity(dir: string): Promise<string | undefined> {
  const info = await lstat(dir, { bigint: true });
  if (!info.isDirectory() || info.ino === 0n) return;
  // An old inode-only marker could have been issued to a copy at finish.
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

// A partial manifest can disappear and then be published again by another process.
// Only collect takes whose owner had already stopped publishing before our render.
export class ExternalTakes {
  private created: Take[] = [];
  private retired: Take[] = [];

  async track(artifactsDir: string, segmentId: string, take: string) {
    const identity = await takeIdentity(take);
    if (!identity) return;
    const jobDir = await realpath(path.dirname(artifactsDir));
    const root = externalRoot(path.join(jobDir, path.basename(artifactsDir)), segmentId);
    const dir = path.join(root, path.basename(take));
    if (await realpath(take) !== dir) return;
    this.created.push({ dir, identity });
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^take-[a-zA-Z0-9]{6}$/.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      const marker = await lstat(path.join(dir, FINISHED)).catch(() => null);
      if (!marker?.isFile()) continue;
      const previous = await takeIdentity(dir);
      if (previous) this.retired.push({ dir, identity: previous });
    }
  }

  async finish(published: boolean) {
    // No later publication by this job can refer to these takes. Cleanup is best
    // effort and must never turn a successful render into a failure.
    for (const { dir, identity } of this.created) {
      if (await realpath(dir).catch(() => null) !== dir) continue;
      if (await takeIdentity(dir).catch(() => null) !== identity) continue;
      await writeFile(path.join(dir, FINISHED), identity, { flag: "wx" }).catch(() => {});
    }
    if (!published) return;
    for (const { dir, identity } of this.retired) {
      try {
        if (await realpath(dir) !== dir) continue;
        const marker = path.join(dir, FINISHED);
        if (!(await lstat(marker)).isFile() || await readFile(marker, "utf8") !== identity) continue;
        if (await takeIdentity(dir) !== identity) continue;
        // Only one concurrent collector can claim this directory.
        await unlink(marker);
        if (await takeIdentity(dir) !== identity) continue;
        // Retiring a take removes everything in its folder, including user-added files.
        await rm(dir, { recursive: true });
      } catch {
        // Already collected or no longer accessible.
      }
    }
  }
}

export async function renderSegment(
  segmentId: string,
  segment: NormalizedNarrationSegment,
  options: RenderSegmentOptions & { takes?: ExternalTakes },
  config: ExternalCommandConfig = {},
): Promise<RenderManifestSegment> {
  if (!config.command) {
    throw new Error("external-command requires render.command");
  }

  const normalizedScript = normalizeForSpeech(segment.script);
  let artifactsRoot = externalRoot(options.artifactsDir, segmentId);
  const outputExt = safeOutputExt(config.output_ext);
  // Only the attempt that creates this directory may use it directly. Even an
  // empty directory can have a timed-out writer, so retries get their own take.
  await mkdir(path.dirname(artifactsRoot), { recursive: true });
  try {
    await mkdir(artifactsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    artifactsRoot = await mkdtemp(resolveWithinRoot(artifactsRoot, "take-"));
    await options.takes?.track(options.artifactsDir, segmentId, artifactsRoot).catch(() => {});
  }
  const audioPath = resolveWithinRoot(artifactsRoot, `${segmentId}.${outputExt}`);
  const wordsPath = resolveWithinRoot(artifactsRoot, "words.json");
  const referenceText: string =
    config.reference_text !== undefined
      ? config.reference_text
      : config.reference_text_path
        ? await readFile(config.reference_text_path, "utf8").then((text) => text.trim())
        : "";
  const tokens: Record<string, string> = {
    output_path: audioPath,
    segment_id: segmentId,
    job_id: options.jobId || "",
    voice_profile: options.voiceProfile || "",
    title: segment.title,
    script: normalizedScript,
    duration_seconds: segment.duration_seconds === undefined ? "" : String(segment.duration_seconds),
    reference_clip: config.reference_clip || "",
    reference_text: referenceText,
    reference_text_path: config.reference_text_path || "",
  };
  const args = (config.args || []).map((arg) => expandTemplate(arg, tokens));
  const result = await runCommand(config.command, args, {
    cwd: config.cwd,
    timeoutMs: config.timeout_ms ?? 120000,
  });

  if (result.timedOut) {
    throw new Error(`external-command timed out after ${config.timeout_ms ?? 120000}ms`);
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`external-command exited ${result.code}${detail ? `: ${detail}` : ""}`);
  }
  if (!(await fileExists(audioPath))) {
    throw new Error(`external-command did not create expected audio: ${audioPath}`);
  }

  const words = getWordsFromScript(segment.script);
  const durationSeconds =
    (await (config.audio_duration_probe ?? probeAudioDurationSeconds)(audioPath)) ??
    segment.duration_seconds ??
    estimateDurationFromWords(words.length);
  const wordsPayload: WordsFile = {
    job_id: options.jobId || "",
    segment_id: segmentId,
    timing:
      config.timing_backend === "none"
        ? {
            status: "unavailable",
            source: "estimated",
            reason: "external-command timing disabled",
          }
        : {
            status: "available",
            source: "estimated",
          },
    words: config.timing_backend === "none" ? [] : estimateWordTimings(words, durationSeconds),
  };
  await writeFile(wordsPath, JSON.stringify(wordsPayload, null, 2), "utf8");

  return {
    id: segmentId,
    title: segment.title,
    script: segment.script,
    audio_path: audioPath,
    duration_seconds: Number(durationSeconds.toFixed(3)),
    words_path: wordsPath,
    status: "rendered",
  };
}
