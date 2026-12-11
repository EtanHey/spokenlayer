import { expect, spyOn, test } from "bun:test";
import { request } from "node:http";
import { mkdtemp, rm, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { planLiveSpeech, predictLiveSeconds } from "../src/plan/live.js";
import { createLiveServer } from "../src/live/server.js";
import { playbackGaps } from "../scripts/live-bench.js";
import { prepareSpeechChannels } from "../src/text-normalize.js";
import { createLiveSynthesizer, mp3DurationSeconds, liveAttemptTimeoutMs } from "../src/pipelines/live-speech.js";

function rawRequest(port: number, headers: Record<string, string>, pathname = "/v1/health", method = "GET") {
  return new Promise<{ status: number; headers: import("node:http").IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: pathname, method, headers }, response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", data => { body += data; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

// Use a real socket close: older Bun fetch versions resolve body.cancel() without
// closing an SSE connection, so that does not simulate a client disconnect.
function openEvents(url: string, headers: Record<string, string> = {}) {
  return new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const req = request(url, { headers }, resolve);
    req.on("error", reject);
    req.end();
  });
}

const audio = { audio: Buffer.from("RIFF-test-audio"), contentType: "audio/wav", durationSeconds: 1, synthesisMs: 5, processingMs: 6, cached: false } satisfies
  Awaited<ReturnType<ReturnType<typeof createLiveSynthesizer>>>;

function speechId(value: unknown) {
  if (value === null || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") throw new Error("Missing speech id");
  return value.id;
}

test("live Host and Origin guards fail closed; no-Origin clients need a loopback Host", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, synthesize: async () => audio, health: async () => ({ warm: true }) });
  const port = live.server.port!;
  try {
    for (const host of [`evil.example:${port}`, "127.0.0.1", `127.0.0.1:${port + 1}`, `${"127.0.0.1"}.evil:${port}`]) {
      const result = await rawRequest(port, { Host: host });
      expect(result.status).toBe(403);
      expect(result.headers["access-control-allow-origin"]).toBeUndefined();
    }
    for (const origin of ["https://evil.example", "null", "", "t3code://app.evil", "http://localhost:5173"]) {
      expect((await rawRequest(port, { Host: `127.0.0.1:${port}`, Origin: origin })).status).toBe(403);
    }
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
      const native = await rawRequest(port, { Host: host });
      expect(native.status).toBe(200);
      expect(native.headers["access-control-allow-origin"]).toBe("*");
      expect(native.headers["access-control-allow-credentials"]).toBeUndefined();
      const nativePreflight = await rawRequest(port, {
        Host: host,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type,x-spokenlayer-client,x-spokenlayer-client-name",
      }, "/v1/speak", "OPTIONS");
      expect(nativePreflight.status).toBe(204);
      expect(nativePreflight.headers["access-control-allow-origin"]).toBe("*");
      expect(nativePreflight.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(nativePreflight.headers["access-control-allow-methods"]).toBe("GET, POST, DELETE, OPTIONS");
      expect(nativePreflight.headers["access-control-allow-headers"]).toBe("Content-Type, Last-Event-ID, X-SpokenLayer-Client, X-SpokenLayer-Client-Name");
      for (const origin of ["t3code://app", "t3code-dev://app"]) {
        const result = await rawRequest(port, { Host: host, Origin: origin });
        expect(result.status).toBe(200);
        expect(result.headers["access-control-allow-origin"]).toBe(origin);
        expect(JSON.parse(result.body)).toEqual({ ok: true, warm: true, profile: "test", version: "1.0.0" });
        const preflight = await rawRequest(port, { Host: host, Origin: origin }, "/v1/speak", "OPTIONS");
        expect(preflight.status).toBe(204);
        expect(preflight.headers["access-control-allow-methods"]).toContain("DELETE");
      }
    }
  } finally { await live.stop(); }
});

test("prefetch uses the same Host and Origin rules as Speak", async () => {
  const live = createLiveServer({ port: 0, profile: "test", synthesize: async () => audio, health: async () => ({ warm: true }) });
  const port = live.server.port!;
  try {
    for (const [Host, Origin, status, allowed] of [
      [`127.0.0.1:${port}`, undefined, 204, "*"],
      [`localhost:${port}`, "t3code://app", 204, "t3code://app"],
      [`127.0.0.1:${port}`, "t3code-dev://app", 204, "t3code-dev://app"],
      [`127.0.0.1:${port}`, "null", 403, undefined],
      [`127.0.0.1:${port}`, "https://example.com", 403, undefined],
      [`example.com:${port}`, undefined, 403, undefined],
    ] as const) {
      const headers = { Host, ...(Origin === undefined ? {} : { Origin }) };
      for (const method of ["OPTIONS", "POST"]) {
        const prefetch = await rawRequest(port, headers, "/v1/prefetch", method);
        const speak = await rawRequest(port, headers, "/v1/speak", method);
        expect(prefetch.status).toBe(speak.status);
        expect(prefetch.body).toBe(speak.body);
        expect(prefetch.headers["access-control-allow-origin"]).toBe(speak.headers["access-control-allow-origin"]);
        expect(prefetch.headers["access-control-allow-methods"]).toBe(speak.headers["access-control-allow-methods"]);
        expect(prefetch.headers["access-control-allow-headers"]).toBe(speak.headers["access-control-allow-headers"]);
        expect(prefetch.status).toBe(method === "POST" && status === 204 ? 415 : status);
        expect(prefetch.headers["access-control-allow-origin"]).toBe(allowed);
      }
    }
  } finally { await live.stop(); }
});

test("short-first preserves spoken words and profile pads and skips fenced code", () => {
  const text = "First short clause, then a considerably longer sentence with enough words to exercise a capped opening. Last sentence.";
  const pieces = planLiveSpeech(text, "plain", { policy: "short-first", firstWords: 4, sentencePauseSeconds: 0.7, commaPauseSeconds: 0.3 });
  expect(pieces[0].text).toBe("First short clause");
  expect(pieces[0].padAfterSeconds).toBe(0.3);
  expect(pieces.find(piece => piece.text.endsWith("opening."))?.padAfterSeconds).toBe(0.7);
  expect(pieces.at(-1)?.padAfterSeconds).toBe(0);
  const long = "One two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty.";
  const capped = planLiveSpeech(long, "plain", { policy: "short-first", firstWords: 6 });
  expect(capped[0].text.split(/\s+/)).toHaveLength(6);
  expect(capped.map(piece => piece.text).join(" ")).toBe(long);
  expect(capped.every(piece => piece.text.split(/\s+/).length <= 24)).toBe(true);
  expect(planLiveSpeech("## Hello\n```js\nsecretCode();\n```\n**World**.", "markdown").map(piece => piece.text).join(" ").replace(/\s+/g, " ")).toBe("Hello World.");
  const numbers = "Items 3-5 at 09:46 on December 8, 2026.";
  expect(planLiveSpeech(numbers, "plain", { policy: "whole" })[0].text).toBe(prepareSpeechChannels(numbers).synthInput);
  const grouped = planLiveSpeech(numbers, "plain", { policy: "short-first", firstWords: 4, minWords: 3 });
  expect(grouped[0].text.split(/\s+/).length).toBeLessThanOrEqual(4);
  expect(grouped.every(piece => piece.text.split(/\s+/).length >= 3)).toBe(true);
  expect(grouped.at(-1)?.padAfterSeconds).toBe(0);
  expect(planLiveSpeech("First sentence. Second sentence.", "plain", { policy: "short-first", minWords: 3 })).toHaveLength(2);
});

test("Stop releases a pending GET immediately and allows a replacement", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, health: async () => ({ warm: true }), synthesize: async text => {
    calls.push(text); entered.resolve(); await release.promise; return audio;
  } });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const response = await fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "First sentence. Second sentence. Third sentence.", format: "plain" }) });
    expect(response.status).toBe(202);
    const id = speechId(await response.json());
    await entered.promise;
    const pending = fetch(`${url}/v1/speak/${id}/piece/1`);
    expect((await fetch(`${url}/v1/speak/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await pending).status).toBe(410);
    expect((await fetch(`${url}/v1/speak/${id}/piece/0`)).status).toBe(410);
    const sentinel = speechId(await (await fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Sentinel.", format: "plain" }) })).json());
    release.resolve();
    expect((await fetch(`${url}/v1/speak/${sentinel}/piece/0`)).status).toBe(200);
    expect(calls.at(-1)).toBe("Sentinel.");
  } finally { release.resolve(); await live.stop(); }
});

test("live waits for audio and reports failures without daemon details", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, health: async () => ({ warm: true }), synthesize: async text => {
    calls.push(text);
    if (calls.length === 1) { entered.resolve(); await release.promise; }
    if (text === "Second sentence.") throw new Error("private daemon detail");
    return audio;
  } });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const id = speechId(await (await fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "First sentence. Second sentence. Third sentence.", format: "plain" }) })).json());
    await entered.promise;
    expect(calls[0]).toBe("First sentence.");
    expect((await fetch(`${url}/v1/speak/${id}/piece/3`)).status).toBe(404);
    const pending = fetch(`${url}/v1/speak/${id}/piece/0`);
    release.resolve();
    const response = await pending;
    expect(response.headers.get("Content-Type")).toBe("audio/wav");
    expect(await response.text()).toBe("RIFF-test-audio");
    const failed = await fetch(`${url}/v1/speak/${id}/piece/1`);
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("private");
    expect((await fetch(`${url}/v1/speak/${id}/piece/2`)).status).toBe(502);
    const events = await (await fetch(`${url}/v1/speak/${id}/events`)).text();
    expect(events).toContain("event: error\n");
    expect(events).not.toContain("private");
    expect(calls).toHaveLength(3);
  } finally { release.resolve(); await live.stop(); }
});

test("configured Origins replace defaults and apply to SSE and preflight", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, origins: ["reader://app", "http://localhost:3000"],
    health: async () => ({ warm: true }), synthesize: async () => audio });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    expect((await fetch(`${url}/v1/health`, { headers: { Origin: "t3code://app" } })).status).toBe(403);
    const plan = await fetch(`${url}/v1/speak`, { method: "POST", headers: { Origin: "reader://app", "Content-Type": "application/json" },
      body: JSON.stringify({ text: "First sentence. Second sentence.", format: "plain" }) });
    const id = speechId(await plan.json());
    const response = await fetch(`${url}/v1/speak/${id}/events`, { headers: { Origin: "reader://app" } });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("reader://app");
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    const events = await response.text();
    expect(events).toContain('event: piece-ready\ndata: {"id":');
    expect(events).toContain('"index":0,"text":"First sentence.","padAfterSeconds":0.55,"durationSeconds":1');
    expect(events).toContain("event: done\n");
    const resumed = await (await fetch(`${url}/v1/speak/${id}/events`, { headers: { Origin: "reader://app", "Last-Event-ID": "1" } })).text();
    expect(resumed).not.toContain('"index":0');
    expect(resumed).toContain('"index":1');
    expect(resumed).toContain("event: done\n");
    expect((await fetch(`${url}/v1/speak/${id}/events`, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  } finally { await live.stop(); }
});

test("SSE reports cancellation immediately while an active synthesis finishes", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, health: async () => ({ warm: true }),
    synthesize: async () => { entered.resolve(); await release.promise; return audio; } });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const id = speechId(await (await fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "First sentence. Second sentence.", format: "plain" }) })).json());
    await entered.promise;
    const stream = await fetch(`${url}/v1/speak/${id}/events`);
    expect(stream.status).toBe(200);
    await fetch(`${url}/v1/speak/${id}`, { method: "DELETE" });
    expect(await stream.text()).toContain("event: cancelled\n");
    expect((await fetch(`${url}/v1/speak/${id}/events`)).status).toBe(410);
  } finally { release.resolve(); await live.stop(); }
});

test("listener gaps use actual start time after an earlier underrun", () => {
  expect(playbackGaps([
    { readyMs: 100, durationSeconds: 1, padAfterSeconds: 0.2 },
    { readyMs: 2000, durationSeconds: 2, padAfterSeconds: 0.3 },
    { readyMs: 3000, durationSeconds: 1, padAfterSeconds: 0 },
  ])).toEqual([{ startMs: 100, gapMs: 0 }, { startMs: 2000, gapMs: 700 }, { startMs: 4300, gapMs: 0 }]);
  expect(playbackGaps([
    { readyMs: 100, durationSeconds: 1, padAfterSeconds: 0 },
    { readyMs: 9000, durationSeconds: 0, padAfterSeconds: 0.5, failed: true },
    { readyMs: 10000, durationSeconds: 1, padAfterSeconds: 0 },
    { readyMs: 20000, durationSeconds: 0, padAfterSeconds: 0, failed: true },
  ])).toEqual([{ startMs: 100, gapMs: 0 }, { startMs: null, gapMs: 0 }, { startMs: 10000, gapMs: 8900 }, { startMs: null, gapMs: 0 }]);
});

test("resident warmup is health-only; each unloaded episode gets one tiny synthesis", async () => {
  let warm = true, calls = 0;
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, health: async () => ({ warm }),
    synthesize: async text => { expect(text).toBe("Ready."); calls++; warm = true; return audio; } });
  const url = `http://127.0.0.1:${live.server.port}/v1/warmup`;
  try {
    expect((await fetch(url, { method: "POST" })).status).toBe(200);
    expect(calls).toBe(0);
    warm = false;
    expect((await fetch(url, { method: "POST" })).status).toBe(200);
    expect(calls).toBe(1);
    warm = false;
    expect(await (await fetch(url, { method: "POST" })).json()).toEqual({ ok: true, warm: true });
    expect(calls).toBe(2);
  } finally { await live.stop(); }
});

test("Speak preempts a cold warmup and unblocks the synthesis queue", async () => {
  const entered = Promise.withResolvers<void>();
  let warmups = 0;
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, health: async () => ({ warm: false }),
    warmup: async signal => { warmups++; entered.resolve(); await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true })); },
    synthesize: async () => audio });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const warmup = fetch(`${url}/v1/warmup`, { method: "POST" });
    await entered.promise;
    const second = fetch(`${url}/v1/warmup`, { method: "POST" });
    await (await fetch(`${url}/v1/health`)).arrayBuffer();
    const id = speechId(await (await fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "A new request.", format: "plain" }) })).json());
    expect((await fetch(`${url}/v1/speak/${id}/piece/0`)).status).toBe(200);
    for (const response of await Promise.all([warmup, second])) expect(response.status).toBe(200);
    expect(warmups).toBe(1);
  } finally { await live.stop(); }
});

test("speak rejects invalid and code-only input before starting synthesis", async () => {
  let calls = 0;
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, health: async () => ({ warm: false }), synthesize: async () => { calls++; return audio; } });
  const url = `http://127.0.0.1:${live.server.port}/v1/speak`;
  try {
    expect((await fetch(url, { method: "POST", body: "plain form" })).status).toBe(415);
    for (const body of [null, {}, { text: " ", format: "plain" }, { text: "!!!", format: "plain" }, { text: "hi", format: "html" },
      { text: "x".repeat(12001), format: "plain" }, { text: "```js\nsecret();\n```", format: "markdown" }]) {
      const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(response.status).toBe(400);
    }
    expect(calls).toBe(0);
  } finally { await live.stop(); }
});

test("re-speaking a content-hashed live piece uses persisted audio without a daemon call", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-cache-test-"));
  const wav = Buffer.alloc(44 + 24000 * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  let calls = 0;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    expect(req.headers.get("Authorization")).toBe("Bearer test-only");
    calls++;
    return Response.json({ audio_b64: wav.toString("base64") });
  } });
  try {
    const synthesize = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64), referenceClip: "/test/reference.wav",
      referenceText: "Test reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`, timeoutMs: 1000, cacheDir: dir, params: {} });
    const first = await synthesize("Same text.");
    const second = await synthesize("Same text.");
    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.audio).toEqual(first.audio);
    expect(second.durationSeconds).toBe(1);
    expect(calls).toBe(1);
    const metadata = (await readdir(dir)).find(name => name.endsWith(".json"));
    if (!metadata) throw new Error("Missing live cache receipt");
    const receipt = JSON.parse(await readFile(path.join(dir, metadata), "utf8"));
    await writeFile(path.join(dir, metadata), JSON.stringify({ ...receipt, durationSeconds: 96 }));
    expect((await synthesize("Same text.")).cached).toBe(false);
    expect(calls).toBe(2);
  } finally { await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});


test("Stop disconnects the in-flight daemon request before another Speak", async () => {
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    req.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    entered.resolve();
    await release.promise;
    return Response.json({ audio_b64: "dGVzdA==" });
  } });
  const synthesize = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Test reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 2000, cacheDir: "/unused-test-cache", params: {} }, false);
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" }, synthesize, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const id = speechId(await (await fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Stop this running request.", format: "plain" }) })).json());
    await entered.promise;
    expect((await fetch(`${url}/v1/speak/${id}`, { method: "DELETE" })).status).toBe(204);
    await Promise.race([aborted.promise, new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error("daemon request remained connected after Stop")), 500);
      aborted.promise.then(() => clearTimeout(timeout));
    })]);
  } finally { release.resolve(); await live.stop(); await daemon.stop(true); }
});

function postSpeech(url: string, text: string, origin?: string) {
  return fetch(`${url}/v1/speak`, { method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ text, format: "plain" }) }).then(response => response.json()).then(speechId);
}

function waitForAbort(signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

test("buffered continuations amortize the per-call cost without a short final fragment", () => {
  const text = Array.from({ length: 125 }, (_, index) => `word${index}`).join(" ") + ".";
  const pieces = planLiveSpeech(text, "plain");
  expect(pieces[0].text.split(/\s+/)).toHaveLength(8);
  expect(pieces.slice(1).every(piece => piece.text.split(/\s+/).length >= 36)).toBe(true);
  expect(pieces.map(piece => piece.text).join(" ")).toBe(text);
  expect(pieces.at(-1)?.padAfterSeconds).toBe(0);
  expect(pieces[0].padAfterSeconds).toBe(0.22);
  const punctuation = planLiveSpeech("A short opening clause, followed by a longer continuation, with a colon: inside the remaining text.", "plain", { noSplitUnderSeconds: 0 });
  expect(punctuation[1].text).toContain("continuation, with a colon:");
});

test("same-client Speak replaces active work without preempting other clients", async () => {
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" },
    health: async () => ({ warm: true }), cached: async text => text === "Cached." ? { ...audio, cached: true } : undefined,
    synthesize: async (text, signal) => {
      if (text === "Blocked.") { entered.resolve(); await waitForAbort(signal); aborted.resolve(); signal?.throwIfAborted(); }
      return audio;
    } });
  const url = `http://127.0.0.1:${live.server.port}`;
  const a = { Origin: "t3code://app" }, b = { Origin: "t3code-dev://app" };
  try {
    const first = await postSpeech(url, "Blocked.", a.Origin);
    await entered.promise;
    const cached = await postSpeech(url, "Cached.", b.Origin);
    const replacement = await postSpeech(url, "Replacement.", a.Origin);
    await aborted.promise;
    expect((await fetch(`${url}/v1/speak/${first}/piece/0`, { headers: a })).status).toBe(410);
    const replay = await fetch(`${url}/v1/speak/${cached}/piece/0`, { headers: b });
    expect(replay.headers.get("X-SpokenLayer-Cache")).toBe("hit");
    expect(await replay.text()).toBe("RIFF-test-audio");
    await fetch(`${url}/v1/speak/${cached}/play-end`, { method: "POST", headers: b });
    expect((await fetch(`${url}/v1/speak/${replacement}/piece/0`, { headers: a })).status).toBe(200);
  } finally { await live.stop(); }
});

for (const client of ["events", "piece/0", "none"]) test(`abandoned ${client} client releases active synthesis after grace`, async () => {
  const entered = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const live = createLiveServer({ port: 0, profile: "test", abandonGraceMs: 30,
    health: async () => ({ warm: true }), synthesize: async (_text, signal) => {
      entered.resolve(); await waitForAbort(signal); aborted.resolve(); signal?.throwIfAborted(); return audio;
    } });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const id = await postSpeech(url, "A request left behind.");
    await entered.promise;
    if (client === "events") {
      const response = await openEvents(`${url}/v1/speak/${id}/events`);
      expect(response.statusCode).toBe(200);
      response.destroy();
    } else if (client === "piece/0") {
      const controller = new AbortController();
      const pending = fetch(`${url}/v1/speak/${id}/piece/0`, { signal: controller.signal }).catch(() => {});
      await (await fetch(`${url}/v1/health`)).arrayBuffer();
      controller.abort();
      await pending;
    }
    await Promise.race([aborted.promise, new Promise((_, reject) => {
      const timeout = setTimeout(() => reject(new Error("abandoned synthesis held the queue")), 1000);
      aborted.promise.then(() => clearTimeout(timeout));
    })]);
    expect((await fetch(`${url}/v1/speak/${id}/piece/0`)).status).toBe(410);
  } finally { await live.stop(); }
});

function testWav(seconds: number) {
  const wav = Buffer.alloc(44 + Math.round(seconds * 24000) * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

test("prefetch caches only the opening using the same content hash as Speak", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-prefetch-test-"));
  const calls: string[] = [];
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("text" in body) || typeof body.text !== "string") {
      throw new Error("Missing daemon text");
    }
    calls.push(body.text);
    return Response.json({ audio_b64: testWav(1).toString("base64") });
  } });
  const synthesis = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Test reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 1000, cacheDir: dir, params: {} }, true, "wav");
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" },
    synthesize: synthesis.render, cached: synthesis.cached, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const body = JSON.stringify({ text: "**First words.** Second piece follows.", format: "markdown" });
    const post = (pathname: string) => fetch(url + pathname, {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    });
    const prefetch = await post("/v1/prefetch");
    expect(prefetch.status).toBe(202);
    expect(await prefetch.json()).toEqual({ status: "ready" });
    expect(calls).toEqual(["First words."]);
    const openingFiles = (await readdir(dir)).filter(name => name.endsWith(".wav"));
    expect(openingFiles).toHaveLength(1);

    const id = speechId(await (await post("/v1/speak")).json());
    const opening = await fetch(`${url}/v1/speak/${id}/piece/0`);
    expect(opening.status).toBe(200);
    expect(opening.headers.get("X-SpokenLayer-Cache")).toBe("hit");
    expect(Buffer.from(await opening.arrayBuffer())).toEqual(await readFile(path.join(dir, openingFiles[0])));
    const next = await fetch(`${url}/v1/speak/${id}/piece/1`);
    expect(next.headers.get("X-SpokenLayer-Cache")).toBe("miss");
    expect(calls).toEqual(["First words.", "Second piece follows."]);
  } finally { await live.stop(); await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});

test.each([false, true])("a daemon codec limit after prefetch keeps playback alive (persistent=%s)", async persistent => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-prefetch-limit-"));
  const text = "This opening is already in cache. By the workshop. This last sentence should play too.";
  const calls: string[] = [];
  let limited = false;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json() as { text: string };
    calls.push(body.text);
    if (body.text === "By the workshop." && (persistent || !limited)) {
      limited = true;
      return Response.json({ detail: "Synthesis failed: Qwen synthesis exceeded its limits on both attempts" }, { status: 500 });
    }
    return Response.json({ audio_b64: testWav(3.2).toString("base64") });
  } });
  const synthesis = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "e".repeat(64),
    referenceClip: "/test.wav", referenceText: "Reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 1000, cacheDir: dir, params: {} }, true, "wav");
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" },
    synthesize: synthesis.render, cached: synthesis.cached, health: async () => ({ warm: true }) });
  const root = `http://127.0.0.1:${live.server.port}/v1`;
  const signal = AbortSignal.timeout(4000);
  const postText = (endpoint: string) => fetch(root + endpoint, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, format: "plain" }), signal });
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await (await postText("/prefetch")).json()).toEqual({ status: "ready" });
    expect(calls).toEqual(["This opening is already in cache."]);
    const id = speechId(await (await postText("/speak")).json());
    const job = `${root}/speak/${id}`;
    const lease = await fetch(`${job}/events?playback=1`, { signal });
    expect(lease.status).toBe(200);
    const opening = await fetch(`${job}/piece/0`, { signal });
    expect(opening.headers.get("X-SpokenLayer-Cache")).toBe("hit");
    await opening.arrayBuffer();
    for (const index of [1, 2]) {
      const response = await fetch(`${job}/piece/${index}`, { signal });
      expect(response.status).toBe(persistent && index === 1 ? 422 : 200);
      if (response.status === 422) {
        expect(await response.json()).toMatchObject({ skip: true, reason: "generation-limit", index });
      } else {
        await response.arrayBuffer();
      }
    }
    expect((await fetch(`${job}/play-end`, { method: "POST", signal })).status).toBe(204);
    const events = await lease.text();
    expect(events.match(/event: piece-ready/g)).toHaveLength(persistent ? 2 : 3);
    const skips = log.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("live-speech: piece-skipped "));
    if (persistent) {
      const failure = events.match(/event: piece-failed\ndata: (.+)/);
      expect(failure).toBeTruthy();
      expect(JSON.parse(failure![1])).toMatchObject({ index: 1, reason: "generation-limit", excerpt: "By the workshop." });
      expect(skips).toEqual([`live-speech: piece-skipped ${JSON.stringify({
        jobId: id, index: 1, words: 3, reason: "generation-limit", attempts: 2,
      })}`]);
    } else {
      expect(skips).toEqual([]);
    }
    expect(events).toContain("event: done");
    expect(events).not.toContain("event: error");
    expect(calls.filter(text => text === "By the workshop.")).toHaveLength(2);
  } finally { log.mockRestore(); await live.stop(); await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});

test("prefetch replacement is per client and Speak takes the slot during speculative synthesis", async () => {
  const pending = new Map(["Original.", "Other client.", "Replacement.", "Speak."].map(text =>
    [text, { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }] as const));
  const calls: string[] = [];
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" },
    health: async () => ({ warm: true }), cached: async () => undefined,
    synthesize: async (text, signal) => {
      calls.push(text);
      const task = pending.get(text);
      if (!task) return audio;
      task.entered.resolve();
      await Promise.race([waitForAbort(signal), task.release.promise]);
      signal?.throwIfAborted();
      return audio;
    } });
  const url = `http://127.0.0.1:${live.server.port}`;
  const post = (pathname: string, client: string, text: string) => fetch(url + pathname, {
    method: "POST",
    headers: { "X-SpokenLayer-Client": client, "Content-Type": "application/json" },
    body: JSON.stringify({ text, format: "plain" }),
  });
  try {
    const original = post("/v1/prefetch", "one", "Original.");
    await pending.get("Original.")?.entered.promise;
    const other = post("/v1/prefetch", "two", "Other client.");
    await pending.get("Other client.")?.entered.promise;
    const replacement = post("/v1/prefetch", "one", "Replacement.");
    await pending.get("Replacement.")?.entered.promise;
    expect(await (await original).json()).toEqual({ status: "dropped" });
    pending.get("Other client.")?.release.resolve();
    expect(await (await other).json()).toEqual({ status: "ready" });

    const speech = await post("/v1/speak", "two", "Speak.");
    const id = speechId(await speech.json());
    await pending.get("Speak.")?.entered.promise;
    expect(await (await replacement).json()).toEqual({ status: "dropped" });
    const skipped = await post("/v1/prefetch", "one", "Skipped.");
    expect(skipped.status).toBe(202);
    expect(await skipped.json()).toEqual({ status: "skipped" });
    pending.get("Speak.")?.release.resolve();
    expect((await fetch(`${url}/v1/speak/${id}/piece/0`, {
      headers: { "X-SpokenLayer-Client": "two" },
    })).status).toBe(200);
    expect(calls).toEqual(["Original.", "Other client.", "Replacement.", "Speak."]);
  } finally { await live.stop(); }
});

test("duration retake runs once; two rejected takes produce skip status and piece-failed SSE, never audio", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-retake-test-"));
  const calls: string[] = [];
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body: unknown = await req.json();
    if (body === null || typeof body !== "object" || !("text" in body) || typeof body.text !== "string") throw new Error("Invalid test request");
    const { text } = body;
    calls.push(text);
    const seconds = text === "Bad piece." || (text === "Retry piece." && calls.filter(value => value === text).length === 1) ? 4 : 1;
    return Response.json({ audio_b64: testWav(seconds).toString("base64") });
  } });
  const synthesize = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Test reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 1000, cacheDir: dir, params: {} }, true, "wav");
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "short-first" }, synthesize: synthesize.render, cached: synthesize.cached, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const id = await postSpeech(url, "Bad piece. Retry piece. Good piece.");
    const events = await (await fetch(`${url}/v1/speak/${id}/events`)).text();
    expect(events).toContain("event: piece-failed\n");
    expect(events).toContain("event: done\n");
    expect([...events.matchAll(/event: piece-ready/g)]).toHaveLength(2);
    const failed = await fetch(`${url}/v1/speak/${id}/piece/0`);
    expect(failed.status).toBe(422);
    expect(failed.headers.get("Content-Type")).toBe("application/json");
    expect(await failed.json()).toMatchObject({ skip: true, reason: "duration", index: 0 });
    expect((await fetch(`${url}/v1/speak/${id}/piece/1`)).status).toBe(200);
    expect(calls.filter(text => text === "Bad piece.")).toHaveLength(2);
    expect(calls.filter(text => text === "Retry piece.")).toHaveLength(2);
    expect(calls.filter(text => text === "Good piece.")).toHaveLength(1);
    expect((await readdir(dir)).filter(name => name.endsWith(".wav"))).toHaveLength(2);
    expect((await fetch(`${url}/v1/speak/${id}/events`, { headers: { "Last-Event-ID": "4" } })).status).toBe(204);
  } finally { await live.stop(); await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});

test("cache uses resolved daemon identity and evicts least recently read audio within its byte cap", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-lru-test-"));
  let model = "model-a", calls = 0;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/health") return Response.json({ model_loaded: true, model_path: model });
    calls++;
    return Response.json({ audio_b64: testWav(1).toString("base64") });
  } });
  const synthesize = createLiveSynthesizer({ profile: "test", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Test reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 1000, cacheDir: dir, cacheMaxBytes: 100000, params: {} }, true, "wav");
  try {
    await synthesize("First piece.");
    const first = (await readdir(dir)).find(name => name.endsWith(".wav"))!;
    await synthesize("Second piece.");
    const second = (await readdir(dir)).find(name => name.endsWith(".wav") && name !== first)!;
    const { utimes, stat } = await import("node:fs/promises");
    await utimes(path.join(dir, second), new Date(0), new Date(0));
    expect((await synthesize("First piece.")).cached).toBe(true);
    await synthesize("Third piece.");
    expect(await Bun.file(path.join(dir, first)).exists()).toBe(true);
    expect(await Bun.file(path.join(dir, second)).exists()).toBe(false);
    const sizes = await Promise.all((await readdir(dir)).map(name => stat(path.join(dir, name)).then(value => value.size)));
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(100000);
    model = "model-b";
    await synthesize.health();
    expect((await synthesize("First piece.")).cached).toBe(false);
    expect(calls).toBe(4);
    const receipts = await Promise.all((await readdir(dir)).filter(name => name.endsWith(".json")).map(name => readFile(path.join(dir, name), "utf8")));
    expect(receipts.some(receipt => JSON.parse(receipt).model === "model-b")).toBe(true);
  } finally { await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});


test("round3 buffered boundaries retain sentences, clauses and paragraph pads", () => {
  const text = "Quick opening, followed by a sentence that introduces the main idea. " +
    "The next complete sentence explains why the listener needs enough audio to cover the following generation.\n\n" +
    "Another paragraph gives the client a natural place to pause before it continues with the rest of the answer. " +
    "The final sentence closes the answer without leaving a short fragment.";
  const pieces = planLiveSpeech(text, "plain", { noSplitUnderSeconds: 0 });
  expect(pieces.slice(1, -1).every(piece => /[.!?]["'”’)]*$/.test(piece.text))).toBe(true);
  expect(pieces.map(piece => piece.text).join(" ").replace(/\s+/g, " ")).toBe(text.replace(/\s+/g, " "));
  expect(pieces.some(piece => piece.padAfterSeconds >= 1 || piece.text.includes("\n\n"))).toBe(true);
  expect(planLiveSpeech("A short opening, then a simple closing sentence.", "plain", { noSplitUnderSeconds: 12 })).toHaveLength(1);
  const sentences = "Quick opening, " + Array.from({ length: 12 }, (_, index) =>
    `Sentence ${index} keeps a complete thought together for the listener.`).join(" ");
  const aligned = planLiveSpeech(sentences, "plain", { noSplitUnderSeconds: 0 });
  expect(aligned.length).toBeGreaterThanOrEqual(3);
  expect(aligned.slice(1, -1).every(piece => piece.text.endsWith("."))).toBe(true);

});

test("round3 cold warmup works again after a later daemon unload", async () => {
  let warm = false, calls = 0;
  const live = createLiveServer({ port: 0, profile: "test", health: async () => ({ warm }),
    warmup: async () => { calls++; warm = true; }, synthesize: async () => audio });
  const url = `http://127.0.0.1:${live.server.port}/v1/warmup`;
  try {
    await fetch(url, { method: "POST" });
    warm = false;
    await fetch(url, { method: "POST" });
    expect(calls).toBe(2);
  } finally { await live.stop(); }
});

test("round3 cached clients wait FIFO behind playback and queued SSE names the speaker", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" },
    health: async () => ({ warm: true }), synthesize: async () => audio, cached: async () => ({ ...audio, cached: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  const client = (id: string) => ({ "X-SpokenLayer-Client": id });
  const post = async (id: string) => speechId(await (await fetch(`${url}/v1/speak`, { method: "POST",
    headers: { ...client(id), "Content-Type": "application/json" }, body: JSON.stringify({ text: "Cached speech.", format: "plain" }) })).json());
  try {
    const a = await post("VoiceBar"), b = await post("Reader");
    const events = await fetch(`${url}/v1/speak/${b}/events`, { headers: client("Reader") });
    const reader = events.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("event: queued");
    expect(first).toContain('"position":1');
    expect(first).toContain('"speakingClient":"VoiceBar"');
    await reader.cancel();
    expect((await fetch(`${url}/v1/speak/${a}/piece/0`, { headers: client("VoiceBar") })).status).toBe(200);
    expect((await fetch(`${url}/v1/speak/${a}/play-end`, { method: "POST", headers: client("VoiceBar") })).status).toBe(204);
    expect((await fetch(`${url}/v1/speak/${b}/piece/0`, { headers: client("Reader") })).status).toBe(200);
  } finally { await live.stop(); }
});


test("native client Stop clears only its own queued work; replacement keeps FIFO", async () => {
  const calls: string[] = [];
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" },
    synthesize: async text => { calls.push(text); return audio; }, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  const headers = (client: string) => ({ "X-SpokenLayer-Client": client, "Content-Type": "application/json" });
  const post = async (client: string, text: string) => speechId(await (await fetch(`${url}/v1/speak`, {
    method: "POST", headers: headers(client), body: JSON.stringify({ text, format: "plain" }) })).json());
  const get = (client: string, id: string) => fetch(`${url}/v1/speak/${id}/piece/0`, { headers: headers(client) });
  try {
    const a = await post("a", "First."), b = await post("b", "Replaced."), c = await post("c", "Third.");
    const replacement = await post("b", "Last.");
    expect((await get("b", b)).status).toBe(410);
    expect((await get("a", a)).status).toBe(200);
    expect(calls).toEqual(["First."]);
    expect((await fetch(`${url}/v1/speak/${a}`, { method: "DELETE", headers: headers("b") })).status).toBe(403);
    await fetch(`${url}/v1/speak/${a}/play-end`, { method: "POST", headers: headers("a") });
    expect((await get("c", c)).status).toBe(200);
    await fetch(`${url}/v1/speak/${b}`, { method: "DELETE", headers: headers("b") });
    expect((await get("b", replacement)).status).toBe(410);
    expect(calls).toEqual(["First.", "Third."]);
    const after = await post("b", "After Stop.");
    await fetch(`${url}/v1/speak/${c}/play-end`, { method: "POST", headers: headers("c") });
    expect((await get("b", after)).status).toBe(200);
    expect(calls).toEqual(["First.", "Third.", "After Stop."]);
  } finally { await live.stop(); }
});

test("playback duration plus safety releases the next client without an acknowledgement", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" },
    synthesize: async () => ({ ...audio, durationSeconds: 0.12 }), health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const a = await postSpeech(url, "First.", "t3code://app");
    const b = await postSpeech(url, "Next.", "t3code-dev://app");
    const start = performance.now();
    expect((await fetch(`${url}/v1/speak/${a}/piece/0`, { headers: { Origin: "t3code://app" } })).status).toBe(200);
    expect((await fetch(`${url}/v1/speak/${b}/piece/0`, { headers: { Origin: "t3code-dev://app" } })).status).toBe(200);
    expect(performance.now() - start).toBeGreaterThanOrEqual(600);
  } finally { await live.stop(); }
});

test("playback SSE holds FIFO past the audio deadline and releases after disconnect", async () => {
  const nextStarted = Promise.withResolvers<void>();
  const grace = 80;
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" }, abandonGraceMs: grace,
    synthesize: async text => {
      if (text === "Next.") nextStarted.resolve();
      return { ...audio, durationSeconds: 0.12 };
    }, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  const a = { Origin: "t3code://app" }, b = { Origin: "t3code-dev://app" };
  let waiting: Promise<Response> | undefined;
  try {
    const first = await postSpeech(url, "First.", a.Origin);
    const stream = await openEvents(`${url}/v1/speak/${first}/events?playback=1`, a);
    expect(stream.statusCode).toBe(200);
    await new Promise<void>((resolve, reject) => {
      let events = "";
      stream.setEncoding("utf8");
      stream.on("data", chunk => {
        events += chunk;
        if (events.includes("event: done\n")) resolve();
      });
      stream.once("end", () => reject(new Error("SSE closed before done")));
      stream.once("error", reject);
    });
    const next = await postSpeech(url, "Next.", b.Origin);
    waiting = fetch(`${url}/v1/speak/${next}/piece/0`, { headers: b });
    expect((await fetch(`${url}/v1/speak/${first}/piece/0`, { headers: a })).status).toBe(200);
    const afterOldDeadline = Bun.sleep(750).then(() => "elapsed");
    expect(await Promise.race([nextStarted.promise.then(() => "released"), afterOldDeadline])).toBe("elapsed");
    const disconnected = performance.now();
    stream.destroy();
    expect((await waiting).status).toBe(200);
    expect(performance.now() - disconnected).toBeGreaterThanOrEqual(grace - 5);
    expect((await fetch(`${url}/v1/speak/${first}/piece/0`, { headers: a })).status).toBe(410);
  } finally {
    await live.stop();
    await waiting?.catch(() => {});
  }
});

test("playback SSE cannot hold FIFO past the absolute ceiling", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" }, playbackCeilingMs: 240,
    synthesize: async () => audio, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const first = await postSpeech(url, "First.", "t3code://app");
    const stream = await fetch(`${url}/v1/speak/${first}/events?playback=1`, { headers: { Origin: "t3code://app" } });
    const next = await postSpeech(url, "Next.", "t3code-dev://app");
    const response = await fetch(`${url}/v1/speak/${next}/piece/0`, { headers: { Origin: "t3code-dev://app" } });
    expect(response.status).toBe(200);
    const events = await stream.text();
    expect(events).toContain("event: done\n");
    expect(events).toContain("event: cancelled\n");
  } finally { await live.stop(); }
});

test("MP3 passthrough duration matches decoded duration and rejects incomplete frames", async () => {
  const process = Bun.spawn(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono",
    "-t", "1", "-codec:a", "libmp3lame", "-f", "mp3", "pipe:1"], { stdout: "pipe", stderr: "pipe" });
  const bytes = Buffer.from(await new Response(process.stdout).arrayBuffer());
  expect(await process.exited).toBe(0);
  expect(mp3DurationSeconds(bytes)).toBeCloseTo(1.056, 2);
  expect(mp3DurationSeconds(bytes.subarray(0, bytes.length - 10))).toBeUndefined();
  expect(mp3DurationSeconds(testWav(1))).toBeUndefined();
  expect(liveAttemptTimeoutMs("Tiny text.", 120000)).toBe(80000);
  expect(liveAttemptTimeoutMs("word ".repeat(100), 120000)).toBeGreaterThan(80000);
});

test("cached replay survives daemon downtime and cache initialization retries an early filesystem error", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-recover-test-"));
  let down = false, healthCalls = 0, synthesisCalls = 0;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/health") {
      healthCalls++;
      return down ? new Response(null, { status: 503 }) : Response.json({ model_loaded: true, model_path: "model-a" });
    }
    synthesisCalls++;
    return Response.json({ audio_b64: testWav(1).toString("base64") });
  } });
  const cacheDir = path.join(dir, "cache");
  const config = { profile: "test", referenceAudioSha256: "a".repeat(64), referenceClip: "/test.wav", referenceText: "Reference.",
    authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`, timeoutMs: 1000, cacheDir, params: {} };
  try {
    await writeFile(cacheDir, "early file obstacle");
    const synthesis = createLiveSynthesizer(config);
    await expect(synthesis("Same text.")).rejects.toThrow();
    await rm(cacheDir);
    const first = await synthesis("Same text.");
    expect(first.cached).toBe(false);
    down = true;
    const replay = await createLiveSynthesizer(config)("Same text.");
    expect(replay.cached).toBe(true);
    expect(replay.audio).toEqual(first.audio);
    expect(healthCalls).toBe(1);
    expect(synthesisCalls).toBe(1);
  } finally { await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});


test("daemon FIFO starts the next raw generation while the first piece is post-processing", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const calls: string[] = [];
  let firstComplete = false, overlapped = false;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body: unknown = await req.json();
    if (!body || typeof body !== "object" || !("text" in body) || typeof body.text !== "string") throw new Error("Invalid test text");
    calls.push(body.text);
    if (calls.length === 1) { entered.resolve(); await release.promise; }
    else overlapped = !firstComplete;
    return Response.json({ audio_b64: testWav(1).toString("base64") });
  } });
  const synthesis = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 1000, cacheDir: "/unused-test-cache", params: {} }, false, "wav");
  try {
    const first = synthesis.render("First piece.").then(value => { firstComplete = true; return value; });
    const second = synthesis.render("Second piece.");
    await entered.promise;
    expect(calls).toEqual(["First piece."]);
    release.resolve();
    const values = await Promise.all([first, second]);
    expect(calls).toEqual(["First piece.", "Second piece."]);
    expect(overlapped).toBe(true);
    expect(values.every(value => value.durationSeconds === 1)).toBe(true);
  } finally { release.resolve(); await daemon.stop(true); }
});

test("attempt deadlines bound even a stalled response body and retry only once", async () => {
  let calls = 0;
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    calls++;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"audio_b64":"'));
      req.signal.addEventListener("abort", () => { try { controller.close(); } catch {} }, { once: true });
    } }));
  } });
  const synthesis = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 50, cacheDir: "/unused-test-cache", params: {} }, false);
  try {
    await expect(synthesis("Stalled body.")).rejects.toThrow("duration failed twice");
    expect(calls).toBe(2);
  } finally { await daemon.stop(true); }
});


test("new Speak replaces its own playing audio while another queued client stays first", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "whole" },
    synthesize: async () => audio, health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  const a = { Origin: "t3code://app" }, b = { Origin: "t3code-dev://app" };
  try {
    const first = await postSpeech(url, "Playing.", a.Origin);
    expect((await fetch(`${url}/v1/speak/${first}/piece/0`, { headers: a })).status).toBe(200);
    const next = await postSpeech(url, "Waiting.", b.Origin);
    const replacement = await postSpeech(url, "Replace playing.", a.Origin);
    expect((await fetch(`${url}/v1/speak/${first}/piece/0`, { headers: a })).status).toBe(410);
    expect((await fetch(`${url}/v1/speak/${next}/piece/0`, { headers: b })).status).toBe(200);
    await fetch(`${url}/v1/speak/${next}/play-end`, { method: "POST", headers: b });
    expect((await fetch(`${url}/v1/speak/${replacement}/piece/0`, { headers: a })).status).toBe(200);
  } finally { await live.stop(); }
});


test("round4 R1 per-piece start margins prevent fallback overlap", async () => {
  const live = createLiveServer({ port: 0, profile: "test", plan: { policy: "breathing", sentencePauseSeconds: 0 },
    synthesize: async () => ({ ...audio, durationSeconds: 0.01 }), health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const text = "One here now. Two here now. Three here now. Four here now. Five here now. Six here now.";
    const pieces = planLiveSpeech(text, "plain", { policy: "breathing", sentencePauseSeconds: 0 });
    const a = await postSpeech(url, text, "t3code://app");
    const b = await postSpeech(url, "Other app.", "t3code-dev://app");
    const started = performance.now();
    await Promise.all(pieces.map(piece => fetch(`${url}/v1/speak/${a}/piece/${piece.index}`, { headers: { Origin: "t3code://app" } })));
    const earliestEnd = performance.now() - started + pieces.reduce((ms, piece) => ms + 150 + 10 + piece.padAfterSeconds * 1000, 0);
    const next = await fetch(`${url}/v1/speak/${b}/piece/0`, { headers: { Origin: "t3code-dev://app" } });
    expect(next.status).toBe(200);
    expect(performance.now() - started).toBeGreaterThanOrEqual(earliestEnd);
  } finally { await live.stop(); }
});

test("round4 R2 short paragraphs fill continuation targets without losing paragraph pads", () => {
  const text = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} has one short sentence in it.`).join("\n\n");
  const plan = planLiveSpeech(text, "plain", { noSplitUnderSeconds: 0 });
  expect(plan.slice(1, -1).every(piece => predictLiveSeconds(piece.text) >= 13.5)).toBe(true);
  expect(plan.length).toBeLessThan(6);
  const internal = plan.reduce((sum, piece) => sum + (piece.text.match(/\n\s*\n/g)?.length ?? 0), 0);
  const external = plan.filter(piece => piece.padAfterSeconds >= 1).length;
  expect(internal + external).toBe(11);
});

test("round4 R3 openings use complete clauses and merge tiny openings", () => {
  const options = { noSplitUnderSeconds: 0 };
  expect(planLiveSpeech("The server now queues speech from every client on this machine. It never preempts another app.", "plain", options)[0].text)
    .toBe("The server now queues speech from every client on this machine.");
  expect(planLiveSpeech("Speech and audio are both queued in order now. That is the rule.", "plain", options)[0].text)
    .toBe("Speech and audio are both queued in order now.");
  for (const text of ["Yes, the queue is first in first out across every client on this machine and it never preempts.",
    "Quick opening, followed by several complete thoughts for the listener. Another sentence follows.",
    "Done. The server queues every client safely on this machine."]) {
    const opening = planLiveSpeech(text, "plain", options)[0].text;
    expect(opening.split(/\s+/).length).toBeGreaterThanOrEqual(4);
  }
});

test("round4 R8 default keeps speech predicted at twelve seconds whole", () => {
  const text = "The server now queues speech from every client on this machine. It never preempts another app.";
  expect(predictLiveSeconds(text)).toBeLessThanOrEqual(12);
  expect(planLiveSpeech(text, "plain")).toHaveLength(1);
});

test("round4 F4 lazy fetching after synthesis keeps the playing job alive", async () => {
  const plan = { policy: "breathing", sentencePauseSeconds: 0 } satisfies import("../src/plan/live.js").LivePlanOptions;
  const live = createLiveServer({ port: 0, profile: "test", plan, abandonGraceMs: 20,
    synthesize: async () => ({ ...audio, durationSeconds: 0.08 }), health: async () => ({ warm: true }) });
  const url = `http://127.0.0.1:${live.server.port}`;
  try {
    const id = await postSpeech(url, "First sentence here. Second sentence here. Third sentence here.");
    await (await fetch(`${url}/v1/speak/${id}/events`)).text();
    for (let index = 0; index < 3; index++) {
      const response = await fetch(`${url}/v1/speak/${id}/piece/${index}`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      // Simulated playback before asking for the next piece, beyond the abandon grace.
      await new Promise(resolve => setTimeout(resolve, 80));
    }
  } finally { await live.stop(); }
});

test("round4 F5 unpunctuated continuations never exceed thirty predicted seconds", () => {
  const text = Array.from({ length: 450 }, (_, index) => `word${index}`).join(" ");
  const plan = planLiveSpeech(text, "plain");
  expect(plan.length).toBeGreaterThan(4);
  expect(plan.every(piece => predictLiveSeconds(piece.text) <= 30)).toBe(true);
  expect(plan.map(piece => piece.text).join(" ")).toBe(text);
});

test("round4 F6 unseen daemon queue wait gets an allowance and a full-timeout retry", () => {
  expect(liveAttemptTimeoutMs("Tiny text.", 120000)).toBe(80000);
  expect(liveAttemptTimeoutMs("Tiny text.", 120000, 1)).toBe(120000);
});

test("round4 R2 grouped paragraphs contain an actual one-second internal silence and replay", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "live-paragraph-test-"));
  const texts: string[] = [];
  const daemon = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body: unknown = await req.json();
    if (body === null || typeof body !== "object" || !("text" in body) || typeof body.text !== "string") throw new Error("Invalid test request");
    texts.push(body.text);
    const tone = testWav(1);
    for (let sample = 44; sample < tone.length; sample += 2) tone.writeInt16LE(1000, sample);
    return Response.json({ audio_b64: tone.toString("base64") });
  } });
  const synthesis = createLiveSynthesizer({ profile: "test", model: "test-model", referenceAudioSha256: "a".repeat(64),
    referenceClip: "/test.wav", referenceText: "Reference.", authToken: "test-only", daemonUrl: `http://127.0.0.1:${daemon.port}`,
    timeoutMs: 1000, cacheDir: dir, params: {} }, true, "wav");
  try {
    const text = "First paragraph here.\n\nSecond paragraph here.";
    const result = await synthesis(text);
    expect(texts).toEqual(["First paragraph here.", "Second paragraph here."]);
    expect(result.durationSeconds).toBeCloseTo(3, 2);
    const middle = result.audio.subarray(result.audio.length - 24000 * 2 * 2, result.audio.length - 24000 * 2);
    expect(middle.every(byte => byte === 0)).toBe(true);
    const replay = await synthesis(text);
    expect(replay.cached).toBe(true);
    expect(replay.audio).toEqual(result.audio);
    expect(texts).toHaveLength(2);
  } finally { await daemon.stop(true); await rm(dir, { recursive: true, force: true }); }
});
