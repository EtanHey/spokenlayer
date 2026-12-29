import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnChecked } from "./support/spawn.js";
import { trimAudioSilence } from "../src/audio.js";

import { renderSegment } from "../src/pipelines/job-render/index.js";
import { normalizeWordTimingsForScript } from "../src/word-timing-repair.js";
import { parseNarrationJob } from "../src/schema.js";
import { createJobFromPayload, getJobResult, getStatusSummary, renderJob } from "../src/service.js";
import { createBakeoffJobsFromFile } from "../src/bakeoff.js";
import { listJobIds } from "../src/service.js";
import { renderSegment as renderExternal } from "../src/renderers/external-command.js";
import { parseProfilesYaml, qwenConfigFromProfile } from "../src/profiles.js";

const temporaryDirs: string[] = [];
async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), "job-render-"));
  temporaryDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of temporaryDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("tail trim preserves the final tone after an internal pause", async () => {
  const dir = await scratch();
  const raw = join(dir, "raw.wav");
  const out = join(dir, "trimmed.mp3");
  const tone = "aevalsrc=if(lt(t,4),sin(2*PI*220*t),between(t,4.5,4.9)*sin(2*PI*880*t)):d=5";
  expect(spawnChecked(["ffmpeg", "-f", "lavfi", "-i", tone.replaceAll(",", "\\,"), raw], { timeout: 4000 }).exitCode).toBe(0);
  await trimAudioSilence(raw, out);
  const samples = spawnChecked(["ffmpeg", "-i", out, "-ss", "4.6", "-t", "0.2", "-f", "s16le", "-"], { timeout: 4000 });
  expect(samples.exitCode).toBe(0);
  expect(new Int16Array(samples.stdout.buffer, samples.stdout.byteOffset, samples.stdout.length / 2)
    .some(value => value > 1000)).toBe(true);
});


test("trimmed timings come from the delivered audio", async () => {
  const dir = await scratch();
  const result = await renderSegment("one", { title: "One", script: "Hello" }, {
    dataDir: dir, artifactsDir: dir,
    fetch: async () => Response.json({
      audio_b64: btoa("raw"),
      words: [{ word: "Hello", start: 1, end: 1.4 }],
    }),
  }, {
    auth_token: "fixture", reference_clip: join(dir, "fixture.wav"), reference_text: "Sample",
    trim_silence: true, repair_word_timings: true,
    audio_postprocessor: async ({ outputPath }) => writeFile(outputPath, "trimmed"),
    audio_duration_probe: async () => 0.6,
    word_timing_provider: async ({ audioPath }) => {
      expect(await readFile(audioPath, "utf8")).toBe("trimmed");
      return [{ index: 0, word: "Hello", start: 0.12, end: 0.52 }];
    },
  });
  const { words } = await Bun.file(result.words_path).json();
  expect(words[0].start).toBe(0.12);
});


test("mixed script repair retains non-Latin words", () => {
  const words = ["Hello", "שלום", "world"].map((word, index) => ({ word, index, start: index, end: index + 1 }));
  expect(normalizeWordTimingsForScript("Hello שלום world", words, 3).words).toEqual(words);
});


test("duplicate segment IDs fail before artifact paths collide", () => {
  expect(() => parseNarrationJob({ voice_profile: "sample", segments: [
    { id: "segment-2", title: "First", script: "One" },
    { title: "Second", script: "Two" },
  ] })).toThrow("Duplicate segment");
});


function createSample(dir: string, script = "First") {
  return createJobFromPayload({
    job_id: "sample", renderer: "external-command", voice_profile: "sample",
    segments: [{ title: "Intro", script }],
  }, dir);
}

function externalRender(
  dir: string,
  probe = async () => 1,
  code = 'require("node:fs").writeFileSync(process.argv[1], "audio")',
  jobId = "sample",
) {
  return renderJob(jobId, dir, { qwen: {}, external: {
    command: process.execPath, args: ["-e", code, "{output_path}"], audio_duration_probe: probe,
  } });
}

async function holdRender(dir: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const result = externalRender(dir, async () => {
    entered.resolve();
    await release.promise;
    return 1;
  });
  await Promise.race([entered.promise, result.then(() => { throw new Error("missed gate"); })]);
  return { result, release: release.resolve };
}

test("replacement job stays queued when an earlier render finishes", async () => {
  const dir = await scratch();
  await createSample(dir);
  const held = await holdRender(dir);
  try {
    await createSample(dir, "Second");
  } finally {
    held.release();
  }
  const outcome = await held.result.catch((error: Error) => error);
  const state = await getStatusSummary("sample", dir);
  expect(state.status.status).toBe("queued");
  expect(state.done || state.failed).toBe(false);
  expect(state.manifest?.segments[0].script).toBe("Second");
  expect(outcome).toBeInstanceOf(Error);
});

test.each(["sample", "alias"])("result reads through %s wait for the manifest of the replacement job", async (lookup) => {
  const dir = await scratch();
  const { job_path } = await createSample(dir);
  const readDir = lookup === "sample" ? dir : join(await scratch(), "alias");
  if (readDir !== dir) await symlink(dir, readDir, "dir");
  const swapped = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const move = fs.rename;
  const gate = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await move(from, to);
    if (to === job_path) {
      swapped.resolve();
      await release.promise;
    }
  });
  const replacement = createSample(dir, "Second");
  try {
    await Promise.race([swapped.promise, replacement.then(() => { throw new Error("missed job rename"); })]);
    const read = getJobResult("sample", readDir);
    await Promise.race([read, Bun.sleep(100)]);
    release.resolve();
    const { job, manifest } = await read;
    expect(job.segments[0].script).toBe("Second");
    expect(manifest.segments[0].script).toBe(job.segments[0].script);
  } finally {
    release.resolve();
    gate.mockRestore();
    await replacement;
  }
});

test("render refusals distinguish a replacement from an ordinary duplicate", async () => {
  const dir = await scratch();
  await createSample(dir);
  const held = await holdRender(dir);
  try {
    await expect(externalRender(dir)).rejects.toThrow(/^Job already rendering: sample$/);
    await createSample(dir);
    expect((await getStatusSummary("sample", dir)).status.status).toBe("queued");
    await expect(externalRender(dir)).rejects.toThrow(/^Replaced render is still stopping for job sample\. Try again\.$/);
  } finally {
    held.release();
    await expect(held.result).rejects.toThrow("Job replaced during rendering: sample");
  }
  expect((await externalRender(dir)).status.status).toBe("done");
});

test("render exclusion follows the job folder when names differ in case", async () => {
  const dir = await scratch();
  await createSample(dir);
  const shared = await Bun.file(join(dir, "jobs", "SAMPLE", "job.json")).exists();
  if (!shared) {
    await createJobFromPayload({
      job_id: "SAMPLE", renderer: "external-command", voice_profile: "sample",
      segments: [{ title: "Other", script: "Independent" }],
    }, dir);
  }
  const held = await holdRender(dir);
  let probes = 0;
  try {
    await expect(externalRender(dir)).rejects.toThrow("Job already rendering: sample");
    const other = externalRender(dir, async () => ++probes, undefined, "SAMPLE");
    if (shared) {
      await expect(other).rejects.toThrow("Job already rendering: SAMPLE");
      expect(probes).toBe(0);
    } else {
      expect((await other).manifest.segments[0].script).toBe("Independent");
      expect(probes).toBe(1);
    }
  } finally {
    held.release();
    await held.result;
  }
});

test("another path to the same job folder cannot start a duplicate render", async () => {
  const dir = await scratch();
  const alias = join(await scratch(), "alias");
  await symlink(dir, alias, "dir");
  await createSample(dir);
  const held = await holdRender(dir);
  try {
    await expect(externalRender(alias)).rejects.toThrow("Job already rendering: sample");
  } finally {
    held.release();
    await held.result;
  }
});

test("rerender clears terminal markers and previous results", async () => {
  const dir = await scratch();
  await createSample(dir);
  await externalRender(dir);
  const held = await holdRender(dir);
  try {
    const state = await getStatusSummary("sample", dir);
    expect(state.status.status).toBe("rendering");
    expect(state.done || state.failed).toBe(false);
    expect(state.manifest?.segments).toEqual([]);
  } finally {
    held.release();
    await held.result;
  }
});


test("only a successful rerender retires finished external takes and their sidecars", async () => {
  const dir = await scratch();
  await createSample(dir);
  const first = (await externalRender(dir)).manifest.segments[0];
  const root = dirname(first.audio_path);
  const previous = (await externalRender(dir)).manifest.segments[0];
  const take = dirname(previous.audio_path);
  expect(basename(take)).toMatch(/^take-[a-zA-Z0-9]{6}$/);
  await writeFile(join(take, "sidecar"), "previous");
  await expect(externalRender(dir, undefined, "process.exit(1)")).rejects.toThrow("exited 1");
  expect(await readFile(previous.audio_path, "utf8")).toBe("audio");
  const failed = (await readdir(root)).find(name => name.startsWith("take-") && name !== basename(take));
  expect(failed).toBeDefined();

  await cp(take, join(root, "take-backup"), { recursive: true });
  await mkdir(join(root, "take-ABC123"));
  await writeFile(join(root, "take-ABC123", "keep"), "unrelated");
  await symlink(take, join(root, "take-DEF456"));
  const held = await holdRender(dir);
  try {
    expect(await readFile(join(take, "sidecar"), "utf8")).toBe("previous");
  } finally {
    held.release();
    await held.result;
  }
  const current = (await getStatusSummary("sample", dir)).manifest!.segments[0];
  expect(await readFile(current.audio_path, "utf8")).toBe("audio");
  expect(await Bun.file(current.words_path).exists()).toBe(true);
  expect(await readFile(first.audio_path, "utf8")).toBe("audio");
  expect(await readFile(join(root, "take-ABC123", "keep"), "utf8")).toBe("unrelated");
  const entries = await readdir(root);
  expect(entries).toContain("take-DEF456");
  expect(entries).not.toContain(basename(take));
  expect(entries).not.toContain(failed!);
  expect(entries).toContain("take-backup");
  expect(await readFile(join(root, "take-backup", "sidecar"), "utf8")).toBe("previous");
});

test("a take copied over a partial result before finish stays unowned", async () => {
  const dir = await scratch();
  await createJobFromPayload({
    job_id: "sample", renderer: "external-command", voice_profile: "sample",
    segments: [{ title: "First", script: "One" }, { title: "Second", script: "Two" }],
  }, dir);
  await externalRender(dir);
  let probes = 0;
  let take = "";
  await externalRender(dir, async () => {
    if (++probes === 2) {
      const { manifest } = await getStatusSummary("sample", dir);
      take = dirname(manifest!.segments[0].audio_path);
      const original = join(dir, "original");
      await rename(take, original);
      await cp(original, take, { recursive: true });
      await writeFile(join(take, "keep"), "personal copy");
    }
    return 1;
  });
  const marked = await Bun.file(join(take, ".spokenlayer-take-finished")).exists();
  await externalRender(dir);
  const copy = await readFile(join(take, "keep"), "utf8").catch(() => null);
  expect({ marked, copy }).toEqual({ marked: false, copy: "personal copy" });
});

test("a legacy finish marker may already name the inode of a personal copy", async () => {
  const dir = await scratch();
  await createSample(dir);
  const first = (await externalRender(dir)).manifest.segments[0];
  const copy = join(dirname(first.audio_path), "take-copy01");
  await mkdir(copy);
  await writeFile(join(copy, "keep"), "personal copy");
  await writeFile(join(copy, ".spokenlayer-take-finished"), String((await lstat(copy, { bigint: true })).ino));
  await externalRender(dir);
  expect(await Bun.file(join(copy, "keep")).exists()).toBe(true);
});

test("segment case variants keep separate audio and words on first render and rerender", async () => {
  const dir = await scratch();
  const segments = [
    { id: "Intro", title: "First", script: "alpha" },
    { id: "intro", title: "Second", script: "beta" },
    { id: "INTRO", title: "Third", script: "gamma" },
  ];
  await createJobFromPayload({ job_id: "sample", renderer: "fake", voice_profile: "sample", segments }, dir);
  for (let attempt = 0; attempt < 2; attempt++) {
    await renderJob("sample", dir, { qwen: {}, external: {} });
    const { manifest } = await getJobResult("sample", dir);
    const words = await Promise.all(manifest.segments.map(async (part) => {
      const file = await Bun.file(part.words_path).json();
      return [part.id, file.segment_id, file.words[0].word];
    }));
    expect(words).toEqual(segments.map(({ id, script }) => [id, id, script]));
    const audio = await Promise.all(manifest.segments.map(part => lstat(part.audio_path, { bigint: true })));
    expect(new Set(audio.map(file => file.ino)).size).toBe(segments.length);
  }
});

test("an existing job with two names for one segment folder keeps unrelated files", async () => {
  const dir = await scratch();
  const { job_path } = await createJobFromPayload({
    job_id: "sample", renderer: "fake", voice_profile: "sample",
    segments: [{ id: "first", title: "First", script: "alpha" }, { id: "other", title: "Second", script: "beta" }],
  }, dir);
  const root = join(dirname(job_path), "artifacts");
  const first = join(root, "segments", "first");
  await mkdir(first, { recursive: true });
  await symlink(first, join(root, "segments", "other"), "dir");
  const saved = join(root, "variant-2", "segments", "other");
  await mkdir(saved, { recursive: true });
  await writeFile(join(saved, "words.json"), "keep");
  const { manifest } = await renderJob("sample", dir, { qwen: {}, external: {} });
  expect((await Bun.file(manifest.segments[0].words_path).json()).segment_id).toBe("first");
  expect((await Bun.file(manifest.segments[1].words_path).json()).segment_id).toBe("other");
  expect(await readFile(join(saved, "words.json"), "utf8")).toBe("keep");
});

test("bakeoff rejects normalized collisions before creating jobs", async () => {
  const dir = await scratch();
  const spec = join(dir, "spec.json");
  await writeFile(spec, JSON.stringify({
    candidates: [{ id: "Host A", voice_profile: "first" }, { id: "host-a", voice_profile: "second" }],
    segments: [{ title: "Intro", script: "Hello" }],
  }));
  await expect(createBakeoffJobsFromFile(spec, dir)).rejects.toThrow("Duplicate candidate");
  expect(await listJobIds(dir)).toEqual([]);
});

test("no output cannot reuse an earlier recording", async () => {
  const dir = await scratch();
  await createSample(dir);
  await externalRender(dir);
  await createSample(dir, "Second");
  await expect(externalRender(dir, undefined, "process.exit(0)")).rejects.toThrow("did not create expected audio");
});


test.each(["external-command", "fake"])("a late writer after timeout cannot change a successful %s retry", async (renderer) => {
  const dir = await scratch();
  const release = join(dir, "release");
  const finished = join(dir, "finished");
  await createSample(dir);
  // The runner's child keeps its pipes and waits until the replacement is published.
  const attempt = renderJob("sample", dir, { qwen: {}, external: {
    command: "/bin/sh", output_ext: "mp3", timeout_ms: 250,
    args: ["-c", `
      (
        n=0
        while [ ! -f "$2" ]; do
          n=$((n + 1))
          [ "$n" -lt 150 ] || exit 1
          sleep 0.02
        done
        printf stale > "$1" && printf finished > "$3"
      ) &
      exec sleep 3
    `, "runner", "{output_path}", release, finished],
  } });
  try {
    await expect(attempt).rejects.toThrow("timed out");
    await createJobFromPayload({
      job_id: "sample", renderer, voice_profile: "sample", segments: [{ title: "Intro", script: "Second" }],
    }, dir);
    await renderJob("sample", dir, { qwen: {}, external: {
      command: process.execPath, output_ext: "mp3", audio_duration_probe: async () => 1,
      args: ["-e", 'require("node:fs").writeFileSync(process.argv[1], "current")', "{output_path}"],
    } });
  } finally {
    await writeFile(release, "go");
  }
  const deadline = performance.now() + 1500;
  while (!await Bun.file(finished).exists() && performance.now() < deadline) await Bun.sleep(10);
  expect(await readFile(finished, "utf8")).toBe("finished");
  const state = await getStatusSummary("sample", dir);
  expect(state.done).toBe(true);
  const segment = state.manifest!.segments[0];
  expect(segment.script).toBe("Second");
  expect(await readFile(segment.audio_path, "utf8")).toBe(renderer === "fake" ? "placeholder fake narration audio" : "current");
});

test("timeout bounds a renderer that ignores SIGTERM", async () => {
  const dir = await scratch();
  const started = join(dir, "started");
  const before = performance.now();
  await expect(renderExternal("one", { id: "one", title: "One", script: "Hello" },
    { dataDir: dir, artifactsDir: dir }, {
      command: process.execPath, timeout_ms: 400,
      args: ["-e", `
        process.on("SIGTERM", () => {});
        require("node:fs").writeFileSync(process.argv[1], "ready");
        setTimeout(() => process.exit(0), 2200);
      `, started],
    })).rejects.toThrow("timed out");
  expect(await readFile(started, "utf8")).toBe("ready");
  expect(performance.now() - before).toBeLessThan(1600);
});

test("fractional word limit makes progress", () => {
  const child = spawnChecked([process.execPath, "-e", `
    import { utterancesV1 } from "./src/plan/index.ts";
    console.log(utterancesV1("Hello", { pause_strategy: "punctuation", max_utterance_words: 0.5 })[0].text);
  `], { timeout: 2000 });
  expect(child.stdout.toString().trim()).toBe("Hello");
});


test("quoted hashes survive profile comments", () => {
  for (const quote of ['"', "'"]) {
    const [profile] = parseProfilesYaml(`profiles:
  - id: sample
    renderer: voicelayer-qwen3
    render:
      reference_text: ${quote}Fix #42 today${quote} # comment
      model: basic # comment
`);
    expect(qwenConfigFromProfile(profile)).toMatchObject({ reference_text: "Fix #42 today", model: "basic" });
  }
});
