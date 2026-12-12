#!/usr/bin/env bun

import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

import { readFile } from "node:fs/promises";
import { checkTake } from "./quality/check-take.js";
import { readEnv } from "./core/env.js";

import { getDataDir, getStatus } from "./job-store.js";
import { migrateHomeDirs } from "./home-dirs.js";
import { createBakeoffJobsFromFile } from "./bakeoff.js";
import { createDashboardDemo } from "./dashboard.js";
import {
  preflightQwen3LoraRun,
  prepareQwen3LoraDatasetFromFile,
} from "./qwen3-lora.js";
import {
  createJobFromFile,
  getDoctorSummary,
  getJobResult,
  getStatusSummary,
  listJobIds,
  renderJob,
} from "./service.js";

const HELP =
  `SpokenLayer CLI (formerly NarrationLayer; the narrationlayer command still works)

Usage:
  spokenlayer doctor
  spokenlayer check-take <wav> --sent <text-file> --words <words.json> --voice <id> --pitch-ceiling <hz> [--pieces <keep-pieces-dir>]
  spokenlayer create-job <job.json> [--json]
  spokenlayer render <job-id> [--json]
  spokenlayer status <job-id>
  spokenlayer result <job-id>
  spokenlayer dashboard <job-id> [--open] [--audio-base-url <url>]
  spokenlayer bakeoff-create <bakeoff.json> [--json]
  spokenlayer qwen3-lora-prepare <config.json> [--json]
  spokenlayer qwen3-lora-preflight <run-dir> [--json]
  spokenlayer list-jobs
  spokenlayer watch <job-id>
  spokenlayer migrate-data [--dry-run] [--json]
  spokenlayer live [--port 8890] [--profile <name>] [--allow-origin <origin>] [--policy whole|breathing|short-first|buffered] [--later-seconds 13.5] [--no-split-under-seconds 12] [--first-words 8] [--max-words 24] [--min-words 3] [--audio-format mp3|wav] [--pause-release-ms 60000] [--no-cache]
  spokenlayer live-bench [--corpus <file>] [--url http://127.0.0.1:8890] [--out <dir>] [--label <name>] [--warmup] [--audio-dir <dir>]

All persistent state is under SPOKENLAYER_DATA_DIR or ~/.spokenlayer. While ~/.spokenlayer is absent,
an existing ~/.narrationlayer is used in place. migrate-data copies ~/.narrationlayer, ~/.config/narrationlayer
and ~/.local/state/narrationlayer to their spokenlayer names, marks each copy, and never deletes the originals.
Every SPOKENLAYER_* variable falls back to its NARRATIONLAYER_* name.
The command also supports ` +
  "`--help`" +
  ` to show this message.
`;

function renderIdBanner(jobId: string): void {
  console.log(`Job ID: ${jobId}`);
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function flagValue(args: string[], flag: string): string | undefined {
  const eq = args.find((arg) => arg.startsWith(`${flag}=`));
  if (eq) return eq.slice(flag.length + 1);
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

async function cmdDoctor(json = false) {
  const payload = await getDoctorSummary();
  if (json) {
    printJson(payload);
    return;
  }
  console.log("SpokenLayer v1 (formerly NarrationLayer)");
  console.log(`Data directory: ${payload.data_dir}`);
  console.log(`Jobs directory: ${payload.jobs_dir}`);
  console.log(`Renderer env default: ${payload.default_renderer}`);
  console.log(`Profile files: ${payload.profiles.files.length}`);
  console.log(`Profiles: ${payload.profiles.profiles.length}`);
}

async function cmdCreateJob(
  jobFilePath?: string,
  json = false,
): Promise<string> {
  if (!jobFilePath) {
    throw new Error("create-job requires <job.json>");
  }

  const created = await createJobFromFile(jobFilePath);
  if (json) {
    printJson(created);
  } else {
    renderIdBanner(created.job_id);
    console.log(`Stored job manifest at: ${created.job_path}`);
    console.log(`Stored render manifest at: ${created.manifest_path}`);
  }
  return created.job_id;
}

async function cmdRender(jobId?: string, json = false) {
  if (!jobId) {
    throw new Error("render requires <job-id>");
  }
  const result = await renderJob(jobId, getDataDir());
  if (json) {
    printJson(result);
  } else {
    console.log(`Rendered job: ${jobId}`);
    console.log(`Status: ${result.status.status}`);
    console.log(`Manifest: ${result.manifest.job_id}`);
  }
  return result.manifest;
}

async function cmdStatus(jobId?: string) {
  if (!jobId) {
    throw new Error("status requires <job-id>");
  }
  const summary = await getStatusSummary(jobId);
  printJson({
    ...summary.status,
    done: summary.done,
    failed: summary.failed,
    manifest_exists: summary.manifest_exists,
    manifest: summary.manifest,
  });
}

async function cmdResult(jobId?: string) {
  if (!jobId) {
    throw new Error("result requires <job-id>");
  }
  printJson(await getJobResult(jobId));
}

async function cmdDashboard(
  jobId: string | undefined,
  open = false,
  audioBaseUrl?: string,
) {
  if (!jobId) {
    throw new Error("dashboard requires <job-id>");
  }
  const outputPath = await createDashboardDemo(jobId, undefined, {
    audioBaseUrl,
  });
  if (open) {
    spawn("open", [outputPath], {
      detached: true,
      stdio: "ignore",
    }).unref();
  }
  printJson({
    dashboard_path: outputPath,
    dashboard_url: pathToFileURL(outputPath).href,
  });
}

async function cmdBakeoffCreate(
  specFilePath: string | undefined,
  json = false,
) {
  if (!specFilePath) {
    throw new Error("bakeoff-create requires <bakeoff.json>");
  }
  const result = await createBakeoffJobsFromFile(specFilePath, getDataDir());
  if (json) {
    printJson(result);
    return;
  }
  console.log(`Bakeoff ID: ${result.bakeoff_id}`);
  for (const created of result.created_jobs) {
    console.log(`${created.candidate_id}: ${created.job_id}`);
  }
}

async function cmdQwen3LoraPrepare(
  configFilePath: string | undefined,
  json = false,
) {
  if (!configFilePath) {
    throw new Error("qwen3-lora-prepare requires <config.json>");
  }
  const result = await prepareQwen3LoraDatasetFromFile(configFilePath);
  if (json) {
    printJson(result);
    return;
  }
  console.log(`Qwen3 LoRA dataset: ${result.output_dir}`);
  console.log(`Train rows: ${result.train_count}`);
  console.log(`Eval rows: ${result.eval_count}`);
  console.log(`Skipped rows: ${result.skipped.length}`);
  console.log(`Train raw JSONL: ${result.train_raw_jsonl}`);
  console.log(`Eval raw JSONL: ${result.eval_raw_jsonl}`);
  console.log(`Env: ${result.env_path}`);
  console.log(`Prepare script: ${result.prepare_script_path}`);
  console.log(`Train script: ${result.train_script_path}`);
}

async function cmdQwen3LoraPreflight(runDir: string | undefined, json = false) {
  if (!runDir) {
    throw new Error("qwen3-lora-preflight requires <run-dir>");
  }
  const result = await preflightQwen3LoraRun({ run_dir: runDir });
  if (json) {
    printJson(result);
    return;
  }
  console.log(`Qwen3 LoRA preflight: ${result.ready ? "ready" : "blocked"}`);
  console.log(`Run directory: ${result.run_dir}`);
  console.log(`Train raw rows: ${result.counts.train_raw_rows}`);
  console.log(`Eval raw rows: ${result.counts.eval_raw_rows}`);
  console.log(`Missing audio rows: ${result.counts.missing_audio_rows}`);
  console.log(
    `Wrong sample-rate files: ${result.counts.sample_rate_mismatch_files}`,
  );
  console.log(
    `Unknown sample-rate files: ${result.counts.sample_rate_unknown_files}`,
  );
  for (const blocker of result.blockers) {
    console.log(`Blocker: ${blocker}`);
  }
  for (const warning of result.warnings) {
    console.log(`Warning: ${warning}`);
  }
}

async function cmdWatch(jobId?: string) {
  if (!jobId) {
    throw new Error("watch requires <job-id>");
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await getStatus(jobId);
    if (!status) {
      throw new Error(`Status not found for job: ${jobId}`);
    }
    console.log(
      `${status.status} (${status.progress.completed_segments}/${status.progress.total_segments})`,
    );
    if (status.status === "done" || status.status === "failed") {
      return;
    }
    await sleep(700);
  }
  throw new Error("watch timed out");
}

async function cmdListJobs() {
  printJson({ jobs: await listJobIds() });
}

async function cmdMigrateData(dryRun: boolean, json: boolean) {
  const results = await migrateHomeDirs({ dryRun });
  if (json) {
    printJson({ dry_run: dryRun, results });
    return;
  }
  for (const result of results) {
    console.log(`${result.kind}: ${result.outcome} (${result.from} -> ${result.to})`);
  }
}

export async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    console.log(HELP);
    return;
  }

  const payload = args[1];
  const json = hasFlag(args, "--json");
  const open = hasFlag(args, "--open");
  switch (command) {
    case "live": {
      const { resolveLiveConfig } = await import("./live/config.js");
      const { createLiveSynthesizer } = await import("./pipelines/live-speech.js");
      const { clonePcmSource } = await import("./live/pcm-read.js");
      const { createLiveServer } = await import("./live/server.js");
      const port = Number(flagValue(args, "--port") ?? 8890);
      const firstWords = Number(flagValue(args, "--first-words") ?? 8);
      const maxWords = Number(flagValue(args, "--max-words") ?? 24);
      const minWords = Number(flagValue(args, "--min-words") ?? 3);
      const policy = flagValue(args, "--policy") ?? "buffered";
      const laterWords = flagValue(args, "--later-words") === undefined ? undefined : Number(flagValue(args, "--later-words"));
      const laterSeconds = Number(flagValue(args, "--later-seconds") ?? (laterWords === undefined ? 13.5 : laterWords * 0.344));
      const noSplitUnderSeconds = Number(flagValue(args, "--no-split-under-seconds") ?? 12);
      const audioFormat = flagValue(args, "--audio-format") ?? "mp3";
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--port must be 1..65535");
      if (!Number.isInteger(firstWords) || firstWords < 1 || firstWords > 24) throw new Error("--first-words must be 1..24");
      if (!Number.isInteger(maxWords) || maxWords < 10 || maxWords > 24) throw new Error("--max-words must be 10..24");
      if (!Number.isInteger(minWords) || minWords < 1 || minWords > 3) throw new Error("--min-words must be 1..3");
      if (laterWords !== undefined && (!Number.isInteger(laterWords) || laterWords < 24 || laterWords > 240)) throw new Error("--later-words must be 24..240");
      if (policy !== "whole" && policy !== "breathing" && policy !== "short-first" && policy !== "buffered") throw new Error("Invalid live piece policy");
      if (audioFormat !== "wav" && audioFormat !== "mp3") throw new Error("--audio-format must be wav or mp3");
      if (!Number.isFinite(laterSeconds) || laterSeconds < 8 || laterSeconds > 90) throw new Error("--later-seconds must be 8..90");
      if (!Number.isFinite(noSplitUnderSeconds) || noSplitUnderSeconds < 0 || noSplitUnderSeconds > 60) throw new Error("--no-split-under-seconds must be 0..60");
      const pauseReleaseMs = Number(flagValue(args, "--pause-release-ms") ?? 60_000);
      if (!Number.isInteger(pauseReleaseMs) || pauseReleaseMs < 45_000 || pauseReleaseMs > 2_147_483_647) {
        throw new Error("Invalid PCM pause release interval");
      }
      const config = await resolveLiveConfig(flagValue(args, "--profile"));
      const cache = !hasFlag(args, "--no-cache");
      const synthesis = createLiveSynthesizer(config, cache, audioFormat);
      const originFlags = args.flatMap((arg, index) => arg === "--allow-origin" ? [args[index + 1] ?? ""]
        : arg.startsWith("--allow-origin=") ? [arg.slice("--allow-origin=".length)] : []);
      const origins = originFlags.length ? originFlags : readEnv("LIVE_ORIGINS")?.split(",").map(origin => origin.trim());
      const live = createLiveServer({ port, profile: config.profile, origins, plan: { ...config.params, policy, firstWords, maxWords, minWords, laterSeconds, noSplitUnderSeconds },
        pcm: { ...clonePcmSource(config), pauseReleaseMs }, synthesize: synthesis.render, cached: cache ? synthesis.cached : undefined,
        warmup: synthesis.warmup, health: synthesis.health });
      process.stdout.write(JSON.stringify({ url: `http://127.0.0.1:${live.server.port}`, profile: config.profile, policy, firstWords, maxWords, minWords, laterSeconds, noSplitUnderSeconds, audioFormat }) + "\n");
      const stopped = Promise.withResolvers<void>();
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        void live.stop().finally(() => stopped.resolve());
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await stopped.promise;
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      break;
    }
    case "live-bench": {
      const { runLiveBench } = await import("../scripts/live-bench.js");
      await runLiveBench({ corpus: flagValue(args, "--corpus"), url: flagValue(args, "--url"), out: flagValue(args, "--out"),
        label: flagValue(args, "--label"), warmup: hasFlag(args, "--warmup"), warmupOverlap: hasFlag(args, "--warmup-overlap"), audioDir: flagValue(args, "--audio-dir") });
      break;
    }
    case "check-take": {
      const sent = flagValue(args, "--sent");
      const words = flagValue(args, "--words");
      const voice = flagValue(args, "--voice");
      const ceiling = Number(flagValue(args, "--pitch-ceiling"));
      if (!payload || !sent || !words || !voice) throw new Error("check-take requires wav, sent, words, voice and pitch-ceiling");
      const setting = flagValue(args, "--word-check-setting") ?? "a";
      if (setting !== "a" && setting !== "b" && setting !== "c" && setting !== "d") throw new Error("word-check-setting must be a, b, c or d");
      const commonWords = setting === "b" || setting === "c"
        ? new Set((await readFile(flagValue(args, "--word-dictionary") ?? "/usr/share/dict/words", "utf8")).split(/\r?\n/).map(w => w.toLowerCase().replace(/[^a-z0-9]/g, ""))) : undefined;
      const pieces = flagValue(args, "--pieces");
      if (args.includes("--pieces") && !pieces) throw new Error("--pieces requires a directory");
      const verdict = await checkTake(payload, sent, words, voice, ceiling, { setting, commonWords }, pieces,
        { rejectFades: hasFlag(args, "--reject-fades") });
      printJson(verdict);
      if (!verdict.cutJoins.judged) console.error(`check-take: ${verdict.cutJoins.note}`);
      if (!verdict.pass) process.exitCode = 1;
      break;
    }
    case "doctor":
      await cmdDoctor(json);
      break;
    case "create-job":
      await cmdCreateJob(payload, json);
      break;
    case "render":
      await cmdRender(payload, json);
      break;
    case "status":
      await cmdStatus(payload);
      break;
    case "result":
      await cmdResult(payload);
      break;
    case "dashboard":
      await cmdDashboard(
        payload,
        open,
        flagValue(args, "--audio-base-url") ??
          readEnv("AUDIO_BASE_URL"),
      );
      break;
    case "bakeoff-create":
      await cmdBakeoffCreate(payload, json);
      break;
    case "qwen3-lora-prepare":
      await cmdQwen3LoraPrepare(payload, json);
      break;
    case "qwen3-lora-preflight":
      await cmdQwen3LoraPreflight(payload, json);
      break;
    case "watch":
      await cmdWatch(payload);
      break;
    case "list-jobs":
      await cmdListJobs();
      break;
    case "migrate-data":
      await cmdMigrateData(hasFlag(args, "--dry-run"), json);
      break;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = process.argv[2] === "check-take" ? 2 : 1;
  });
}
