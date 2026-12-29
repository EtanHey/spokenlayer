import { spawnChecked } from "./support/spawn.js";
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { renderLocalTts, type LocalTtsRenderOptions } from "../src/pipelines/local-tts/index.js";
import { normalizeForSpeech, prepareSpeechChannels } from "../src/text-normalize.js";
import { hashReferenceClip, computeContentHashKey, readTakeChecksVersion, writeTakeChecksVersion, TAKE_CHECKS_VERSION } from "../src/pipelines/local-tts/take-cache.js";

// A finished take decays into a little silence over its last 0.15 s; a cut one stops at full level;
// a faded one falls from full level at 10 dB per 10 ms for 50 ms, then is silent.
function tone(hz: number, seconds = 1, ending: "decay" | "cut" | "fade" = "decay", amplitude = 4000) {
  const count = Math.round(24000 * seconds), fade = count - 3600, quiet = count - 720;
  const pcm = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const gain = ending === "cut" || i < fade ? 1 : ending === "fade" ? (i < fade + 1200 ? 10 ** (-(i - fade) / 240 / 2) : 0)
      : i < quiet ? Math.exp(-(i - fade) / 360) : 0;
    pcm.writeInt16LE(Math.round(amplitude * gain * Math.sin(i * 2 * Math.PI * hz / 24000)), i * 2);

  }
  const h = Buffer.alloc(44);
  h.write("RIFF"); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}
async function fixture(failures: number, seconds = 1, vary = false, text = "Hello moon.", cuts = 0) {
  await mkdir("docs.local/w92-tests", { recursive: true });
  const dir = path.resolve(await mkdtemp("docs.local/w92-tests/case-"));
  let calls = 0;
  const cacheDir = path.join(dir, "cache");
  await mkdir(cacheDir);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body: unknown = await req.json();
    expect(body).toEqual(expect.objectContaining({ text: normalizeForSpeech(text) }));
    calls++;
    // No failing take may have reached the cache before a subsequent request.
    expect(await readdir(cacheDir)).toEqual([]);
    return Response.json({ audio_b64: tone(calls <= failures ? 400 : vary ? 180 + calls : 180, seconds,
      calls <= cuts ? "cut" : "decay").toString("base64") });
  } });
  await writeFile(path.join(dir, "reference.wav"), tone(180));
  const args: LocalTtsRenderOptions = { text, output: path.join(dir, "out.wav"),
    sampleRate: 24000, resolved: { daemonUrl: `http://127.0.0.1:${server.port}`, referenceClip: path.join(dir, "reference.wav"), referenceText: "Synthetic reference." },
    cacheDir, cache: true, authToken: "synthetic", timeoutMs: 10000, prepareSpeechChannels,
    recogniseTake: async () => [{ word: "Hello", start: 0, end: 0.3 }, { word: "moon", start: 0.3, end: 0.6 }],
    takeChecks: { pitchCeilingHz: 300, retries: 2 } };
  return { args, dir, calls: () => calls, async close() { server.stop(true); await rm(dir, { recursive: true, force: true }); } };
}
const receipt = async (output: string) => JSON.parse(await readFile(`${output}.cache.json`, "utf8"));

test("legacy rate proof: an unqualified cache entry hits at its WAV rate", async () => {
  const f = await fixture(0);
  try {
    const base = computeContentHashKey({ spokenText: normalizeForSpeech(f.args.text),
      referenceAudioSha256: await hashReferenceClip(f.args.resolved.referenceClip),
      referenceText: f.args.resolved.referenceText, params: {} });
    for (const sampleRate of [16000, 24000]) {
      const cacheDir = path.join(f.dir, "old-" + sampleRate);
      await mkdir(cacheDir);
      const args = { ...f.args, cacheDir, sampleRate, takeChecks: undefined };
      await renderLocalTts({ ...args, cache: false });
      await writeFile(path.join(cacheDir, `${base}.wav`), await readFile(args.output));
      const calls = f.calls();
      const result = await renderLocalTts(args);
      expect(result.kind).toBe("cache-hit");
      expect((await readFile(args.output)).readUInt32LE(24)).toBe(sampleRate);
      expect(f.calls()).toBe(calls);
    }
  } finally { await f.close(); }
});

async function seedLegacyTake(f: Awaited<ReturnType<typeof fixture>>, checked: boolean) {
  if (!checked) f.args.takeChecks = undefined;
  const args = { ...f.args, cacheDir: path.join(f.dir, "rates") };
  await mkdir(args.cacheDir);
  const legacy = path.join(args.cacheDir, `${await frozenKey(f)}.wav`);
  // One second at 16 kHz, with a 44-byte PCM header.
  const old = tone(270, 2 / 3);
  old.writeUInt32LE(16000, 24);
  old.writeUInt32LE(32000, 28);
  await writeFile(legacy, old);
  return { args, legacy, old, low: { ...args, sampleRate: 16000 } };
}

for (const checked of [false, true]) {
  test(`a failed legacy copy spares the only take on a default miss and refresh (checked=${checked})`, async () => {
    const f = await fixture(0);
    const links = spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
    const copy = fs.copyFile;
    try {
      const { args, legacy, old, low } = await seedLegacyTake(f, checked);
      let failures = 0;
      const copies = spyOn(fs, "copyFile").mockImplementation(async (from, to, mode) => {
        if (from === legacy && path.dirname(String(to)) === args.cacheDir) {
          failures++;
          await writeFile(to, old.subarray(0, 44), { flag: "wx" });
          throw Object.assign(new Error("copy failed"), { code: "EIO" });
        }
        return copy(from, to, mode);
      });
      try {
        const fresh = await renderLocalTts(args);
        expect(failures).toBeGreaterThan(0);
        expect((await readFile(legacy)).readUInt32LE(24)).toBe(16000);
        expect(await readFile(legacy)).toEqual(old);
        expect((await readFile(args.output)).readUInt32LE(24)).toBe(24000);
        expect(fresh).toMatchObject({ kind: "rendered", cacheNote: expect.stringContaining("store failed") });
        await expect(renderLocalTts({ ...args, refreshCache: true })).rejects.toThrow("--refresh-cache");
        expect(await readdir(args.cacheDir)).toEqual([path.basename(legacy)]);
        const calls = f.calls();
        expect(await renderLocalTts(low)).toMatchObject({ kind: "cache-hit", cachePath: legacy });
        expect(await readFile(low.output)).toEqual(old);
        expect(f.calls()).toBe(calls);
      } finally { copies.mockRestore(); }
    } finally { links.mockRestore(); await f.close(); }
  });
}

test("a second reader cannot hit an incomplete migration without hard links", async () => {
  const f = await fixture(0);
  const links = spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
  const copy = fs.copyFile;
  try {
    const { legacy, old, low } = await seedLegacyTake(f, false);
    const other = path.join(f.dir, "reader.wav");
    let copying = false;
    let reader: Awaited<ReturnType<typeof renderLocalTts>> | undefined;
    let winner: number | undefined;
    const copies = spyOn(fs, "copyFile").mockImplementation(async (from, to, mode) => {
      if (copying || from !== legacy || path.dirname(String(to)) !== low.cacheDir) return copy(from, to, mode);
      copying = true;
      await writeFile(to, old.subarray(0, 44), { flag: "wx" });
      reader = await renderLocalTts({ ...low, output: other });
      if (reader.kind === "cache-hit") winner = (await fs.stat(reader.cachePath)).ino;
      await fs.appendFile(to, old.subarray(44));
    });
    try {
      const first = await renderLocalTts(low);
      expect(reader).toMatchObject({ kind: "cache-hit", bytes: old.length });
      expect(await readFile(other)).toEqual(old);
      expect((await receipt(other)).cacheKey).toBe(first.cacheKey);
      if (winner === undefined) throw new Error("the second reader did not publish a cache entry");
      expect((await fs.stat(path.join(low.cacheDir, `${first.cacheKey}.wav`))).ino).toBe(winner);
      expect(await readFile(low.output)).toEqual(old);
      expect(f.calls()).toBe(0);
    } finally { copies.mockRestore(); }
  } finally { links.mockRestore(); await f.close(); }
});

test("a dangling fallback link can preserve the old rate again before a default store", async () => {
  const f = await fixture(0);
  const links = spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
  try {
    const { args, low, legacy, old } = await seedLegacyTake(f, false);
    const migrated = await renderLocalTts(low);
    const current = path.join(args.cacheDir, `${migrated.cacheKey}.wav`);
    const backing = await fs.readlink(current);
    await fs.unlink(path.join(args.cacheDir, backing));
    expect(await Bun.file(current).exists()).toBe(false);

    expect(await renderLocalTts(args)).toMatchObject({ kind: "rendered", cacheNote: expect.stringContaining("MISS->frozen") });
    expect((await readFile(legacy)).readUInt32LE(24)).toBe(24000);
    expect((await renderLocalTts(low)).kind).toBe("cache-hit");
    expect(await readFile(low.output)).toEqual(old);
    expect((await renderLocalTts(args)).kind).toBe("cache-hit");
    expect(f.calls()).toBe(1);
  } finally { links.mockRestore(); await f.close(); }
});

test("legacy migration without hard links copies exclusively and keeps newer takes", async () => {
  const f = await fixture(0);
  const links = spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
  try {
    const args = { ...f.args, cacheDir: path.join(f.dir, "rates"), takeChecks: undefined };
    const low = { ...args, sampleRate: 16000 };
    const first = await renderLocalTts(low);
    const old = await readFile(args.output);
    const base = (await renderLocalTts({ ...args, cache: false })).cacheKey;
    const legacy = path.join(args.cacheDir, `${base}.wav`);
    const current = path.join(args.cacheDir, `${first.cacheKey}.wav`);
    await rename(current, legacy);
    const copy = fs.copyFile;
    const copies = spyOn(fs, "copyFile").mockImplementation(async (from, to, mode) => {
      if (from === legacy && path.dirname(String(to)) === args.cacheDir) throw Object.assign(new Error("read only"), { code: "EROFS" });
      return copy(from, to, mode);
    });
    try {
      const hit = await renderLocalTts(low);
      expect(hit).toMatchObject({ kind: "cache-hit", cachePath: legacy });
      expect(await readFile(args.output)).toEqual(old);
    } finally { copies.mockRestore(); }
    expect((await renderLocalTts(low)).kind).toBe("cache-hit");
    expect(links).toHaveBeenCalled();
    expect(await readFile(current)).toEqual(old);
    const newer = Buffer.from(old);
    newer[newer.length - 1] ^= 1;
    await writeFile(current, newer);
    expect((await renderLocalTts(args)).kind).toBe("rendered");
    expect(await readFile(current)).toEqual(newer);
  } finally { links.mockRestore(); await f.close(); }
});

test("checked legacy hit stamps the original when link and copy both fail", async () => {
  const f = await fixture(0);
  const links = spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" }));
  try {
    const args = { ...f.args, sampleRate: 16000 };
    const base = computeContentHashKey({ spokenText: normalizeForSpeech(args.text),
      referenceAudioSha256: await hashReferenceClip(args.resolved.referenceClip),
      referenceText: args.resolved.referenceText, params: { takeChecks: args.takeChecks } });
    await renderLocalTts({ ...args, cache: false });
    const legacy = path.join(args.cacheDir, `${base}.wav`);
    await writeFile(legacy, await readFile(args.output));
    const copy = fs.copyFile;
    const copies = spyOn(fs, "copyFile").mockImplementation(async (from, to, mode) => {
      if (from === legacy && path.dirname(String(to)) === args.cacheDir) throw new Error("copy unavailable");
      return copy(from, to, mode);
    });
    try {
      expect(await renderLocalTts(args)).toMatchObject({ kind: "cache-hit", cachePath: legacy });
      expect((await receipt(args.output)).takeChecks.cachedChecks).toMatchObject({ action: "re-judged" });
      expect(await renderLocalTts(args)).toMatchObject({ kind: "cache-hit", cachePath: legacy });
      expect((await receipt(args.output)).takeChecks.cachedChecks).toBeUndefined();
      expect(await readTakeChecksVersion(args.cacheDir, base)).toBe(TAKE_CHECKS_VERSION);
    } finally { copies.mockRestore(); }
  } finally { links.mockRestore(); await f.close(); }
});

test("unchecked opaque legacy bytes still hit at the default rate", async () => {
  const f = await fixture(0);
  try {
    const args = { ...f.args, takeChecks: undefined };
    const { cacheKey } = await renderLocalTts(args);
    await writeFile(path.join(args.cacheDir, `${cacheKey}.wav`), "frozen-wave");
    expect((await renderLocalTts(args)).kind).toBe("cache-hit");
    expect(await readFile(args.output, "utf8")).toBe("frozen-wave");
  } finally { await f.close(); }
});

test("a legacy non-default WAV survives a default render", async () => {
  const f = await fixture(0);
  try {
    const args = { ...f.args, cacheDir: path.join(f.dir, "rates") };
    const oldKey = computeContentHashKey({ spokenText: normalizeForSpeech(args.text),
      referenceAudioSha256: await hashReferenceClip(args.resolved.referenceClip),
      referenceText: args.resolved.referenceText, params: { takeChecks: args.takeChecks } });
    const low = { ...args, sampleRate: 16000 };
    const original = await renderLocalTts({ ...low, cache: false });
    const bytes = await readFile(args.output);
    await mkdir(args.cacheDir);
    await writeFile(path.join(args.cacheDir, `${oldKey}.wav`), bytes);
    await writeTakeChecksVersion(args.cacheDir, oldKey);
    const fresh = await renderLocalTts(args);
    expect(fresh.kind).toBe("rendered");
    expect(fresh.cacheKey).toBe(oldKey);
    expect((await readFile(args.output)).readUInt32LE(24)).toBe(24000);
    expect(await readTakeChecksVersion(args.cacheDir, original.cacheKey)).toBe(TAKE_CHECKS_VERSION);
    expect((await renderLocalTts(low)).kind).toBe("cache-hit");
    expect(await readFile(args.output)).toEqual(bytes);
    expect(await readTakeChecksVersion(args.cacheDir, original.cacheKey)).toBe(TAKE_CHECKS_VERSION);
    expect(f.calls()).toBe(2);
  } finally { await f.close(); }
});

test("take cache separates sample rates and retains both takes", async () => {
  const f = await fixture(0);
  try {
    const args = { ...f.args, cacheDir: path.join(f.dir, "rates"), takeChecks: undefined };
    const first = await renderLocalTts(args);
    const other = await renderLocalTts({ ...args, sampleRate: 16000 });
    expect((await readFile(args.output)).readUInt32LE(24)).toBe(16000);
    expect(other.cacheKey).not.toBe(first.cacheKey);
    for (const sampleRate of [24000, 16000]) {
      expect((await renderLocalTts({ ...args, sampleRate })).kind).toBe("cache-hit");
      expect((await readFile(args.output)).readUInt32LE(24)).toBe(sampleRate);
    }
    expect(f.calls()).toBe(2);
  } finally { await f.close(); }
});

async function fakeWhisper(dir: string, transcripts: string[][]) {
  const home = await realpath(dir);
  const model = path.join(home, ".cache/whisper/ggml-large-v3-turbo.bin");
  await mkdir(path.dirname(model), { recursive: true });
  await writeFile(model, "invented model");
  const calls = path.join(home, "whisper-calls");
  await mkdir(calls);
  const binary = path.join(home, "fake-whisper");
  const alternate = path.join(home, "other-fake-whisper");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const arg = name => args[args.indexOf(name) + 1];
const calls = ${JSON.stringify(calls)};
const i = fs.readdirSync(calls).length;
fs.copyFileSync(arg("-f"), path.join(calls, String(i)));
if (arg("-m") !== ${JSON.stringify(model)} || arg("-l") !== "en"
    || !["-oj", "-ojf", "-np"].every(flag => args.includes(flag))) throw Error("unexpected recognition arguments");
const tokens = ${JSON.stringify(transcripts)}[i].map((word, index) => ({
  text: " " + word, offsets: { from: index * 200, to: (index + 1) * 200 }, p: 0.9,
}));
fs.writeFileSync(arg("-of") + ".json", JSON.stringify({ transcription: [{ tokens }] }));
`;
  await writeFile(binary, script, { mode: 0o755 });
  await writeFile(alternate, script, { mode: 0o755 });
  const auth = path.join(home, "test-auth");
  await writeFile(auth, "synthetic");
  return {
    binary, alternate, model,
    wav: (index: number) => readFile(path.join(calls, String(index))),
    async render(args: LocalTtsRenderOptions, executable = binary) {
      const child = Bun.spawn([process.execPath, "bin/local-tts-runner.ts",
        "--text", args.text, "--output", args.output, "--reference", args.resolved.referenceClip,
        "--reference-text", args.resolved.referenceText, "--auth-token-file", auth,
        "--daemon-url", args.resolved.daemonUrl, "--cache-dir", args.cacheDir,
        "--take-checks", "--pitch-ceiling", "300"], {
        env: { ...process.env, HOME: home, SPOKENLAYER_WHISPER_BINARY: executable },
        stdout: "ignore", stderr: "pipe",
      });
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      if (exit !== 0) throw new Error(`fixture render exited ${exit}: ${stderr}`);
      return stderr;
    },
  };
}

function recognitionFor(wav: Buffer, words: string[], binary: string, model: string) {
  return {
    wavSha256: createHash("sha256").update(wav).digest("hex"),
    identity: { language: "en", binary, model, options: ["-oj", "-ojf", "-np"] },
    words: words.map((word, index) => ({ word, index, start: index / 5, end: (index + 1) / 5, confidence: 0.9 })),
  };
}

test("kept timings follow the actual WAV and recognizer on renders and cache hits", async () => {
  const f = await fixture(0);
  const transcripts = [["Hello!", "moon"], ["Hello?", "moon"], ["Hello.", "moon"], ["Hello", "moon"]];
  try {
    const whisper = await fakeWhisper(f.dir, transcripts);
    expect(await whisper.render(f.args)).not.toContain("cache HIT");
    const cached = path.join(f.args.cacheDir, `${(await receipt(f.args.output)).cacheKey}.wav`);
    const actual: unknown[] = [];
    const expected: ReturnType<typeof recognitionFor>[] = [];
    for (let i = 0; i < transcripts.length; i++) {
      const binary = i < 2 ? whisper.binary : whisper.alternate;
      if (i > 0) {
        if (i === 3) await writeFile(cached, tone(195));
        expect(await whisper.render(f.args, binary)).toContain("cache HIT");
      }
      const wav = await readFile(f.args.output);
      expect(wav).toEqual(await whisper.wav(i));
      const checks = (await receipt(f.args.output)).takeChecks;
      expect(checks.wordMatch.pass).toBe(true);
      actual.push(checks.recognition);
      expected.push(recognitionFor(wav, transcripts[i]!, binary, whisper.model));
    }
    expect((await receipt(f.args.output)).takeChecks.cachedChecks).toMatchObject({
      recordedVersion: null, action: "re-judged",
    });
    expect(f.calls()).toBe(1);
    expect(actual).toEqual(expected);
  } finally { await f.close(); }
});

test("kept timings are restored with the earlier best WAV and its failing verdict", async () => {
  const f = await fixture(0, 1, true);
  const transcripts = [["Goodbye", "stars"], ["Hello", "sun"], ["Goodbye", "planets"]];
  try {
    const whisper = await fakeWhisper(f.dir, transcripts);
    await whisper.render(f.args);
    expect(f.calls()).toBe(3);
    const wav = await readFile(f.args.output);
    expect(wav).toEqual(await whisper.wav(1));
    expect(wav).not.toEqual(await whisper.wav(2));
    const checks = (await receipt(f.args.output)).takeChecks;
    expect(checks.wordMatch).toMatchObject({ pass: false, keptBest: true });
    expect(checks.recognition).toEqual(recognitionFor(wav, transcripts[1]!, whisper.binary, whisper.model));
  } finally { await f.close(); }
});

// Lead review of #166: the identity names the installed build, so a recognizer reached through a
// symlink (Homebrew's /opt/homebrew/bin/whisper-cli -> Cellar/<version>) records the real file.
test("kept timings record the recognizer's resolved path, not its symlink", async () => {
  const f = await fixture(0);
  try {
    const whisper = await fakeWhisper(f.dir, [["Hello", "moon"]]);
    const link = path.join(path.dirname(whisper.binary), "whisper-link");
    await symlink(whisper.binary, link);
    await whisper.render(f.args, link);
    const wav = await readFile(f.args.output);
    expect((await receipt(f.args.output)).takeChecks.recognition)
      .toEqual(recognitionFor(wav, ["Hello", "moon"], whisper.binary, whisper.model));
  } finally { await f.close(); }
});

test("stale cached long no-pause takes are re-made to judge their split joins", async () => {
  const text = Array(35).fill("hello").join(" ");
  const f = await fixture(0, 1, false, text);
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return Response.json({ audio_b64: tone(180).toString("base64") });
  } });
  f.args.resolved.daemonUrl = `http://127.0.0.1:${server.port}`;
  f.args.recogniseTake = async () => text.split(" ").map((word, i) => ({ word, start: i * .01, end: (i + 1) * .01 }));
  try {
    const key = await frozenKey(f);
    await writeFile(path.join(f.args.cacheDir, `${key}.wav`), tone(180));
    expect((await renderLocalTts(f.args)).kind).toBe("rendered");
    expect(requests).toBe(3);
    expect((await receipt(f.args.output)).takeChecks.cachedChecks).toMatchObject({ action: "re-made" });
    expect((await receipt(f.args.output)).takeChecks.cutJoins.piecesChecked).toBe(1);
  } finally { server.stop(true); await f.close(); }
});

for (const wrongHintedWord of [false, true]) {
  test(`hinted take expects display spelling; wrong hinted word=${wrongHintedWord}`, async () => {
    const f = await fixture(0, 1, false, "We live{say:liv} here.");
    f.args.takeChecks!.retries = 0;
    f.args.recogniseTake = async () =>
      `We ${wrongHintedWord ? "sleep" : "live"} here.`.split(/\s+/)
        .map((word, index) => ({ word, start: index * .1, end: (index + 1) * .1 }));
    try {
      await renderLocalTts(f.args);
      const evidence = (await receipt(f.args.output)).takeChecks;
      expect(evidence.wordMatch.pass).toBe(!wrongHintedWord);
      expect(evidence.gaveUp).toBe(false);
      expect(f.calls()).toBe(1);
      expect(await readFile(`${f.args.output}.spoken.txt`, "utf8")).toBe("We liv here.");
      if (wrongHintedWord) {
        expect(evidence.wordMatch.keptBest).toBe(true);
        expect(evidence.wordMatch.edits).toContainEqual(expect.objectContaining({ kind: "substitution", sentIndex: 1 }));
      } else {
        expect(evidence.wordMatch.edits).toEqual([]);
        expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
        expect(f.calls()).toBe(1);
        expect((await receipt(f.args.output)).takeChecks.wordMatch.pass).toBe(true);
      }
    } finally { await f.close(); }
  });
}

async function previousCheckedTake(output: string, dir: string) {
  const earlier = await fixture(0, 1, false, "Earlier take.");
  const keepPiecesDir = path.join(dir, "previous");
  try {
    await renderLocalTts({ ...earlier.args, output, cache: false, sampleRate: 16000, keepPiecesDir,
      recogniseTake: async () => [{ word: "Earlier", start: 0, end: 0.3 }, { word: "take", start: 0.3, end: 0.6 }] });
  } finally { await earlier.close(); }
  const paths = [output, `${output}.spoken.txt`, `${output}.cache.json`,
    path.join(keepPiecesDir, "pieces.json"), path.join(keepPiecesDir, "piece-000.wav")];
  return () => Promise.all(paths.map(async file => createHash("sha256").update(await readFile(file)).digest("hex")));
}

for (const step of ["pieces", "wav", "spoken", "receipt"] as const) {
  test(`checked publication rolls back the whole previous take on a failed ${step} move`, async () => {
    const f = await fixture(0);
    try {
      const { output } = f.args;
      const snapshot = await previousCheckedTake(output, f.dir);
      const previous = await snapshot();
      const keepPiecesDir = path.join(f.dir, "next");
      const initiallyEmpty = step === "spoken" || step === "receipt";
      if (initiallyEmpty) await mkdir(keepPiecesDir);
      const dest = { pieces: keepPiecesDir, wav: output, spoken: `${output}.spoken.txt`, receipt: `${output}.cache.json` };
      let observed: { pieces: boolean; newWav: boolean; receipt: boolean } | undefined;
      async function failOnce(to: unknown) {
        if (to !== dest[step] || observed) return;
        observed = {
          pieces: await Bun.file(path.join(keepPiecesDir, "pieces.json")).exists(),
          newWav: (await readFile(output).catch(() => undefined))?.readUInt32LE(24) === 24000,
          receipt: await Bun.file(dest.receipt).exists(),
        };
        throw Object.assign(new Error(`blocked ${step} move`), { code: "EIO" });
      }
      const move = fs.rename, write = fs.writeFile;
      const moves = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        await failOnce(to);
        return move(from, to);
      });
      // The old runner wrote the spoken sidecar directly.
      const writes = spyOn(fs, "writeFile").mockImplementation(async (to, data, options) => {
        await failOnce(to);
        return write(to, data, options);
      });
      const links = step === "receipt"
        ? spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("unsupported"), { code: "ENOTSUP" })) : undefined;
      try {
        await expect(renderLocalTts({ ...f.args, cache: false, keepPiecesDir })).rejects.toThrow(`blocked ${step} move`);
      } finally { links?.mockRestore(); writes.mockRestore(); moves.mockRestore(); }
      expect(await snapshot()).toEqual(previous);
      expect(observed).toEqual({ pieces: step !== "pieces", newWav: step === "spoken" || step === "receipt", receipt: step === "pieces" });
      if (initiallyEmpty) expect(await readdir(keepPiecesDir)).toEqual([]);
      else await expect(fs.lstat(keepPiecesDir)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await readdir(f.dir)).some(name => name.includes(".checks-"))).toBe(false);
    } finally { await f.close(); }
  });
}

test("checked publication protects the old take when someone fills the pieces directory during render", async () => {
  const f = await fixture(0);
  try {
    const snapshot = await previousCheckedTake(f.args.output, f.dir);
    const previous = await snapshot();
    const keepPiecesDir = path.join(f.dir, "next");
    const sentinel = path.join(keepPiecesDir, "keep.txt");
    const recogniseTake = async (wav: string) => {
      await mkdir(keepPiecesDir);
      await writeFile(sentinel, "keep");
      return f.args.recogniseTake!(wav);
    };
    await expect(renderLocalTts({ ...f.args, cache: false, keepPiecesDir, recogniseTake })).rejects.toThrow();
    expect(await readFile(sentinel, "utf8")).toBe("keep");
    expect(await snapshot()).toEqual(previous);
  } finally { await f.close(); }
});

test("checked publication protects a directory at the receipt path and leaves no new take", async () => {
  const f = await fixture(0);
  try {
    const { output } = f.args;
    const keepPiecesDir = path.join(f.dir, "next");
    const blocked = `${output}.cache.json`;
    const sentinel = path.join(blocked, "keep.txt");
    await mkdir(blocked);
    await writeFile(sentinel, "keep");
    await expect(renderLocalTts({ ...f.args, cache: false, keepPiecesDir })).rejects.toMatchObject({ code: "EISDIR" });
    expect(await readFile(sentinel, "utf8")).toBe("keep");
    for (const file of [output, `${output}.spoken.txt`, keepPiecesDir]) {
      await expect(fs.lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
  } finally { await f.close(); }
});

for (const blocked of ["", ".spoken.txt"]) {
  test(`failed checked publication leaves the same pieces path available for retry (${blocked || "WAV"})`, async () => {
    const f = await fixture(0);
    try {
      const output = path.join(f.dir, "blocked.wav");
      const keepPiecesDir = path.join(f.dir, "nested", "pieces");
      const args = { ...f.args, cache: false, keepPiecesDir };
      const sentinel = path.join(output + blocked, "keep.txt");
      await mkdir(output + blocked);
      await writeFile(sentinel, "keep");
      await expect(renderLocalTts({ ...args, output })).rejects.toMatchObject({ code: "EISDIR" });
      expect(await readFile(sentinel, "utf8")).toBe("keep");
      expect(await Bun.file(path.join(keepPiecesDir, "pieces.json")).exists()).toBe(false);
      expect(await Bun.file(path.join(keepPiecesDir, "piece-000.wav")).exists()).toBe(false);

      expect((await renderLocalTts(args)).kind).toBe("rendered");
      expect((await receipt(args.output)).keptPieces).toEqual({ dir: keepPiecesDir, count: 1 });
      expect(await readFile(path.join(keepPiecesDir, "piece-000.wav"))).toEqual(await readFile(args.output));
      expect(await readFile(sentinel, "utf8")).toBe("keep");
    } finally { await f.close(); }
  });
}

test("checked render publishes pieces under missing parents with the matching receipt", async () => {
  const f = await fixture(0);
  try {
    const { output } = f.args;
    await writeFile(output, "old output");
    await writeFile(`${output}.cache.json`, "old receipt");
    const dir = path.join(f.dir, "missing", "parts");
    const result = await renderLocalTts({ ...f.args, keepPiecesDir: dir });
    expect(await receipt(output)).toMatchObject({ cacheKey: result.cacheKey, keptPieces: { dir, count: 1 } });
    const manifest = JSON.parse(await readFile(path.join(dir, "pieces.json"), "utf8"));
    expect(manifest.pieces).toHaveLength(1);
    expect(await readFile(path.join(dir, manifest.pieces[0].file))).toEqual(await readFile(output));
  } finally { await f.close(); }
});

test("failed takes retry fresh requests, publish only the passing take and keep its pieces", async () => {
  const f = await fixture(2);
  try {
    f.args.keepPiecesDir = path.join(f.dir, "kept");
    await renderLocalTts(f.args);
    expect(f.calls()).toBe(3);
    const r = await receipt(f.args.output);
    expect(r.takeChecks).toMatchObject({ attempts: 3, failures: [1, 2].map(attempt => ({ source: "render", attempt, reason: "pitch-over-ceiling" })), gaveUp: false });
    const frozen = path.join(f.args.cacheDir, `${r.cacheKey}.wav`);
    expect(await readFile(frozen)).toEqual(await readFile(f.args.output));
    expect(await readFile(path.join(f.args.keepPiecesDir, "piece-000.wav"))).toEqual(await readFile(f.args.output));
    delete f.args.keepPiecesDir;
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(f.calls()).toBe(3);
    expect((await receipt(f.args.output)).takeChecks.attempts).toBe(0);
  } finally { await f.close(); }
});

test("give-up reports failures without publishing audio or a receipt", async () => {
  const f = await fixture(Infinity);
  try {
    await expect(renderLocalTts(f.args)).rejects.toThrow("gave up");
    expect(f.calls()).toBe(3);
    expect(await Bun.file(`${f.args.output}.cache.json`).exists()).toBe(false);
    expect(await readdir(f.args.cacheDir)).toEqual([]);
    expect(await Bun.file(f.args.output).exists()).toBe(false);
    expect((await readdir(f.dir)).some(n => n.includes(".checks-"))).toBe(false);
  } finally { await f.close(); }
});

test("old rejected cache hit is checked, then remade even with zero retries", async () => {
  const f = await fixture(0);
  try {
    f.args.takeChecks!.retries = 0;
    const key = computeContentHashKey({ spokenText: normalizeForSpeech(f.args.text), referenceAudioSha256: await hashReferenceClip(f.args.resolved.referenceClip), referenceText: "Synthetic reference.", params: { takeChecks: f.args.takeChecks } });
    const cached = path.join(f.args.cacheDir, `${key}.wav`);
    f.args.cache = false;
    await renderLocalTts(f.args);
    const good = await readFile(f.args.output);
    f.args.cache = true;
    await writeFile(cached, tone(400));
    // Serve a passing request without the fixture's empty-cache assertion.
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return Response.json({ audio_b64: tone(180).toString("base64") }); } });
    try {
      f.args.resolved.daemonUrl = `http://127.0.0.1:${server.port}`;
      await renderLocalTts(f.args);
      const r = await receipt(f.args.output);
      expect(r.takeChecks).toMatchObject({ attempts: 1, failures: [{ source: "cache", attempt: 0, reason: "pitch-over-ceiling" }], gaveUp: false });
      expect(await readFile(f.args.output)).toEqual(good);
      expect(await readFile(cached)).toEqual(good);
    } finally { server.stop(true); }
  } finally { await f.close(); }
});

test("checks off retains the warm frozen bytes, receipt and key", async () => {
  const f = await fixture(0);
  try {
    delete f.args.takeChecks;
    await renderLocalTts(f.args);
    const bytes = await readFile(f.args.output), r = await receipt(f.args.output);
    expect(r.takeChecks).toBeUndefined();
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(await readFile(f.args.output)).toEqual(bytes);
    expect(await receipt(f.args.output)).toEqual(r);
    expect(f.calls()).toBe(1);
  } finally { await f.close(); }
});


test("check execution error exits 2 without a fresh request or publication", async () => {
  const f = await fixture(0);
  try {
    const reference = path.join(f.dir, "reference.wav"), auth = path.join(f.dir, "auth");
    await writeFile(reference, tone(180));
    await writeFile(auth, "synthetic");
    const key = computeContentHashKey({ spokenText: normalizeForSpeech(f.args.text),
      referenceAudioSha256: await hashReferenceClip(reference), referenceText: "Synthetic reference.", params: { takeChecks: f.args.takeChecks } });
    const cached = path.join(f.args.cacheDir, `${key}.wav`);
    await writeFile(cached, "not audio");
    await writeFile(f.args.output, "previous accepted output");
    const child = Bun.spawn([process.execPath, "bin/local-tts-runner.ts", "--text", f.args.text,
      "--output", f.args.output, "--reference", reference, "--reference-text", "Synthetic reference.",
      "--auth-token-file", auth, "--daemon-url", f.args.resolved.daemonUrl, "--cache-dir", f.args.cacheDir,
      "--take-checks", "--pitch-ceiling", "300"], { stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(2);
    expect(stderr).toContain("no retry performed");
    expect(f.calls()).toBe(0);
    expect(await readFile(f.args.output, "utf8")).toBe("previous accepted output");
    expect(await readFile(cached, "utf8")).toBe("not audio");
    expect(await Bun.file(`${f.args.output}.cache.json`).exists()).toBe(false);
    expect((await readdir(f.dir)).some(n => n.includes(".checks-"))).toBe(false);
  } finally { await f.close(); }
});


test("a 0.6 s take passes without retry and reports pitch not judged", async () => {
  const f = await fixture(Infinity, 0.6);
  try {
    await renderLocalTts(f.args);
    expect(f.calls()).toBe(1);
    expect((await receipt(f.args.output)).takeChecks).toMatchObject({ attempts: 1, failures: [], gaveUp: false,
      pitchNote: "not judged: shorter than one window" });
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(f.calls()).toBe(1);
    expect((await receipt(f.args.output)).takeChecks.pitchNote).toBe("not judged: shorter than one window");
  } finally { await f.close(); }
});

test("CLI give-up preserves the previous WAV, spoken text and receipt byte for byte", async () => {
  const f = await fixture(Infinity);
  try {
    const reference = path.join(f.dir, "reference.wav"), auth = path.join(f.dir, "auth");
    await writeFile(reference, tone(180));
    await writeFile(auth, "synthetic");
    const previous = [tone(180), Buffer.from("Earlier synthetic input."), Buffer.from('{"cacheKey":"previous-key"}\n')];
    const files = [f.args.output, `${f.args.output}.spoken.txt`, `${f.args.output}.cache.json`];
    for (const [i, file] of files.entries()) await writeFile(file, previous[i]!);
    const child = Bun.spawn([process.execPath, "bin/local-tts-runner.ts", "--text", f.args.text,
      "--output", f.args.output, "--reference", reference, "--reference-text", "Synthetic reference.",
      "--auth-token-file", auth, "--daemon-url", f.args.resolved.daemonUrl, "--cache-dir", f.args.cacheDir,
      "--take-checks", "--pitch-ceiling", "300"], { stdout: "pipe", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    expect(f.calls()).toBe(3);
    expect(stderr).toContain('"gaveUp":true');
    expect(stderr).toContain('"attempts":3');
    expect(stderr.match(/pitch-over-ceiling/g)).toHaveLength(3);
    for (const [i, file] of files.entries()) expect(await readFile(file)).toEqual(previous[i]!);
    expect(await readdir(f.args.cacheDir)).toEqual([]);
    expect((await readdir(f.dir)).some(n => n.includes(".checks-"))).toBe(false);
  } finally { await f.close(); }
});

test("whole-take mismatch retries and rejects cached words before publication", async () => {
  const f = await fixture(0);
  let checks = 0;
  f.args.recogniseTake = async () => ++checks < 3
    ? [{ word: "Hello", start: 0, end: 0.3 }, { word: "sun", start: 0.3, end: 0.6 }]
    : [{ word: "Hello", start: 0, end: 0.3 }, { word: "moon", start: 0.3, end: 0.6 }];
  try {
    await renderLocalTts(f.args);
    expect(f.calls()).toBe(3);
    const r = await receipt(f.args.output);
    expect(r.takeChecks.failures).toHaveLength(2);
    expect(r.takeChecks.failures[0].reason).toContain("word-mismatch:");
    expect(r.takeChecks.failures[0].reason).toContain("substitution");
    await renderLocalTts(f.args);
    expect(checks).toBe(4);
    const keptChecks = (await receipt(f.args.output)).takeChecks;
    expect(keptChecks.wordMatch).toMatchObject({ pass: true, setting: "a", edits: [] });
    expect(keptChecks).not.toHaveProperty("recognition");
    expect(f.calls()).toBe(3);
  } finally { await f.close(); }
});

for (const [name, counts, selected] of [
  ["identical failures keep earliest", [1, 1, 1], 0],
  ["middle attempt has fewer edits", [2, 1, 2], 1],
] as const) {
  test(`word retry fallback: ${name}`, async () => {
    const f = await fixture(0, 1, true);
    const takes: Buffer<ArrayBuffer>[] = [];
    f.args.keepPiecesDir = path.join(f.dir, "kept");
    f.args.recogniseTake = async wav => {
      const index = takes.length;
      const bytes = await readFile(wav);
      takes.push(bytes);
      return [{ word: counts[index] === 2 ? "Goodbye" : "Hello", start: 0, end: 0.3 },
        { word: "sun", start: 0.3, end: 0.6 }];
    };
    try {
      await renderLocalTts(f.args);
      expect(f.calls()).toBe(3);
      expect(await readFile(f.args.output)).toEqual(takes[selected]);
      expect(await readdir(f.args.cacheDir)).toEqual([]);
      const r = await receipt(f.args.output);
      expect(r.takeChecks.gaveUp).toBe(false);
      expect(r.takeChecks.wordMatch).toMatchObject({ pass: false, keptBest: true,
        attempts: counts.map((editCount, i) => ({ source: "render", attempt: i + 1, editCount })) });
      expect(r.cacheEnabled).toBe(false);
      expect(await readFile(path.join(f.args.keepPiecesDir!, "piece-000.wav"))).toEqual(takes[selected]);
      expect(await Bun.file(path.join(f.args.keepPiecesDir!, "pieces.json")).exists()).toBe(true);
    } finally { await f.close(); }
  });
}

for (const pitchFirst of [false, true]) {
  test(`best word take survives final pitch rejection (first pitch failure: ${pitchFirst})`, async () => {
    const f = await fixture(pitchFirst ? 1 : 0, 1, true);
    const takes: Buffer<ArrayBuffer>[] = [];
    f.args.recogniseTake = async wav => {
      takes.push(await readFile(wav));
      if (pitchFirst || takes.length === 2) f.args.takeChecks!.pitchCeilingHz = 100;
      return [{ word: "Hello", start: 0, end: 0.3 }, { word: "sun", start: 0.3, end: 0.6 }];
    };
    try {
      await renderLocalTts(f.args);
      expect(f.calls()).toBe(3);
      expect(await readFile(f.args.output)).toEqual(takes[0]);
      const r = await receipt(f.args.output);
      expect(r.takeChecks.wordMatch.keptBest).toBe(true);
      expect(r.takeChecks.wordMatch.attempts.map((a: { editCount: number | null }) => a.editCount))
        .toEqual(pitchFirst ? [null, 1, null] : [1, 1, null]);
      expect(await readdir(f.args.cacheDir)).toEqual([]);
    } finally { await f.close(); }
  });
}
test("recognizer rejection retains the cause, publishes nothing and does not retry", async () => {
  const f = await fixture(0);
  f.args.recogniseTake = async () => { throw new Error("recognizer unavailable"); };
  try {
    await expect(renderLocalTts(f.args)).rejects.toThrow("no retry performed: recognizer unavailable");
    expect(f.calls()).toBe(1);
    expect(await Bun.file(f.args.output).exists()).toBe(false);
    expect(await readdir(f.args.cacheDir)).toEqual([]);
  } finally { await f.close(); }
});
test("non-Latin spoken text skips recognition with an explicit receipt note", async () => {
  const f = await fixture(0, 1, false, "שלום ירח");
  f.args.recogniseTake = async () => { throw new Error("must not be called"); };
  try {
    await renderLocalTts(f.args);
    expect(f.calls()).toBe(1);
    const checks = (await receipt(f.args.output)).takeChecks;
    expect(checks.wordMatch).toMatchObject({
      note: "not judged: no Latin-script words", model: "not-run", edits: [] });
    expect(checks).not.toHaveProperty("recognition");
  } finally { await f.close(); }
});
test("word flags require take-checks and name the flags in the error", () => {
  const fade = spawnChecked([process.execPath, "bin/local-tts-runner.ts", "--reject-fades"], { timeout: 20_000 });
  expect(fade.exitCode).toBe(1);
  expect(fade.stderr.toString()).toContain("--reject-fades requires --take-checks");
  const run = spawnChecked([process.execPath, "bin/local-tts-runner.ts", "--word-check-setting", "a"], { timeout: 20_000 });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("--word-check-setting and --word-dictionary require --take-checks");
}, 30_000);


test("reference hash is reused within retries and read afresh for the next run", async () => {
  const f = await fixture(0);
  try {
    const reference = f.args.resolved.referenceClip;
    const original = await readFile(reference);
    let attempts = 0;
    f.args.recogniseTake = async () => {
      attempts++;
      await rm(reference, { force: true });
      return [{ word: "Hello", start: 0, end: 0.3 }, { word: attempts === 1 ? "sun" : "moon", start: 0.3, end: 0.6 }];
    };
    await renderLocalTts(f.args);
    expect(f.calls()).toBe(2);
    const first = (await receipt(f.args.output)).cacheKey;
    await expect(renderLocalTts(f.args)).rejects.toThrow("cannot read reference audio for take cache identity");
    await rm(f.args.cacheDir, { recursive: true });
    await mkdir(f.args.cacheDir);
    await writeFile(reference, Buffer.concat([original, Buffer.from([1])]));
    await renderLocalTts(f.args);
    expect((await receipt(f.args.output)).cacheKey).not.toBe(first);
  } finally { await f.close(); }
});

test("a take cut mid-sound is re-made; the kept take records its decayed ending", async () => {
  const f = await fixture(0, 1, false, "Hello moon.", 2);
  try {
    await renderLocalTts(f.args);
    expect(f.calls()).toBe(3);
    const r = await receipt(f.args.output);
    expect(r.takeChecks.failures.map((x: { attempt: number }) => x.attempt)).toEqual([1, 2]);
    for (const failure of r.takeChecks.failures) expect(failure.reason).toStartWith('cut-ending:{"reason":"tail-at-speech-level"');
    expect(r.takeChecks.cutEnding).toMatchObject({ failed: false, reason: null, lastWordEndSeconds: 0.6 });
    expect(r.takeChecks.cutEnding.tailRelDb).toBeLessThan(-30);
    expect(r.takeChecks.wordMatch.pass).toBe(true);
    expect(await readFile(path.join(f.args.cacheDir, `${r.cacheKey}.wav`))).toEqual(await readFile(f.args.output));
  } finally { await f.close(); }
});

test("takes that are always cut give up and publish nothing", async () => {
  const f = await fixture(0, 1, false, "Hello moon.", Infinity);
  try {
    await expect(renderLocalTts(f.args)).rejects.toThrow("gave up");
    expect(f.calls()).toBe(3);
    expect(await Bun.file(f.args.output).exists()).toBe(false);
    expect(await readdir(f.args.cacheDir)).toEqual([]);
  } finally { await f.close(); }
});

test("quiet join boosted to the published level is rejected", async () => {
  const f = await fixture(0, 1, false, "Hello moon. Hello sun.");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body: unknown = await req.json();
    const cut = typeof body === "object" && body !== null && "text" in body && body.text === "Hello moon.";
    return Response.json({ audio_b64: tone(180, 1, cut ? "cut" : "decay", 160).toString("base64") });
  } });
  f.args.resolved = { ...f.args.resolved, daemonUrl: `http://127.0.0.1:${server.port}`,
    sentencePauseSeconds: 0.3, loudnessTargetDb: -20 };
  f.args.takeChecks!.retries = 0;
  f.args.recogniseTake = async () => [{ word: "Hello", start: 0, end: 0.3 }, { word: "moon.", start: 0.3, end: 0.6 },
    { word: "Hello", start: 1.3, end: 1.6 }, { word: "sun.", start: 1.6, end: 1.9 }];
  try {
    await expect(renderLocalTts(f.args)).rejects.toThrow("cut-join:");
    expect(await Bun.file(f.args.output).exists()).toBe(false);
    expect(await readdir(f.args.cacheDir)).toEqual([]);
  } finally { server.stop(true); await f.close(); }
});

for (const [ending, cutTakes] of [["cut", 1], ["cut", Infinity], ["fade", 1]] as const) {
  test(`a breathing piece ${ending === "cut" ? "cut" : "faded out"} at its join fails the take (cut takes: ${cutTakes})`, async () => {

    const f = await fixture(0, 1, false, "Hello moon. Hello sun.");
    f.args.takeChecks!.rejectFades = ending === "fade";
    let cutRequests = 0;
    // Only the first piece is ever cut; the take's own ending (the last piece) always decays.
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const { text } = await req.json() as { text: string };
      const cut = text === "Hello moon." && ++cutRequests <= cutTakes;
      return Response.json({ audio_b64: tone(180, 1, cut ? ending : "decay").toString("base64") });
    } });
    f.args.resolved = { ...f.args.resolved, daemonUrl: `http://127.0.0.1:${server.port}`, sentencePauseSeconds: 0.3 };
    f.args.recogniseTake = async () => [{ word: "Hello", start: 0, end: 0.3 }, { word: "moon.", start: 0.3, end: 0.6 },
      { word: "Hello", start: 1.3, end: 1.6 }, { word: "sun.", start: 1.6, end: 1.9 }];
    try {
      if (cutTakes === Infinity) {
        await expect(renderLocalTts(f.args)).rejects.toThrow("gave up");
        expect(cutRequests).toBe(3);
        expect(await Bun.file(f.args.output).exists()).toBe(false);
        expect(await readdir(f.args.cacheDir)).toEqual([]);
        return;
      }
      await renderLocalTts(f.args);
      expect(cutRequests).toBe(2);
      const r = await receipt(f.args.output);
      expect(r.takeChecks.failures).toHaveLength(1);
      expect(r.takeChecks.failures[0].reason)
        .toStartWith(`cut-join:{"piece":1,"of":2,"text":"Hello moon.","reason":"${ending === "cut" ? "tail-at-speech-level" : "fade-from-speech-level"}"`);
      expect(r.takeChecks.cutEnding).toMatchObject({ failed: false, reason: null });
      expect(r.takeChecks.cutJoins).toMatchObject({ failed: false, piecesChecked: 1, cuts: [] });
      expect(await readFile(path.join(f.args.cacheDir, `${r.cacheKey}.wav`))).toEqual(await readFile(f.args.output));
      expect((await readdir(f.dir)).filter(n => n.includes("pieces") || n.includes(".checks-"))).toEqual([]);
      expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
      expect((await receipt(f.args.output)).takeChecks.cutJoins)
        .toEqual({ failed: false, piecesChecked: 0, cuts: [], note: "not judged: a cache hit keeps no pieces" });
    } finally { server.stop(true); await f.close(); }
  });
}

for (const join of [false, true]) test(`fade is measured without retry by default and strict opt-in misses that cache (join=${join})`, async () => {
  const f = await fixture(0, 1, false, join ? "Hello moon. Hello sun." : "Hello moon.");
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests++;
    const body: unknown = await req.json();
    const firstPiece = typeof body === "object" && body !== null && "text" in body && body.text === "Hello moon.";
    return Response.json({ audio_b64: tone(180, 1, !join || firstPiece ? "fade" : "decay").toString("base64") });
  } });
  f.args.resolved.daemonUrl = `http://127.0.0.1:${server.port}`;
  if (join) f.args.resolved.sentencePauseSeconds = 0.3;
  f.args.takeChecks!.retries = 0;
  f.args.recogniseTake = async () => [{ word: "Hello", start: 0, end: 0.3 }, { word: "moon.", start: 0.3, end: 0.6 },
    ...(join ? [{ word: "Hello", start: 1.3, end: 1.6 }, { word: "sun.", start: 1.6, end: 1.9 }] : [])];
  try {
    await renderLocalTts(f.args);
    const evidence = (await receipt(f.args.output)).takeChecks;
    expect(evidence.attempts).toBe(1);
    expect(evidence.failures).toEqual([]);
    if (join) expect(evidence.cutJoins.fadeMeasurements[0]).toMatchObject({ piece: 1, detected: true });
    else expect(evidence.cutEnding).toMatchObject({ failed: false, reason: null, fadeDetected: true });
    const before = requests;
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(requests).toBe(before);
    f.args.takeChecks!.rejectFades = true;
    await expect(renderLocalTts(f.args)).rejects.toThrow("fade-from-speech-level");
    expect(requests).toBeGreaterThan(before);
  } finally { server.stop(true); await f.close(); }
});

// A frozen breathing take: two synthetic pieces joined with a PCM-silence pad, as the runner joins them.
function joinTakes(first: Buffer, gapSeconds: number, second: Buffer) {
  const pcm = Buffer.concat([first.subarray(44), Buffer.alloc(Math.round(24000 * gapSeconds) * 2), second.subarray(44)]);
  const header = Buffer.from(first.subarray(0, 44));
  header.writeUInt32LE(36 + pcm.length, 4); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
async function frozenKey(f: Awaited<ReturnType<typeof fixture>>) {
  return computeContentHashKey({ spokenText: normalizeForSpeech(f.args.text), referenceAudioSha256: await hashReferenceClip(f.args.resolved.referenceClip),
    referenceText: "Synthetic reference.", params: { sentencePauseSeconds: f.args.resolved.sentencePauseSeconds, takeChecks: f.args.takeChecks } });
}
const twoPieceWords = async () => [{ word: "Hello", start: 0, end: 0.3 }, { word: "moon.", start: 0.3, end: 0.6 },
  { word: "Hello", start: 1.3, end: 1.6 }, { word: "sun.", start: 1.6, end: 1.9 }];

test("a version-3 joined take stays a cache hit on the default fade path", async () => {
  const f = await fixture(0, 1, false, "Hello moon. Hello sun.");
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return Response.json({ audio_b64: tone(180).toString("base64") });
  } });
  f.args.resolved = { ...f.args.resolved, daemonUrl: `http://127.0.0.1:${server.port}`, sentencePauseSeconds: 0.3 };
  f.args.recogniseTake = twoPieceWords;
  try {
    expect(TAKE_CHECKS_VERSION).toBe(3);
    const key = await frozenKey(f);
    const cached = joinTakes(tone(180, 1, "fade"), 0.3, tone(180));
    await writeFile(path.join(f.args.cacheDir, `${key}.wav`), cached);
    await writeFile(path.join(f.args.cacheDir, `${key}.checks.json`), JSON.stringify({
      takeChecksVersion: 3, wavSha256: createHash("sha256").update(cached).digest("hex"),
    }));
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(requests).toBe(0);
    const evidence = (await receipt(f.args.output)).takeChecks;
    expect(evidence.cachedChecks).toBeUndefined();
    expect(evidence.cutJoins).toEqual({ failed: false, piecesChecked: 0, cuts: [], note: "not judged: a cache hit keeps no pieces" });
    expect(await readFile(f.args.output)).toEqual(cached);
    expect(await readTakeChecksVersion(f.args.cacheDir, key)).toBe(3);
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(requests).toBe(0);
  } finally { server.stop(true); await f.close(); }
});

for (const replacement of ["interrupted", "unbound"] as const) {
  test(`a current checks stamp cannot attest replacement WAV bytes (${replacement})`, async () => {
    const f = await fixture(0, 1, false, "Hello moon. Hello sun.");
    let requests = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      requests++;
      return Response.json({ audio_b64: tone(180).toString("base64") });
    } });
    f.args.resolved = { ...f.args.resolved, daemonUrl: `http://127.0.0.1:${server.port}`, sentencePauseSeconds: 0.3 };
    f.args.recogniseTake = twoPieceWords;
    try {
      const key = await frozenKey(f), cached = path.join(f.args.cacheDir, `${key}.wav`);
      await writeFile(cached, joinTakes(tone(180), 0.3, tone(180)));
      await writeTakeChecksVersion(f.args.cacheDir, key);
      const stale = joinTakes(tone(180, 1, "cut"), 0.3, tone(180));
      // An older writer renames a new WAV, then stops before publishing any checks record.
      await writeFile(`${cached}.replacement`, stale);
      await rename(`${cached}.replacement`, cached);
      if (replacement === "unbound") await writeFile(path.join(f.args.cacheDir, `${key}.checks.json`), '{"takeChecksVersion":2}\n');
      expect((await renderLocalTts(f.args)).kind).toBe("rendered");
      expect(requests).toBe(3);
      expect((await receipt(f.args.output)).takeChecks.cachedChecks)
        .toEqual({ recordedVersion: null, currentVersion: TAKE_CHECKS_VERSION, action: "re-made" });
      expect(await readFile(f.args.output)).not.toEqual(stale);
      expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
      expect(requests).toBe(3);
    } finally { server.stop(true); await f.close(); }
  });
}

test("checks binding validates the copied candidate, even if the cache and stamp are newer", async () => {
  const f = await fixture(0);
  try {
    const key = await frozenKey(f), cached = path.join(f.args.cacheDir, `${key}.wav`);
    const candidate = path.join(f.dir, "candidate.wav");
    await writeFile(cached, tone(180));
    await writeFile(candidate, tone(181));
    await writeTakeChecksVersion(f.args.cacheDir, key);
    expect(await readTakeChecksVersion(f.args.cacheDir, key, candidate)).toBeNull();
    // A re-judging reader stamps exactly its checked bytes, not a concurrently replaced cache file.
    await writeTakeChecksVersion(f.args.cacheDir, key, candidate);
    expect(await readTakeChecksVersion(f.args.cacheDir, key)).toBeNull();
    expect(await readTakeChecksVersion(f.args.cacheDir, key, candidate)).toBe(TAKE_CHECKS_VERSION);
  } finally { await f.close(); }
});

test("a take frozen before the checks version, with a join cut, is re-made instead of served unjudged", async () => {
  const f = await fixture(0, 1, false, "Hello moon. Hello sun.");
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push((await req.json() as { text: string }).text);
    return Response.json({ audio_b64: tone(180).toString("base64") });
  } });
  f.args.resolved = { ...f.args.resolved, daemonUrl: `http://127.0.0.1:${server.port}`, sentencePauseSeconds: 0.3 };
  f.args.recogniseTake = twoPieceWords;
  try {
    const key = await frozenKey(f);
    const stale = joinTakes(tone(180, 1, "cut"), 0.3, tone(180));
    await writeFile(path.join(f.args.cacheDir, `${key}.wav`), stale);
    expect((await renderLocalTts(f.args)).kind).toBe("rendered");
    expect(requests).toEqual(["Hello moon. Hello sun.", "Hello moon.", "Hello sun."]);
    const r = await receipt(f.args.output);
    expect(r.takeChecks.failures).toEqual([{ source: "cache", attempt: 0, reason: `checks-version:${JSON.stringify({ recorded: null, current: TAKE_CHECKS_VERSION })}` }]);
    expect(r.takeChecks.cachedChecks).toEqual({ recordedVersion: null, currentVersion: TAKE_CHECKS_VERSION, action: "re-made" });
    expect(r.takeChecks.cutJoins).toMatchObject({ failed: false, piecesChecked: 1, cuts: [] });
    expect(r.takeChecks.cutJoins.fadeMeasurements).toHaveLength(1);
    expect(await readFile(f.args.output)).not.toEqual(stale);
    expect(await readFile(path.join(f.args.cacheDir, `${key}.wav`))).toEqual(await readFile(f.args.output));
    expect(JSON.parse(await readFile(path.join(f.args.cacheDir, `${key}.checks.json`), "utf8"))).toEqual({ takeChecksVersion: TAKE_CHECKS_VERSION,
      wavSha256: createHash("sha256").update(await readFile(f.args.output)).digest("hex") });
  } finally { server.stop(true); await f.close(); }
});

test("a take frozen before the checks version without joins is re-judged on the hit and kept", async () => {
  const f = await fixture(Infinity, 1, false, "Hello moon.");
  f.args.resolved.sentencePauseSeconds = 0.3;
  try {
    const key = await frozenKey(f);
    await writeFile(path.join(f.args.cacheDir, `${key}.wav`), tone(180));
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect(f.calls()).toBe(0);
    expect(await readFile(f.args.output)).toEqual(tone(180));
    const r = await receipt(f.args.output);
    expect(r.takeChecks).toMatchObject({ attempts: 0, failures: [], gaveUp: false,
      cachedChecks: { recordedVersion: null, currentVersion: TAKE_CHECKS_VERSION, action: "re-judged" } });
    expect(JSON.parse(await readFile(path.join(f.args.cacheDir, `${key}.checks.json`), "utf8"))).toEqual({ takeChecksVersion: TAKE_CHECKS_VERSION,
      wavSha256: createHash("sha256").update(await readFile(f.args.output)).digest("hex") });
    expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
    expect((await receipt(f.args.output)).takeChecks.cachedChecks).toBeUndefined();
  } finally { await f.close(); }
});

for (const recorded of ["written by the run", TAKE_CHECKS_VERSION, TAKE_CHECKS_VERSION + 1] as const) {
  test(`a take frozen under the current or a newer checks version is a plain hit (recorded: ${recorded})`, async () => {
    const f = await fixture(0, 1, false, "Hello moon. Hello sun.");
    let requests = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
      requests++;
      return Response.json({ audio_b64: tone(180).toString("base64") });
    } });
    f.args.resolved = { ...f.args.resolved, daemonUrl: `http://127.0.0.1:${server.port}`, sentencePauseSeconds: 0.3 };
    f.args.recogniseTake = twoPieceWords;
    try {
      const key = await frozenKey(f);
      if (recorded === "written by the run") expect((await renderLocalTts(f.args)).kind).toBe("rendered");
      else {
        await writeFile(path.join(f.args.cacheDir, `${key}.wav`), joinTakes(tone(180), 0.3, tone(180)));
        await writeFile(path.join(f.args.cacheDir, `${key}.checks.json`), `${JSON.stringify({ takeChecksVersion: recorded,
          wavSha256: createHash("sha256").update(await readFile(path.join(f.args.cacheDir, `${key}.wav`))).digest("hex") })}\n`);
      }
      const before = requests;
      const frozen = await readFile(path.join(f.args.cacheDir, `${key}.wav`));
      expect((await renderLocalTts(f.args)).kind).toBe("cache-hit");
      expect(requests).toBe(before);
      expect(await readFile(f.args.output)).toEqual(frozen);
      const r = await receipt(f.args.output);
      expect(r.takeChecks).toMatchObject({ attempts: 0, failures: [], gaveUp: false });
      expect(r.takeChecks.cachedChecks).toBeUndefined();
      expect(r.takeChecks.cutJoins).toEqual({ failed: false, piecesChecked: 0, cuts: [], note: "not judged: a cache hit keeps no pieces" });
    } finally { server.stop(true); await f.close(); }
  });
}

test("a cut take is never kept as the best word-mismatch take, even with fewer edits", async () => {
  const f = await fixture(0, 1, true, "Hello moon.", 0);
  const takes: Buffer<ArrayBuffer>[] = [];
  // The second take is cut and has the fewest edits; the first decayed take must be kept.
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    const n = takes.length + 1;
    return Response.json({ audio_b64: tone(180 + n, 1, n === 2 ? "cut" : "decay").toString("base64") });
  } });
  f.args.resolved.daemonUrl = `http://127.0.0.1:${server.port}`;
  f.args.recogniseTake = async wav => {
    takes.push(await readFile(wav));
    return takes.length === 2 ? [{ word: "Hello", start: 0, end: 0.3 }, { word: "sun", start: 0.3, end: 0.6 }]
      : [{ word: "Goodbye", start: 0, end: 0.3 }, { word: "sun", start: 0.3, end: 0.6 }];
  };
  try {
    await renderLocalTts(f.args);
    expect(takes).toHaveLength(3);
    expect(await readFile(f.args.output)).toEqual(takes[0]);
    const r = await receipt(f.args.output);
    expect(r.takeChecks.wordMatch).toMatchObject({ keptBest: true, pass: false });
    expect(r.takeChecks.failures[1].reason).toStartWith("cut-ending:");
    expect(r.takeChecks.cutEnding).toMatchObject({ failed: false, reason: null });
    expect(await readdir(f.args.cacheDir)).toEqual([]);
  } finally { server.stop(true); await f.close(); }
});

// audio-dashboard PR #145: six clock clips through the real engine, the recognizer writing each time
// as one numeral; 2 of 6 passed. The take loop keeps the first take for every one of them.
const clockTakes: [string, string][] = [
  ["The audit ended at twenty-two thirty-five.", "The audit ended at 22, 35."],
  ["The audit ended at nine forty-six.", "The audit ended at 9.46."],
  ["The audit ended at zero forty-five.", "The audit ended at 0.45."],
  ["The audit ended at ten zero five.", "The audit ended at 10:05."],
  ["The audit ended at twenty-two zero seven.", "The audit ended at $22.07."],
  ["The audit ended at ten oh five.", "The audit ended at 10:05."],
];
for (const [text, heard] of clockTakes) {
  test(`a clock heard as one numeral keeps the first take: ${heard}`, async () => {
    const f = await fixture(0, 1, false, text);
    f.args.recogniseTake = async () => heard.split(" ").map((word, i) => ({ word, start: i * .1, end: (i + 1) * .1 }));
    try {
      expect((await renderLocalTts(f.args)).kind).toBe("rendered");
      const evidence = (await receipt(f.args.output)).takeChecks;
      expect(evidence.wordMatch).toMatchObject({ pass: true, edits: [] });
      expect(evidence).toMatchObject({ attempts: 1, failures: [], gaveUp: false });
      expect(f.calls()).toBe(1);
    } finally { await f.close(); }
  });
}
