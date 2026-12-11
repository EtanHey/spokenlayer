import { mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { availableParallelism, loadavg } from "node:os";
import { resolveHomeDir } from "../src/home-dirs.js";
import { isLiveDurationPlausible } from "../src/pipelines/live-speech.js";

export const LIVE_BENCH_CORPUS = [
  { name: "selection", text: "The selected text is ready to read.", format: "plain" },
  { name: "reply", text: "The first useful result should arrive quickly, while the rest of the answer is prepared in order. Small opening pieces reduce the time spent waiting for the first sound.\n\nEach later piece can contain more words, giving the next synthesis time to finish while the current audio plays. The client keeps the planned breathing pauses between those pieces.\n\nPressing Stop should discard everything that has not started. Reading the same answer again should reuse the cached audio, without another trip through the voice model.", format: "plain" },
  { name: "numbers", text: "Review items 3-5 at 09:46 on December 8, 2026. The next window runs from 2:30 pm to 4 pm, with a target of 20-30 percent.", format: "plain" },
  { name: "markdown", text: "## A quick update\nThe **first change** is ready, and [the report](https://example.com/report) explains the result.\n```ts\nconsole.log('do not speak this code');\n```\n- Review the remaining two items.\n- Keep the pause after each sentence.", format: "markdown" },
  { name: "long-clause", text: "A longer opening without punctuation gives the planner an opportunity to make a short first piece before preparing larger pieces for continuous playback across the rest of this sentence. The final piece closes the answer.", format: "plain" },
] satisfies { name: string; text: string; format: "plain" | "markdown" }[];

function parseCorpus(value: unknown) {
  if (!Array.isArray(value) || value.length === 0) throw new Error("Corpus must be a nonempty array");
  return value.map((entry: unknown, index) => {
    if (typeof entry === "string") return { name: `text-${index}`, text: entry, format: "plain" as const };
    if (entry === null || typeof entry !== "object" || !("text" in entry) || typeof entry.text !== "string" ||
        !("format" in entry) || (entry.format !== "plain" && entry.format !== "markdown")) throw new Error("Invalid corpus entry");
    return { name: "name" in entry && typeof entry.name === "string" ? entry.name : `text-${index}`, text: entry.text, format: entry.format };
  });
}

function parsePlan(value: unknown) {
  if (value === null || typeof value !== "object" || !("id" in value) || typeof value.id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(value.id) || !("pieces" in value) || !Array.isArray(value.pieces) || !value.pieces.length) throw new Error("Invalid speak response");
  const pieces = value.pieces.map((piece: unknown, index) => {
    if (piece === null || typeof piece !== "object" || !("index" in piece) || piece.index !== index ||
        !("text" in piece) || typeof piece.text !== "string" || !("padAfterSeconds" in piece) ||
        typeof piece.padAfterSeconds !== "number" || !Number.isFinite(piece.padAfterSeconds) || piece.padAfterSeconds < 0) throw new Error("Invalid piece response");
    return { index, text: piece.text, padAfterSeconds: piece.padAfterSeconds };
  });
  return { id: value.id, pieces };
}

export function playbackGaps(pieces: { readyMs: number; durationSeconds: number; padAfterSeconds: number; failed?: boolean }[]) {
  let available: number | undefined;
  return pieces.map(piece => {
    if (piece.failed) return { startMs: null, gapMs: 0 };
    const gapMs = available === undefined ? 0 : Math.max(0, piece.readyMs - available);
    const startMs = Math.max(available ?? piece.readyMs, piece.readyMs);
    available = startMs + 1000 * (piece.durationSeconds + piece.padAfterSeconds);
    return { startMs, gapMs };
  });
}

export async function runLiveBench(options: { url?: string; corpus?: string; out?: string; label?: string; warmup?: boolean; warmupOverlap?: boolean; audioDir?: string }) {
  const loadStart = loadavg();
  const url = new URL(options.url ?? "http://127.0.0.1:8890");
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("live-bench requires a loopback server origin");
  }
  const endpoint = (pathname: string) => new URL(pathname, url);
  const call = async (pathname: string, init?: RequestInit) => {
    const response = await fetch(endpoint(pathname), { ...init, headers: { ...init?.headers, "X-SpokenLayer-Client": "live-bench" }, signal: AbortSignal.timeout(240_000) });
    if (!response.ok) throw new Error(`live-bench ${pathname}: HTTP ${response.status}`);
    return response;
  };
  const health = await (await call("/v1/health")).json();
  const initialWarm = health !== null && typeof health === "object" && "warm" in health && health.warm === true;
  let warmupMs = 0;
  const warm = async () => {
    const start = performance.now();
    await (await call("/v1/warmup", { method: "POST" })).arrayBuffer();
    warmupMs = performance.now() - start;
  };
  if (options.warmup) await warm();
  const overlap = options.warmupOverlap ? warm() : undefined;
  const corpus = options.corpus ? parseCorpus(JSON.parse(await readFile(options.corpus, "utf8"))) : LIVE_BENCH_CORPUS;
  const cases = [];
  if (options.audioDir) await mkdir(options.audioDir, { recursive: true });
  for (const [caseIndex, entry] of corpus.entries()) {
    const started = performance.now();
    const plan = parsePlan(await (await call("/v1/speak", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: entry.text, format: entry.format }) })).json());
    try {
      const pieces = await Promise.all(plan.pieces.map(async piece => {
        const response = await fetch(endpoint(`/v1/speak/${plan.id}/piece/${piece.index}`), { headers: { "X-SpokenLayer-Client": "live-bench" }, signal: AbortSignal.timeout(240_000) });
        if (response.status === 422) {
          const failure: unknown = await response.json();
          if (failure === null || typeof failure !== "object" || !("skip" in failure) || failure.skip !== true) throw new Error("Invalid skip response");
          return { ...piece, readyMs: performance.now() - started, contentType: "application/json", synthesisMs: 0,
            processingMs: 0, durationSeconds: 0, bytes: 0, cached: false, durationPlausible: false, failed: true };
        }
        if (!response.ok) throw new Error(`Piece HTTP ${response.status}`);
        const audio = new Uint8Array(await response.arrayBuffer());
        const readyMs = performance.now() - started;
        const headerNumber = (name: string) => {
          const header = response.headers.get(name);
          const value = header === null ? NaN : Number(header);
          if (!Number.isFinite(value) || value < 0) throw new Error(`Missing or invalid ${name}`);
          return value;
        };
        const durationSeconds = headerNumber("X-SpokenLayer-Duration-Seconds");
        const contentType = response.headers.get("Content-Type");
        if (contentType !== "audio/wav" && contentType !== "audio/mpeg") throw new Error("Unexpected live audio format");
        if (options.audioDir) await writeFile(path.join(options.audioDir, `case-${caseIndex}-piece-${piece.index}.${contentType === "audio/mpeg" ? "mp3" : "wav"}`), audio);
        return { ...piece, readyMs, contentType, synthesisMs: headerNumber("X-SpokenLayer-Synthesis-Ms"), processingMs: headerNumber("X-SpokenLayer-Processing-Ms"),
          durationSeconds, bytes: audio.length, cached: response.headers.get("X-SpokenLayer-Cache") === "hit",
          durationPlausible: isLiveDurationPlausible(piece.text, durationSeconds), failed: false };
      }));
      const gaps = playbackGaps(pieces);
      const firstPlayed = pieces.find(piece => !piece.failed);
      const events = await (await call(`/v1/speak/${plan.id}/events`)).text();
      const readyEvents = [...events.matchAll(/^event: piece-ready$/gm)].length;
      const failedEvents = [...events.matchAll(/^event: piece-failed$/gm)].length;
      if (readyEvents + failedEvents !== pieces.length || !events.includes("event: done\n")) throw new Error("Incomplete live progress events");
      cases.push({ name: entry.name, ttfsMs: firstPlayed?.readyMs ?? null, progress: { readyEvents, failedEvents, done: true }, pieces: pieces.map((piece, index) => ({ ...piece, ...gaps[index] })) });
      process.stderr.write(JSON.stringify({ case: entry.name, ttfsMs: firstPlayed?.readyMs ?? null, pieces: pieces.length,
        totalGapMs: gaps.reduce((sum, piece) => sum + piece.gapMs, 0) }) + "\n");
    } finally { await (await call(`/v1/speak/${plan.id}`, { method: "DELETE" })).arrayBuffer(); }
  }
  await overlap;
  const ttfs = cases.flatMap(entry => entry.ttfsMs === null ? [] : [entry.ttfsMs]).sort((a, b) => a - b);
  if (!ttfs.length) throw new Error("All live pieces failed");
  const gaps = cases.flatMap(entry => entry.pieces.map(piece => piece.gapMs));
  const report = { label: options.label ?? "run", timestamp: new Date().toISOString(), initialDaemonState: initialWarm ? "resident" : "cold",
    prewarmed: !!options.warmup, warmupOverlap: !!options.warmupOverlap, warmupMs, health, corpus, cases,
    environment: { bun: Bun.version, platform: process.platform, arch: process.arch, cpus: availableParallelism(), loadStart, loadEnd: loadavg() },
    summary: { ttfsP50Ms: ttfs[Math.floor(ttfs.length / 2)], ttfsMaxMs: ttfs.at(-1),
      totalGapMs: gaps.reduce((sum, n) => sum + n, 0), worstGapMs: Math.max(0, ...gaps),
      implausiblePieces: cases.flatMap(entry => entry.pieces).filter(piece => !piece.durationPlausible).length,
      pieces: cases.flatMap(entry => entry.pieces).length,
      cacheHits: cases.flatMap(entry => entry.pieces).filter(piece => piece.cached).length,
      failedPieces: cases.flatMap(entry => entry.pieces).filter(piece => piece.failed).length, httpErrors: 0 } };
  const out = path.resolve(options.out ?? path.join(resolveHomeDir("data"), "live-bench"));
  await mkdir(out, { recursive: true });
  const label = report.label.replace(/[^a-zA-Z0-9_-]/g, "-");
  const file = `${label}-${report.timestamp.replace(/[:.]/g, "-")}`;
  await writeFile(path.join(out, `${file}.json`), JSON.stringify(report, null, 2) + "\n");
  const s = report.summary;
  const row = `| ${report.label.replace(/\|/g, "/")} | ${report.initialDaemonState}${report.warmupOverlap ? "; warmup concurrent" : report.prewarmed ? "; prewarmed" : "; no warmup"} | ${(s.ttfsP50Ms / 1000).toFixed(3)} | ${(s.ttfsMaxMs! / 1000).toFixed(3)} | ${(s.totalGapMs / 1000).toFixed(3)} | ${(s.worstGapMs / 1000).toFixed(3)} | ${s.implausiblePieces} |\n`;
  await writeFile(path.join(out, `${file}.md`), row);
  const table = path.join(out, "TABLE.md");
  if (!(await Bun.file(table).exists())) await writeFile(table, "# Silent live speech hill-climb\n\nTTFS = speak request to first piece bytes complete; playback is simulated from measured WAV durations and pads. No speaker output or word/voice quality judgment. Cache hits are recorded per piece.\n\n| Rung | Daemon state | TTFS p50 s | TTFS max s | Total gap s | Worst gap s | Implausible pieces |\n|---|---|---:|---:|---:|---:|---:|\n");
  await appendFile(table, row);
  process.stdout.write(JSON.stringify({ report: path.join(out, `${file}.json`), summary: report.summary }) + "\n");
  return report;
}
