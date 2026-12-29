import { expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeForSpeech } from "../src/text-normalize.js";

import { buildMonoS16WavArgs, buildLoudnessNormalizeArgs, computeLoudnessGainDb } from "../src/audio/ffmpeg-args.js";
import { clearTakeCacheReceipt, hashReferenceClip, computeContentHashKey, writeTakeCacheReceipt, type CacheKeyParams } from "../src/pipelines/local-tts/take-cache.js";
import { splitForBreathing } from "../src/plan/breathing.js";
import { spawnChecked } from "./compat/harness.js";

test("runner defaults and injected speech preparation preserve the authored input", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-speech-seam-"));
  try {
    const reference = path.join(dir, "reference.wav");
    const token = path.join(dir, "token");
    const cache = path.join(dir, "cache");
    mkdirSync(cache);
    writeFileSync(reference, "reference");
    writeFileSync(token, "token");
    const input = "Check pgid and surface.select.split.";
    const custom = "Custom engine words";
    for (const spokenText of [normalizeForSpeech(input), custom]) {
      const key = computeContentHashKey({ spokenText, referenceAudioSha256: await hashReferenceClip(reference), referenceText: "reference transcript", params: {} });
      writeFileSync(path.join(cache, `${key}.wav`), "frozen-wave");
    }
    const runner = path.resolve(import.meta.dir, "..", "bin", "local-tts-runner.ts");
    const wrapper = path.join(dir, "wrapper.ts");
    writeFileSync(wrapper, `import { main } from ${JSON.stringify(runner)};\nawait main((displayText) => ({ displayText, synthInput: ${JSON.stringify(custom)} }));\n`);
    for (const [entry, expected] of [[runner, normalizeForSpeech(input)], [wrapper, custom]]) {
      const output = path.join(dir, path.basename(entry) + ".wav");
      const result = spawnChecked(["bun", entry, "--text", input, "--output", output, "--reference", reference, "--reference-text", "reference transcript", "--auth-token-file", token, "--cache-dir", cache], { timeout: 20_000 });
      expect(result.exitCode).toBe(0);
      expect(result.stderr.toString()).toContain("cache HIT");
      expect(readFileSync(`${output}.spoken.txt`, "utf8")).toBe(expected);
      expect(input).toBe("Check pgid and surface.select.split.");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("synth provenance is committed only after the selected WAV is validated", () => {
  const runnerSource = readFileSync(
    path.resolve(import.meta.dir, "..", "src", "pipelines", "local-tts", "index.ts"),
    "utf8",
  );
  const sidecarWrite = "await writeFile(`${output}.spoken.txt`, spokenText, \"utf8\")";
  const writeIndexes = [
    ...runnerSource.matchAll(
      new RegExp(sidecarWrite.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
    ),
  ].map((match) => match.index);
  const cacheHitValidation = runnerSource.indexOf("if (!hitInfo || hitInfo.size === 0)");
  const cacheHitReceipt = runnerSource.indexOf(
    "await writeTakeCacheReceipt(output, cacheKey",
    cacheHitValidation,
  );
  const synthesizedValidation = runnerSource.indexOf("if (!info || info.size === 0)");
  const synthesizedReceipt = runnerSource.indexOf(
    "await writeTakeCacheReceipt(output, cacheKey",
    synthesizedValidation,
  );

  expect(writeIndexes).toHaveLength(2);
  expect(cacheHitValidation).toBeGreaterThanOrEqual(0);
  expect(synthesizedValidation).toBeGreaterThanOrEqual(0);
  expect(writeIndexes[0]).toBeGreaterThan(cacheHitValidation);
  expect(writeIndexes[0]).toBeLessThan(cacheHitReceipt);
  expect(writeIndexes[1]).toBeGreaterThan(synthesizedValidation);
  expect(writeIndexes[1]).toBeLessThan(synthesizedReceipt);
});

test("take cache receipts replace stale state atomically and can be cleared", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-cache-receipt-"));
  const output = path.join(dataDir, "take.wav");
  const receiptPath = `${output}.cache.json`;
  const cacheKey = "a".repeat(64);
  writeFileSync(receiptPath, '{"version":0,"cacheKey":"stale"}\n');

  try {
    // A reader holding the old inode must never see an in-place rewrite.
    const previous = path.join(dataDir, "previous.json");
    linkSync(receiptPath, previous);
    await writeTakeCacheReceipt(output, cacheKey, { cacheEnabled: false });
    expect(readFileSync(previous, "utf8")).toBe('{"version":0,"cacheKey":"stale"}\n');
    expect(await Bun.file(receiptPath).json()).toEqual({
      version: 1,
      cacheKey,
      cacheEnabled: false,
    });
    expect(existsSync(`${receiptPath}.tmp-${process.pid}`)).toBe(false);

    await clearTakeCacheReceipt(output);
    expect(existsSync(receiptPath)).toBe(false);
    await clearTakeCacheReceipt(output);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("take cache receipts reject unsafe cache keys", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-cache-receipt-"));
  try {
    await expect(
      writeTakeCacheReceipt(path.join(dataDir, "take.wav"), "../not-a-hash", {
        cacheEnabled: true,
      }),
    ).rejects.toThrow("invalid cache key");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a failed runner attempt clears the previous take receipt", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-cache-receipt-"));
  const output = path.join(dataDir, "take.wav");
  const receiptPath = `${output}.cache.json`;
  writeFileSync(receiptPath, '{"version":1,"cacheKey":"stale","cacheEnabled":true}\n');

  try {
    const result = spawnChecked([
        "bun",
        "bin/local-tts-runner.ts",
        "--text",
        "hello",
        "--output",
        output,
        "--reference",
        path.join(dataDir, "missing.wav"),
      ], {
      cwd: path.resolve(import.meta.dir, ".."),
      timeout: 20_000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("reference clip not found");
    expect(existsSync(receiptPath)).toBe(false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30000);

test("a cache hit binds the selected frozen take to its cache key", async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-cache-receipt-"));
  const output = path.join(dataDir, "take.wav");
  const reference = path.join(dataDir, "reference.wav");
  const token = path.join(dataDir, "fixture-auth");
  const cacheDir = path.join(dataDir, "cache");
  mkdirSync(cacheDir);
  writeFileSync(reference, "reference");
  writeFileSync(token, "test-token");
  const cacheKey = computeContentHashKey({
    spokenText: "hello",
    referenceAudioSha256: await hashReferenceClip(reference),
    referenceText: "reference transcript",
    params: {},
  });
  const cachedTake = path.join(cacheDir, `${cacheKey}.wav`);
  writeFileSync(cachedTake, "frozen-wave");

  try {
    const run = () => spawnChecked([
        "bun",
        "bin/local-tts-runner.ts",
        "--text",
        "hello",
        "--output",
        output,
        "--reference",
        reference,
        "--reference-text",
        "reference transcript",
        "--auth-token-file",
        token,
        "--cache-dir",
        cacheDir,
      ], {
      cwd: path.resolve(import.meta.dir, ".."),
      timeout: 20_000,
    });
    const result = run();
    expect(result.exitCode).toBe(0);
    expect(result.stderr.toString()).toContain(`cache HIT key=${cacheKey}`);
    expect(await Bun.file(output).text()).toBe("frozen-wave");
    expect(await Bun.file(`${output}.cache.json`).json()).toEqual({
      version: 1,
      cacheKey,
      cacheEnabled: true,
    });

    writeFileSync(cachedTake, "");
    writeFileSync(`${output}.spoken.txt`, "previous speech");
    const empty = run();
    expect(empty.exitCode).not.toBe(0);
    expect(empty.stderr.toString()).toContain("cache HIT but frozen WAV is empty");
    expect(await Bun.file(`${output}.spoken.txt`).text()).toBe("previous speech");
    expect(existsSync(`${output}.cache.json`)).toBe(false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30000);

// An eq-bearing profile carries eq_highshelf_hz / eq_highshelf_gain_db, so
// qwenConfigFromProfile surfaces them and the runner must inject the de-muffle
// high-shelf filter into its single mono s16le pass.
test("eq-bearing config injects highshelf into the single ffmpeg pass", () => {
  const args = buildMonoS16WavArgs("/in.mp3", "/out.wav", 24000, {
    eqHighshelfHz: 4000,
    eqHighshelfGainDb: 8,
  });
  expect(args).toContain("-af");
  expect(args).toContain("highshelf=f=4000:g=8");
  // Exactly one pass: a single output path, single -i, no duplicate -c:a.
  expect(args.filter((a) => a === "-i").length).toBe(1);
  expect(args.filter((a) => a === "-af").length).toBe(1);
  expect(args[args.length - 1]).toBe("/out.wav");
});

// A profile with NO eq params yields undefined for both, so the runner must
// produce NO highshelf / no -af (behavior unchanged).
test("config without eq params produces NO highshelf and no -af", () => {
  const args = buildMonoS16WavArgs("/in.mp3", "/out.wav", 24000, {});
  expect(args).not.toContain("-af");
  expect(args.some((a) => a.startsWith("highshelf"))).toBe(false);
});

test("splitForBreathing keeps closing quotes with sentence terminators and preserves short first sentences", () => {
  const text =
    'You keep saying "gate." Etan\'s been hammering that word for weeks. What\'s the actual thesis here — why is a gate different from just writing down a rule?';

  expect(splitForBreathing(text, 0.42, 0)).toEqual([
    { text: 'You keep saying "gate."', padAfterSeconds: 0.42 },
    {
      text: "Etan's been hammering that word for weeks.",
      padAfterSeconds: 0.42,
    },
    {
      text: "What's the actual thesis here — why is a gate different from just writing down a rule?",
      padAfterSeconds: 0,
    },
  ]);

  expect(splitForBreathing(text, 0.42, 0.16).map((piece) => piece.text)).toEqual([
    'You keep saying "gate."',
    "Etan's been hammering that word for weeks.",
    "What's the actual thesis here",
    "why is a gate different from just writing down a rule?",
  ]);
});

test("only one eq param set still injects highshelf using defaults", () => {
  const onlyHz = buildMonoS16WavArgs("/in.mp3", "/out.wav", 24000, {
    eqHighshelfHz: 5000,
  });
  expect(onlyHz).toContain("highshelf=f=5000:g=0");

  const onlyGain = buildMonoS16WavArgs("/in.mp3", "/out.wav", 24000, {
    eqHighshelfGainDb: 6,
  });
  expect(onlyGain).toContain("highshelf=f=4000:g=6");
});

// With loudness_target_db: -24, the runner's 2-pass RMS normalize computes
// gainDb = target - measured, then re-encodes with volume + limiter.
test("computeLoudnessGainDb: gain is target minus measured (boost a quiet body)", () => {
  // A quiet body measured at -28.0 dB, target -24 => +4 dB boost.
  expect(computeLoudnessGainDb(-28.0, -24)).toBeCloseTo(4.0, 6);
  // A body louder than target gets attenuated.
  expect(computeLoudnessGainDb(-20.0, -24)).toBeCloseTo(-4.0, 6);
  // Already at target => zero gain.
  expect(computeLoudnessGainDb(-24.0, -24)).toBeCloseTo(0.0, 6);
});

test("buildLoudnessNormalizeArgs: second pass includes volume= and alimiter, keeps mono/s16le/rate", () => {
  const gainDb = computeLoudnessGainDb(-28.0, -24); // +4 dB
  const args = buildLoudnessNormalizeArgs("/in.wav", "/out.wav", 24000, gainDb);
  const afIdx = args.indexOf("-af");
  expect(afIdx).toBeGreaterThanOrEqual(0);
  const filter = args[afIdx + 1];
  expect(filter).toBe("volume=4dB,alimiter=limit=0.95");
  // mono / target rate / s16le preserved.
  expect(args).toContain("-ac");
  expect(args[args.indexOf("-ac") + 1]).toBe("1");
  expect(args).toContain("-ar");
  expect(args[args.indexOf("-ar") + 1]).toBe("24000");
  expect(args).toContain("-c:a");
  expect(args[args.indexOf("-c:a") + 1]).toBe("pcm_s16le");
  expect(args[args.length - 1]).toBe("/out.wav");
});

// The eq-only args-builder must NOT carry loudness; volume=/alimiter appear ONLY
// in the dedicated loudness pass (target set). EQ pass has no volume/alimiter.
test("eq pass never contains volume=/alimiter (loudness is a separate gated pass)", () => {
  const eqArgs = buildMonoS16WavArgs("/in.mp3", "/out.wav", 24000, {
    eqHighshelfGainDb: 6,
  });
  expect(eqArgs.some((a) => a.includes("volume="))).toBe(false);
  expect(eqArgs.some((a) => a.includes("alimiter"))).toBe(false);
});

// --- Content-hash freeze key (determinism layer) ---

const baseKeyInput = {
  spokenText: "We use sooper base for auth.",
  referenceAudioSha256: "a".repeat(64),
  referenceText: "host reference transcript",
  params: {
    eqHighshelfHz: 4000,
    eqHighshelfGainDb: 8,
    loudnessTargetDb: -24,
    atempo: 0.95,
    sentencePauseSeconds: 0.55,
    commaPauseSeconds: 0.22,
  } as CacheKeyParams,
};

test("computeContentHashKey: stable — identical request yields the SAME sha256 hex key", () => {
  const a = computeContentHashKey(baseKeyInput);
  const b = computeContentHashKey({
    spokenText: baseKeyInput.spokenText,
    referenceAudioSha256: baseKeyInput.referenceAudioSha256,
    referenceText: baseKeyInput.referenceText,
    params: { ...baseKeyInput.params },
  });
  expect(a).toBe(b);
  expect(a).toMatch(/^[0-9a-f]{64}$/);
});

test("computeContentHashKey: param order does not change the key", () => {
  const reordered: CacheKeyParams = {
    commaPauseSeconds: 0.22,
    atempo: 0.95,
    eqHighshelfGainDb: 8,
    loudnessTargetDb: -24,
    sentencePauseSeconds: 0.55,
    eqHighshelfHz: 4000,
  };
  expect(computeContentHashKey({ ...baseKeyInput, params: reordered })).toBe(
    computeContentHashKey(baseKeyInput),
  );
});

test("computeContentHashKey: a different synth param => a DIFFERENT key", () => {
  const base = computeContentHashKey(baseKeyInput);
  const atempoChanged = computeContentHashKey({
    ...baseKeyInput,
    params: { ...baseKeyInput.params, atempo: 0.9 },
  });
  const loudnessChanged = computeContentHashKey({
    ...baseKeyInput,
    params: { ...baseKeyInput.params, loudnessTargetDb: -20 },
  });
  expect(atempoChanged).not.toBe(base);
  expect(loudnessChanged).not.toBe(base);
});

test("computeContentHashKey: different text / reference clip / reference text => different key", () => {
  const base = computeContentHashKey(baseKeyInput);
  expect(
    computeContentHashKey({ ...baseKeyInput, spokenText: "different words." }),
  ).not.toBe(base);
  expect(
    computeContentHashKey({
      ...baseKeyInput,
      referenceAudioSha256: "b".repeat(64),
    }),
  ).not.toBe(base);
  expect(
    computeContentHashKey({
      ...baseKeyInput,
      referenceText: "a different transcript",
    }),
  ).not.toBe(base);
});

test("computeContentHashKey: model and profile version separate superseded accepted takes", () => {
  const accepted = computeContentHashKey({
    ...baseKeyInput,
    profileId: "theo-c4s",
    profileVersion: "c4s",
    model: "qwen3-tts-4bit",
  });
  const supersededVersion = computeContentHashKey({
    ...baseKeyInput,
    profileId: "theo-c4",
    profileVersion: "c4",
    model: "qwen3-tts-4bit",
  });
  const newerModel = computeContentHashKey({
    ...baseKeyInput,
    profileId: "theo-c4s",
    profileVersion: "c4s",
    model: "qwen3-tts-8bit",
  });

  expect(supersededVersion).not.toBe(accepted);
  expect(newerModel).not.toBe(accepted);
});

test("computeContentHashKey: omitting a param equals passing it undefined (absent === undefined)", () => {
  const withUndefined = computeContentHashKey({
    ...baseKeyInput,
    params: { ...baseKeyInput.params, atempo: undefined },
  });
  const withoutKey: CacheKeyParams = {
    eqHighshelfHz: 4000,
    eqHighshelfGainDb: 8,
    loudnessTargetDb: -24,
    sentencePauseSeconds: 0.55,
    commaPauseSeconds: 0.22,
  };
  expect(computeContentHashKey({ ...baseKeyInput, params: withoutKey })).toBe(
    withUndefined,
  );
});

test("local runner warns loudly for direct superseded profiles", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-local-runner-drift-"));
  const profilesPath = path.join(dataDir, "fixture.yaml");
  writeFileSync(
    profilesPath,
    `profiles:
  - id: theo-c4
    renderer: voicelayer-qwen3
    speaker: theo
    profile_version: c4
    accepted: false
    superseded_by: theo-c4s
    voice_profile:
      id: theo-c4
    render:
      reference_clip: missing-reference.wav
      reference_text: legacy reference
      model: qwen3-tts-4bit
`,
  );

  try {
    const result = spawnChecked([
        "bun",
        "bin/local-tts-runner.ts",
        "--text",
        "hello",
        "--output",
        path.join(dataDir, "out.wav"),
        "--reference",
        "theo-c4",
        "--no-cache",
      ], {
      cwd: path.resolve(import.meta.dir, ".."),
      env: {
        ...process.env,
        SPOKENLAYER_PROFILES_FILE: profilesPath,
      },
      timeout: 20_000,
    });

    const stderr = result.stderr.toString();
    expect(result.exitCode).not.toBe(0);
    expect(stderr).toContain("VOICE PROFILE DRIFT");
    expect(stderr).toContain("reference clip missing on disk");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}, 30000);

test("runner rejects asynchronous or missing speech input before synthesis", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-invalid-speech-"));
  try {
    const reference = path.join(dir, "reference.wav");
    const token = path.join(dir, "token");
    writeFileSync(reference, "reference");
    writeFileSync(token, "token");
    const runner = path.resolve(import.meta.dir, "..", "bin", "local-tts-runner.ts");
    for (const callback of ["async text => ({ displayText: text, synthInput: text })", "text => ({ displayText: text })", "text => ({ displayText: text, synthInput: '  ' })"]) {
      const wrapper = path.join(dir, "invalid.mjs");
      writeFileSync(wrapper, `import { main } from ${JSON.stringify(runner)};\nawait main(${callback});\n`);
      const result = spawnChecked(["bun", wrapper, "--text", "hello", "--output", path.join(dir, "out.wav"), "--reference", reference, "--reference-text", "reference transcript", "--auth-token-file", token], { timeout: 20_000 });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr.toString()).toContain("speech preparation must return a nonblank synthInput string synchronously");
      expect(existsSync(path.join(dir, "out.wav"))).toBe(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test.each([
  ["still rejects an ordinary speech preparation error", '() => { throw new Error("synthetic preparation failed"); }', 23, "caught: synthetic preparation failed\n"],
  ["exits on an invalid speech preparation result", "() => ({})", 1, "local-tts-runner: speech preparation must return a nonblank synthInput string synchronously\n"],
])("imported runner main %s", (_description, callback, exitCode, stderr) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "narrationlayer-preparation-error-"));
  try {
    const reference = path.join(dir, "reference.wav");
    const token = path.join(dir, "token");
    writeFileSync(reference, "reference"); writeFileSync(token, "token");
    const entry = path.resolve(import.meta.dir, "../bin/local-tts-runner.ts");
    const wrapper = path.join(dir, "wrapper.ts");
    writeFileSync(wrapper, `import { main } from ${JSON.stringify(entry)};
try { await main(${callback}); }
catch (error) { process.stderr.write("caught: " + error.message + "\\n"); process.exit(23); }
`);
    const result = spawnChecked([process.execPath, wrapper, "--text", "Hello", "--output", path.join(dir, "out.wav"), "--reference", reference, "--reference-text", "Synthetic reference.", "--auth-token-file", token], { timeout: 20_000 });
    expect(result.exitCode).toBe(exitCode);
    expect(result.stderr.toString()).toBe(stderr);
    expect(existsSync(path.join(dir, "out.wav"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);


test("colon breathing has its own default even with comma pauses disabled", () => {
  for (const comma of [0, 0.2]) {
    expect(splitForBreathing("A label: the value.", 0.5, comma)).toEqual([
      { text: "A label", padAfterSeconds: 0.35 },
      { text: "the value.", padAfterSeconds: 0 },
    ]);
  }
  expect(splitForBreathing("A label: the value, continues.", 0.5, 0)).toEqual([
    { text: "A label", padAfterSeconds: 0.35 },
    { text: "the value, continues.", padAfterSeconds: 0 },
  ]);
  for (const text of ["Label:next", "Meet at 10:30", "Visit https://example.test/path", "Final label:"]) {
    expect(splitForBreathing(text, 0.5, 0.2)).toEqual([{ text, padAfterSeconds: 0 }]);
  }
});


test("colon pause override controls splitting and the cache key", () => {
  expect(splitForBreathing("Label: value.", 0.5, 0, 0.7)).toEqual([
    { text: "Label", padAfterSeconds: 0.7 }, { text: "value.", padAfterSeconds: 0 },
  ]);
  expect(splitForBreathing("Label: value.", 0.5, 0, 0)).toEqual([
    { text: "Label: value.", padAfterSeconds: 0 },
  ]);
  const key = (colonPauseSeconds: number) => computeContentHashKey({
    ...baseKeyInput, params: { ...baseKeyInput.params, colonPauseSeconds },
  });
  expect(key(0.35)).not.toBe(key(0.7));
});


test("reference cache identity follows bytes across paths and rejects unreadable files", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nl-reference-identity-"));
  try {
    const first = path.join(dir, "one.wav"), second = path.join(dir, "two.wav");
    writeFileSync(first, Buffer.from([1, 2, 3]));
    writeFileSync(second, Buffer.from([1, 2, 3]));
    const key = async (file: string, referenceText = "Synthetic reference.") => computeContentHashKey({
      spokenText: "Hello", referenceAudioSha256: await hashReferenceClip(file), referenceText, params: {},
    });
    expect(await key(first)).toBe(await key(second));
    expect(await key(first, "Other reference.")).not.toBe(await key(first));
    writeFileSync(second, Buffer.from([1, 2, 4]));
    expect(await key(first)).not.toBe(await key(second));
    await expect(key(path.join(dir, "missing.wav"))).rejects.toThrow("cannot read reference audio for take cache identity");
    await expect(key(dir)).rejects.toThrow("cannot read reference audio for take cache identity");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("cache key rejects missing, malformed and non-string reference digests", () => {
  const invalid = [undefined, null, "", "a".repeat(63), "a".repeat(65), "A".repeat(64), "g".repeat(64), "a".repeat(64) + "\n", 123, ["a".repeat(64)], { toString: () => "a".repeat(64) }];
  for (const referenceAudioSha256 of invalid) {
    expect(() => Reflect.apply(computeContentHashKey, undefined, [{ ...baseKeyInput, referenceAudioSha256 }]))
      .toThrow("referenceAudioSha256 must be a 64-character lowercase sha256 hex digest");
  }
  const { referenceAudioSha256: _digest, ...oldInput } = baseKeyInput;
  expect(() => Reflect.apply(computeContentHashKey, undefined, [{ ...oldInput, referenceClip: "/invented/old-reference.wav" }]))
    .toThrow("referenceAudioSha256 must be a 64-character lowercase sha256 hex digest");
});

test("unreadable reference errors report the filesystem code without the path", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nl-reference-errors-"));
  const denied = path.join(dir, "denied.wav");
  writeFileSync(denied, "invented reference bytes");
  chmodSync(denied, 0);
  try {
    for (const [file, code] of [[path.join(dir, "missing.wav"), "ENOENT"], [dir, "EISDIR"], [denied, "EACCES"]]) {
      let message: string | undefined;
      try { await hashReferenceClip(file!); }
      catch (error) { if (error instanceof Error) message = error.message; else throw error; }
      expect(message).toBe(`cannot read reference audio for take cache identity (${code})`);
      expect(message).not.toContain(dir);
    }
  } finally {
    chmodSync(denied, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});
