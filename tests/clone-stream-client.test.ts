import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startCloneStream, type CloneAudio } from "../src/backends/clone-stream-client";
import { type StubScenario } from "./fixtures/voicelayer-stream/scripts/clone-stream-stub";
import { isUuidV4, samplesToMs } from "./fixtures/voicelayer-stream/src/streaming/contract";

type Options = Parameters<typeof startCloneStream>[0];
const authToken = "fixture-only";
const body = { text: "one two three", reference_text: "unused", reference_wav: "unused.wav" };
const pace = 0.12;
let child: ReturnType<typeof Bun.spawn>;
let daemonUrl: string;
beforeAll(async () => {
  const stubProcess = Bun.spawn([process.execPath, import.meta.dir + "/fixtures/voicelayer-stream/scripts/clone-stream-stub.ts",
    "--port", "0", "--pace", String(pace), "--token", authToken], { stdout: "pipe", stderr: "ignore" });
  child = stubProcess;
  const reader = stubProcess.stdout.getReader();
  const deadline = setTimeout(() => void reader.cancel(), 4000);
  try {
    let banner = "";
    while (!banner.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("Stub exited or missed its startup deadline");
      banner += new TextDecoder().decode(value);
    }
    const url = banner.match(/listening on (http:\/\/[^ ]+)/)?.[1];
    if (!url) throw new Error("Invalid stub banner");
    daemonUrl = url;
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
});
afterAll(async () => {
  if (!child) return;
  child.kill();
  const deadline = setTimeout(() => child.kill("SIGKILL"), 2000);
  try { await child.exited; } finally { clearTimeout(deadline); }
});

function stub(scenario: StubScenario, options: Partial<Options> = {}) {
  const audio: CloneAudio[] = [];
  const first = Promise.withResolvers<void>();
  const stream = startCloneStream({
    daemonUrl, authToken, body,
    fetchImpl: (url, init) => {
      const headers = new Headers(init.headers);
      if (init.method === "POST") headers.set("X-Stub-Scenario", scenario);
      return fetch(url, { ...init, headers });
    },
    ...options,
    onAudio(frame) { audio.push(frame); first.resolve(); options.onAudio?.(frame); },
  });
  return { ...stream, audio, first: first.promise };
}

test("normal stub delivers contiguous typed PCM and each attempt has a fresh UUIDv4", async () => {
  const normal = stub("ok");
  const end = await normal.done;
  expect(normal.audio.length).toBeGreaterThan(1);
  let samples = 0;
  normal.audio.forEach(({ seq, sampleOffset, pcm }, i) => {
    expect(seq).toBe(i);
    expect(sampleOffset).toBe(samples);
    expect(pcm).toBeInstanceOf(Int16Array);
    samples += pcm.length;
  });
  expect(samples).toBe(28_800);
  expect(end).toMatchObject({ status: "ok", total_samples: samples, duration_ms: samplesToMs(samples) });
  const next = stub("ok");
  expect(isUuidV4(normal.requestId) && isUuidV4(next.requestId)).toBe(true);
  expect(next.requestId).not.toBe(normal.requestId);
  await next.done;
});
test.each([
  ["error", "error", "stub synthesis error"],
  ["engine-stopped", "cancelled", "engine_stopped"],
  ["runaway", "runaway_cut", "duration_cap"],
] as const)("%s returns the daemon terminal fields", async (scenario, status, reason) => {
  const stream = stub(scenario);
  const end = await stream.done;
  expect(end).toMatchObject({ status, reason });
  expect(end.total_samples).toBe(stream.audio.reduce((sum, f) => sum + f.pcm.length, 0));
  if (status === "runaway_cut") expect(end.cut_at_sample).toBe(end.total_samples);
  else expect(stream.audio.length).toBe(2);
});
test("engine-gone reports truncated stream and unavailable reports admission status", async () => {
  await expect(stub("engine-gone").done).rejects.toMatchObject({ kind: "protocol", message: "Stream closed without end" });
  await expect(stub("unavailable").done).rejects.toMatchObject({ kind: "http", status: 503 });
});
test("slow-first-frame exceeds the generating deadline on the paced stub", async () => {
  const scaled = { now: () => performance.now() / pace, schedule(callback: () => void, ms: number) {
    const timer = setTimeout(callback, Math.ceil(ms * pace));
    return () => clearTimeout(timer);
  } };
  await expect(stub("slow-first-frame", { clock: scaled }).done).rejects.toMatchObject({ kind: "timeout", message: "Timed out waiting for first audio" });
});
const longBody = { ...body, text: "word ".repeat(80) };
test.each(["ok", "slow-cancel"] as const)("%s DELETE midstream fences client delivery", async scenario => {
  const stream = stub(scenario, { body: longBody });
  await stream.first;
  await stream.cancel();
  const countAtReply = stream.audio.length;
  expect(await stream.done).toMatchObject({ status: "cancelled", reason: "client" });
  expect(stream.audio.length).toBe(countAtReply);
  expect(countAtReply).toBeGreaterThan(0);
});
test("DELETE before POST exercises the real stub tombstone", async () => {
  const releasePost = Promise.withResolvers<void>();
  const stream = stub("ok", { fetchImpl: async (url, init) => {
    if (init.method === "POST") await releasePost.promise;
    return fetch(url, init);
  } });
  try { await stream.cancel(); } finally { releasePost.resolve(); }
  expect(await stream.done).toMatchObject({ status: "cancelled", reason: "client", total_samples: 0 });
  expect(stream.audio).toHaveLength(0);
});
test("interactive preempts batch without retrying; promoting a prefetch preserves the request", async () => {
  const batch = stub("ok", { priority: "batch", body: longBody });
  await batch.first;
  const interactive = stub("ok");
  expect(await batch.done).toMatchObject({ status: "cancelled", reason: "preempted" });
  expect((await interactive.done).status).toBe("ok");
  const prefetch = stub("ok", { priority: "prefetch" });
  await prefetch.first;
  await prefetch.promote();
  const next = stub("ok");
  expect((await prefetch.done).status).toBe("ok");
  expect((await next.done).status).toBe("ok");
});
test("disconnect sends DELETE for this attempt and frees the worker", async () => {
  const abort = new AbortController();
  const deletes: string[] = [];
  const stream = stub("ok", { body: longBody, signal: abort.signal, fetchImpl: (url, init) => {
    if (init.method === "DELETE") deletes.push(url);
    return fetch(url, init);
  } });
  await stream.first;
  abort.abort();
  await expect(stream.done).rejects.toMatchObject({ kind: "disconnect" });
  expect(deletes).toEqual([daemonUrl + "/synthesize/" + stream.requestId]);
  expect((await stub("ok").done).status).toBe("ok");
});

const localServers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => { await Promise.all(localServers.splice(0).map(server => server.stop(true))); });
const frame = (value: object) => JSON.stringify(value) + "\n";
const start = (id: string, state = "generating") => ({
  type: "start", request_id: id.toUpperCase(), sample_rate: 24000, channels: 1, format: "s16le", queue_position: 0, state,
});
const audio = { type: "audio", seq: 0, sample_offset: 0, samples: 2, pcm: "AID/fw==" };
const end = (samples: number) => ({ type: "end", status: "ok", duration_ms: samples / 24, total_samples: samples });

// Drive network writes one at a time and observe each parsed frame via the next deadline registration.
function wire(transform?: Transformer<Uint8Array, Uint8Array>, options: {
  signal?: AbortSignal; drain?: Promise<void>; failFirstDelete?: boolean;
} = {}) {
  let now = 0;
  let alarm: { at: number; fire(): void } | undefined;
  let armed = Promise.withResolvers<void>();
  const clock = {
    now: () => now,
    schedule(fire: () => void, ms: number) {
      alarm = { at: now + ms, fire };
      armed.resolve();
      armed = Promise.withResolvers<void>();
      return () => { alarm = undefined; };
    },
  };
  const posted = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const deletes: string[] = [];
  const server = Bun.serve({ hostname: "localhost", port: 0, async fetch(request) {
    if (request.headers.get("authorization") !== "Bearer " + authToken) return new Response(null, { status: 401 });
    if (request.method === "DELETE") {
      deletes.push(new URL(request.url).pathname);
      if (options.failFirstDelete && deletes.length === 1) return new Response(null, { status: 503 });
      return Response.json({ state: "running" });
    }
    const fields = await request.json() as Record<string, unknown>;
    expect(fields).toMatchObject({ ...body, stream: true, priority: "interactive" });
    const stream = new ReadableStream<Uint8Array>({ start(controller) { posted.resolve(controller); } });
    return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
  } });
  localServers.push(server);
  const received: CloneAudio[] = [];
  const deleteAfterDisconnect: boolean[] = [];
  let postSignal: AbortSignal | null | undefined;
  const heard = Promise.withResolvers<void>();
  const stream = startCloneStream({
    daemonUrl: server.url.origin, body, authToken, clock,
    signal: options.signal,
    onAudio(f) { received.push(f); heard.resolve(); return options.drain; },
    fetchImpl: async (url, init) => {
      if (init.method === "POST") postSignal = init.signal;
      if (init.method === "DELETE") deleteAfterDisconnect.push(postSignal?.aborted === true);
      const response = await fetch(url, init);
      if (init.method !== "POST" || !transform) return response;
      return new Response(response.body!.pipeThrough(new TransformStream(transform)), { headers: response.headers });
    },
  });
  const write = async (text: string) => (await posted.promise).enqueue(new TextEncoder().encode(text));
  return { ...stream, deletes, deleteAfterDisconnect, received, write, heard: heard.promise,
    async send(value: object) {
      const parsed = armed.promise;
      await write(frame(value));
      await parsed;
    },
    async close() { (await posted.promise).close(); },
    advance(ms: number) { now += ms; if (alarm && now >= alarm.at) alarm.fire(); },
  };
}
test("queued heartbeats allow a long wait before loading and generating", async () => {
  const s = wire();
  await s.send(start(s.requestId, "queued"));
  for (let i = 0; i < 3; i++) {
    s.advance(4500);
    // If a naive clock expired, surface its failure instead of waiting for another frame.
    await Promise.race([s.done, s.send({ type: "state", request_id: s.requestId, state: "queued", queue_position: 1 })]);
  }
  await s.send({ type: "state", request_id: s.requestId, state: "loading" });
  s.advance(4000);
  await s.send({ type: "state", request_id: s.requestId, state: "loading" });
  s.advance(3500);
  await s.send({ type: "state", request_id: s.requestId, state: "generating" });
  s.advance(2000);
  await s.send(audio);
  await s.write(frame(end(2)));
  await s.close();
  expect((await s.done).status).toBe("ok");
  expect([...s.received[0].pcm]).toEqual([-32768, 32767]);
  expect(s.deletes).toHaveLength(0);
});
test.each(["start", "queued", "loading", "generating", "audio"] as const)("%s timeout sends DELETE before the typed failure", async phase => {
  const s = wire();
  if (phase === "start") {
    s.advance(2001);
  } else {
    await s.send(start(s.requestId, phase === "audio" ? "generating" : phase));
    if (phase === "audio") await s.send(audio);
    if (phase === "loading" || phase === "generating") {
      const heartbeat = { type: "state", state: phase, request_id: s.requestId };
      const step = phase === "loading" ? 4000 : 1000;
      for (let i = 0; i < 2; i++) { s.advance(step); await s.send(heartbeat); }
      s.advance(phase === "loading" ? 2001 : 1001);
    } else s.advance(5001);
  }
  await expect(s.done).rejects.toMatchObject({ kind: "timeout" });
  expect(s.deletes).toEqual(["/synthesize/" + s.requestId]);
});

test("failed DELETE disconnects the queued POST and allows a second cancel", async () => {
  const s = wire(undefined, { failFirstDelete: true });
  const done = s.done.catch(error => error);
  await s.send(start(s.requestId, "queued"));
  await expect(s.cancel()).rejects.toMatchObject({ kind: "http", status: 503 });
  try {
    expect(await Promise.race([done, Bun.sleep(500).then(() => "still connected")])).toMatchObject({ kind: "disconnect" });
    await s.cancel();
    expect(s.deleteAfterDisconnect).toEqual([false, true]);
    expect(s.deletes).toEqual(Array(2).fill("/synthesize/" + s.requestId));
  } finally { s.advance(5001); await done; }
});

test("abort interrupts an unresolved audio drain and cleans up the POST", async () => {
  const abort = new AbortController();
  const drain = Promise.withResolvers<void>();
  const s = wire(undefined, { signal: abort.signal, drain: drain.promise });
  const done = s.done.catch(error => error);
  await s.write(frame(start(s.requestId)) + frame(audio) + frame({ ...audio, seq: 1, sample_offset: 2 }));
  await s.heard;
  abort.abort();
  try {
    expect(await Promise.race([done, Bun.sleep(500).then(() => "still draining")])).toMatchObject({ kind: "disconnect" });
    expect(s.received.map(f => f.seq)).toEqual([0]);
    expect(s.deletes).toEqual(["/synthesize/" + s.requestId]);
  } finally { drain.resolve(); await done; }
});

test("local drain suspends the frame clock and resumes with a fresh deadline", async () => {
  const drain = Promise.withResolvers<void>();
  const s = wire(undefined, { drain: drain.promise });
  const done = s.done.catch(error => error);
  await s.write(frame(start(s.requestId)) + frame(audio));
  await s.heard;
  s.advance(31_000);
  drain.resolve();
  await s.write(frame(end(2)));
  expect(await done).toMatchObject({ status: "ok" });
});

test("cancel discards already buffered PCM after the DELETE reply", async () => {
  const buffered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const s = wire({ async transform(chunk, controller) {
    if (hold) { buffered.resolve(); await release.promise; }
    controller.enqueue(chunk);
  } });
  await s.send(start(s.requestId));
  await s.send(audio);
  hold = true;
  await s.write(frame({ ...audio, seq: 1, sample_offset: 2 }));
  await buffered.promise;
  try { await s.cancel(); } finally { release.resolve(); }
  await s.write(frame({ ...end(4), status: "cancelled", reason: "client" }));
  await s.close();
  expect(await s.done).toMatchObject({ status: "cancelled", total_samples: 4 });
  expect(s.received.map(f => f.seq)).toEqual([0]);
});
test("split NDJSON lines decode incrementally, including before EOF", async () => {
  const s = wire({ transform(chunk, controller) {
    for (let i = 0; i < chunk.length; i += 7) controller.enqueue(chunk.subarray(i, i + 7));
  } });
  await s.write(frame(start(s.requestId)) + frame(audio));
  await s.heard;
  await s.write(frame(end(2)));
  expect(s.received[0].pcm).toEqual(new Int16Array([-32768, 32767]));
  await s.close();
  expect((await s.done).status).toBe("ok");
});
test.each([
  ["seq gap", () => [{ ...audio, seq: 1 }]],
  ["offset gap", () => [{ ...audio, sample_offset: 1 }]],
  ["after end", () => [end(0), audio]],
  ["second end", () => [end(0), end(0)]],
  ["second start", (id: string) => [start(id)]],
  ["backward state", (id: string) => [{ type: "state", state: "loading", request_id: id }]],
  ["state after audio", (id: string) => [audio, { type: "state", state: "generating", request_id: id }]],
  ["wrong request", () => [{ type: "state", state: "generating", request_id: crypto.randomUUID() }]],
  ["bad base64", () => [{ ...audio, pcm: "oops!!" }]],
  ["bad cut", () => [{ ...end(0), status: "runaway_cut", reason: "duration_cap", cut_at_sample: 1 }]],
] as const)("rejects %s and cleans up the request", async (_label, frames) => {
  const s = wire();
  await s.write([start(s.requestId), ...frames(s.requestId)].map(frame).join(""));
  await s.close();
  const failure = await s.done.catch(error => error);
  expect(failure).toMatchObject({ kind: "protocol" });
  expect(s.deleteAfterDisconnect).toEqual([false]);
  expect(s.deletes).toEqual(["/synthesize/" + s.requestId]);
});

test("end completes the request even when the daemon holds the connection open", async () => {
  let deletes = 0;
  const pcm = Buffer.alloc(480).toString("base64");
  const server = Bun.serve({ port: 0, async fetch(req) {
    if (req.method === "DELETE") { deletes++; return new Response(null, { status: 200 }); }
    const { request_id } = await req.json() as { request_id: string };
    const frames = [
      { type: "start", request_id, sample_rate: 24_000, channels: 1, format: "s16le", queue_position: 0, state: "generating" },
      { type: "audio", seq: 0, sample_offset: 0, samples: 240, pcm },
      { type: "end", status: "ok", total_samples: 240, duration_ms: 10 },
    ];
    const encoded = new TextEncoder().encode(frames.map(frame => JSON.stringify(frame) + "\n").join(""));
    return new Response(new ReadableStream({ start: controller => controller.enqueue(encoded) }),
      { headers: { "content-type": "application/x-ndjson" } });
  } });
  try {
    const started = performance.now();
    const end = await startCloneStream({ daemonUrl: `http://localhost:${server.port}`, authToken, body, onAudio() {} }).done;
    expect(end.status).toBe("ok");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(deletes).toBe(0);
  } finally {
    server.stop(true);
  }
});
