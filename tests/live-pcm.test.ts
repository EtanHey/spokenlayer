import { afterAll, beforeAll, expect, test } from "bun:test";
import { connect } from "node:net";
import { once } from "node:events";
import { clonePcmSource, createPcmRead } from "../src/live/pcm-read";
import { createLiveServer } from "../src/live/server";
import { startCloneStream } from "../src/backends/clone-stream-client";
import { stubSignal, type StubScenario } from "./fixtures/voicelayer-stream/scripts/clone-stream-stub";

async function stopChild(child: ReturnType<typeof Bun.spawn>) {
  child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  try { await child.exited; } finally { clearTimeout(timer); }
}
async function launchStub(pace: number, queueHeartbeats = true) {
  const proc = Bun.spawn([process.execPath, import.meta.dir + "/fixtures/voicelayer-stream/scripts/clone-stream-stub.ts",
    "--port", "0", "--pace", String(pace), ...(queueHeartbeats ? [] : ["--no-queue-heartbeats"])], { stdout: "pipe", stderr: "ignore" });
  const reader = proc.stdout.getReader();
  const timer = setTimeout(() => void reader.cancel(), 3000);
  try {
    let banner = "";
    while (!banner.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Stub did not start");
      banner += new TextDecoder().decode(chunk.value);
    }
    const url = banner.match(/listening on (http:\/\/[^ ]+)/)?.[1];
    if (!url) throw new Error("Missing stub URL");
    return { url, stop: () => stopChild(proc) };
  } catch (error) { await stopChild(proc); throw error; }
  finally { clearTimeout(timer); reader.releaseLock(); }
}
let stub: Awaited<ReturnType<typeof launchStub>>;
beforeAll(async () => { stub = await launchStub(1); });
afterAll(async () => { await stub?.stop(); });

const playbackFormat = "pcm-ndjson-v1";
function service(lookahead = true, scenario: StubScenario | ((text: string) => StubScenario) = "ok",
  policy: "breathing" | "whole" = "breathing", daemonUrl = stub.url, onDelete?: () => Promise<Response>) {
  const calls: { id: string; method: string; text?: string; priority?: string }[] = [];
  const completions: ReturnType<typeof startCloneStream>["done"][] = [];
  const blocked = Promise.withResolvers<number>();
  const patched = Promise.withResolvers<{ state: string; priority: string }>();
  const live = createLiveServer({ port: 0, profile: "fixture", plan: { policy },
    abandonGraceMs: 700, synthesize: async () => { throw new Error("Unexpected legacy synthesis"); }, health: async () => ({ warm: true }),
    pcm: { lookahead, start: (text, priority, onAudio, onStart, signal) => {
      const attempt = startCloneStream({
        daemonUrl, authToken: "fixture", body: { text }, priority, onStart, signal,
        onAudio(frame) {
          const space = onAudio(frame);
          if (space) blocked.resolve((frame.sampleOffset + frame.pcm.length) * 2);
          return space;
        },
        fetchImpl: async (url, init) => {
          const body = init.method === "POST" ? JSON.parse(String(init.body)) : {};
          calls.push({ id: body.request_id ?? url.split("/").pop(), method: init.method!, text: body.text, priority: body.priority });
          if (init.method === "DELETE" && onDelete) return onDelete();
          const headers = new Headers(init.headers);
          headers.set("X-Stub-Scenario", typeof scenario === "string" ? scenario : scenario(text));
          const res = await fetch(url, { ...init, headers });
          if (init.method === "PATCH") patched.resolve(await res.clone().json() as { state: string; priority: string });
          return res;
        },
      });
      completions.push(attempt.done);
      return attempt;
    } },
  });
  const api = (path: string, method = "GET", owner = "desktop", body?: object) =>
    fetch(`http://localhost:${live.server.port}/v1/${path}`, { method, signal: AbortSignal.timeout(15_000),
      headers: { "Content-Type": "application/json", "X-SpokenLayer-Client": owner },
      body: body ? JSON.stringify(body) : undefined });
  const create = async (text: string, owner = "desktop") => {
    const res = await api("speak", "POST", owner, { text, format: "plain", playbackFormat });
    expect(res.status).toBe(202);
    const job = await res.json() as { id: string; playbackFormat?: string };
    expect(job.playbackFormat).toBe(playbackFormat);
    return "speak/" + job.id;
  };
  return { ...live, calls, api, create, completions, blocked: blocked.promise, patched: patched.promise };
}

async function* records(res: Response) {
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/x-ndjson");
  let pending = "";
  for await (const chunk of res.body!.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) yield JSON.parse(line);
  }
  expect(pending).toBe("");
}

test.each([true, false])("three pieces share one sample clock with lookahead %s", async lookahead => {
  const s = service(lookahead);
  try {
    const started = performance.now();
    let firstMs = 0;
    const path = await s.create("Hello there. Second piece. Third piece.");
    let seq = 0, cursor = 0, lastEnd = 0, lastIndex = -1, withPads = 0;
    const afterPads = [], remaining = [], pieceGaps = [];
    let pieceFirst = 0, pieceOffset = 0;
    const gaps = [], starts = [], ends = [], pads = [];
    let terminal = 0;
    for await (const r of records(await s.api(path + "/stream"))) {
      const at = performance.now();
      expect(r.seq).toBe(seq++);
      expect(r.sample_offset).toBe(cursor);
      if (!r.seq) expect(r).toMatchObject({ type: "read-start", version: 1, sample_rate: 24000, channels: 1, format: "s16le" });
      if (r.type === "piece-start") starts.push(r.index);
      if (r.type === "piece-end") ends.push(r.index);
      if (r.type === "pad") { pads.push(r.index); withPads += r.seconds * 1000; }
      if (r.type === "audio") {
        expect(Buffer.from(r.pcm, "base64").byteLength).toBe(2 * r.samples);
        expect(r.samples).toBeGreaterThan(0);
        expect(r.samples).toBeLessThanOrEqual(4800);
        if (lastIndex === -1) {
          firstMs = Math.round(at - started);
          expect(r.samples).toBe(4800);
          expect(s.calls.filter(c => c.method === "POST")).toHaveLength(lookahead ? 2 : 1);
        }
        if (lastIndex >= 0 && r.index !== lastIndex) {
          gaps.push(Math.max(0, at - lastEnd));
          pieceGaps.push(Math.round(at - pieceFirst - (cursor - pieceOffset) / 24));
          remaining.push(Math.round(withPads - at));
          afterPads.push(Math.max(0, Math.round(at - withPads)));
        }
        if (lastIndex !== r.index) { pieceFirst = at; pieceOffset = cursor; }
        withPads = Math.max(at, withPads) + r.samples / 24;
        lastEnd = Math.max(at, lastEnd) + r.samples / 24;
        lastIndex = r.index;
        cursor += r.samples;
      }
      if (r.type === "read-end") { terminal++; expect(r.status).toBe("ok"); }
      else expect(terminal).toBe(0);
    }
    expect(terminal).toBe(1);
    expect(starts).toEqual([0, 1, 2]);
    expect(ends).toEqual(starts);
    expect(pads).toContain(0);
    expect(cursor).toBe(57_600);
    console.log("real-time stub: lookahead", lookahead, "first PCM (ms)", firstMs, "excess join gaps (ms)", gaps.map(Math.round),
      "first-to-first excess", pieceGaps, "including plan pads", afterPads, "playable ms remaining at next arrival", remaining);
    expect((await s.api(path + "/play-end", "POST")).status).toBe(204);
  } finally { await s.stop(); }
}, 15_000);

// Stop after the first upstream frame, including both records already on the wire.
async function firstStubFrame(lines: ReturnType<typeof records>) {
  let first;
  do { first = (await lines.next()).value; } while (first.type !== "audio");
  expect(first.samples).toBe(4800);
  expect((await lines.next()).value).toMatchObject({ type: "audio", sample_offset: 4800, samples: 7680 - 720 - 4800 });
}

test("job DELETE fences running and queued UUIDs, including during replacement", async () => {
  const s = service();
  try {
    const old = await s.create("First piece. Another piece. Third piece.");
    const lines = records(await s.api(old + "/stream"));
    await firstStubFrame(lines);
    const posts = s.calls.filter(c => c.method === "POST");
    expect(posts).toHaveLength(2);
    expect((await s.api(old + "/stream", "DELETE", "stranger")).status).toBe(403);
    expect((await s.api(old + "/stream", "DELETE")).status).toBe(204);
    const afterStop = [];
    for await (const r of lines) afterStop.push(r);
    expect(afterStop.map(r => [r.type, r.status])).toEqual([["read-end", "cancelled"]]);
    expect(s.calls.filter(c => c.method === "DELETE").map(c => c.id).sort()).toEqual(posts.map(c => c.id).sort());

    const next = await s.create("Fresh.");
    const nextLines = records(await s.api(next + "/stream"));
    expect((await nextLines.next()).value.type).toBe("read-start");
    expect((await s.api(old + "/stream", "DELETE")).status).toBe(204);
    expect((await s.api(old + "/play-end", "POST")).status).toBe(204);
    const result = [];
    for await (const r of nextLines) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok" });
    expect(result.some(r => r.type === "audio")).toBe(true);
  } finally { await s.stop(); }
});

test("a playback SSE lease holds FIFO across synthesis EOF until the owner acknowledges drain", async () => {
  const s = service();
  try {
    const first = await s.create("First.");
    const lease = await s.api(first + "/events?playback=1");
    const stream = await s.api(first + "/stream");
    expect((await s.api(first + "/stream")).status).toBe(409);
    const queued = await s.create("Second.", "other");
    const queuedStream = await s.api(queued + "/stream", "GET", "other");
    const skipped = await s.create("Never.", "third");
    expect((await s.api(skipped + "/stream", "DELETE", "third")).status).toBe(204);
    await stream.text();
    expect((await s.api(queued + "/play-end", "POST", "other")).status).toBe(409);
    expect(s.calls.filter(c => c.method === "POST").map(c => c.text)).toEqual(["First."]);
    expect((await s.api(first + "/play-end", "POST", "other")).status).toBe(403);
    expect((await s.api(first + "/play-end", "POST")).status).toBe(204);
    expect(await lease.text()).toContain("event: piece-ready");
    const result = [];
    for await (const r of records(queuedStream)) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok" });
    expect(s.calls.filter(c => c.method === "POST").map(c => c.text)).toEqual(["First.", "Second."]);
  } finally { await s.stop(); }
});

test("a truncated upstream delivers one visible error and closes the audio response", async () => {
  const s = service(true, "engine-gone");
  try {
    const path = await s.create("Some speech.");
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.filter(r => r.type === "read-end")).toEqual([expect.objectContaining({ status: "error" })]);
    expect(result.at(-1).type).toBe("read-end");
    expect(result.some(r => r.type === "piece-end")).toBe(false);
  } finally { await s.stop(); }
});

test("a queued prefetch is promoted in place and an obsolete prefetch is deleted", async () => {
  const s = service();
  const admitted = Promise.withResolvers<void>();
  const blocker = startCloneStream({ daemonUrl: stub.url, authToken: "fixture", body: { text: "hold ".repeat(25) },
    onStart: admitted.resolve, onAudio() {} });
  try {
    await admitted.promise;
    const prefetch = (text: string) => s.api("prefetch", "POST", "desktop", { text, format: "plain", playbackFormat });
    expect((await prefetch("Obsolete.")).status).toBe(202);
    expect((await prefetch("Selected.")).status).toBe(202);
    const path = await s.create("Selected.");
    expect(await s.patched).toMatchObject({ state: "queued", priority: "interactive" });
    const [old, selected] = s.calls.filter(c => c.method === "POST");
    expect(selected.priority).toBe("prefetch");
    expect(s.calls.filter(c => c.method === "DELETE").map(c => c.id)).toEqual([old.id]);
    expect(s.calls.filter(c => c.method === "PATCH").map(c => c.id)).toEqual([selected.id]);
    await blocker.cancel();
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.at(-1)).toMatchObject({ status: "ok", sample_offset: 9600 });
    expect(s.calls.filter(c => c.method === "POST")).toHaveLength(2);
  } finally { await blocker.cancel(); await blocker.done; await s.stop(); }
});

test("only a validated complete staged piece becomes a cache hit", async () => {
  const s = service();
  try {
    const text = "Cached.";
    await s.api("prefetch", "POST", "desktop", { text, format: "plain", playbackFormat });
    expect((await s.completions[0]).status).toBe("ok");
    const path = await s.create(text);
    const status = await s.api(path + "/events");
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.at(-1)).toMatchObject({ status: "ok", sample_offset: 9600 });
    expect(await status.text()).toContain('"cached":true');
    expect(s.calls.map(c => c.method)).toEqual(["POST"]);
  } finally { await s.stop(); }
});

test("a broken prefetch is discarded before selection", async () => {
  const s = service(true, "engine-gone");
  try {
    const text = "Broken piece.";
    await s.api("prefetch", "POST", "desktop", { text, format: "plain", playbackFormat });
    await expect(s.completions[0]).rejects.toThrow();
    const path = await s.create(text);
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.at(-1)).toMatchObject({ status: "error" });
    expect(s.calls.filter(c => c.method === "POST").map(c => c.priority)).toEqual(["prefetch", "interactive"]);
  } finally { await s.stop(); }
});

test("a runaway retries the disclosed piece start once, fades both cuts, then skips and continues", async () => {
  const s = service(true, text => text === "Runaway." ? "runaway" : "ok");
  try {
    const path = await s.create("Runaway. Continue.");
    const events = await s.api(path + "/events");
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    const { total_samples } = await s.completions[0];
    const retry = result.filter(r => r.type === "retry");
    expect(retry).toEqual([expect.objectContaining({ index: 0, reason: "runaway_cut", cause: "duration_cap",
      cut_at_sample: total_samples, sample_offset: total_samples, restart_utf16: 0, repeated_from_piece_start: true, excerpt: "Runaway." })]);
    const skip = result.filter(r => r.type === "skip");
    expect(skip).toEqual([expect.objectContaining({ index: 0, cut_at_sample: total_samples * 2, sample_offset: total_samples * 2 })]);
    for (const cut of [retry[0], skip[0]]) {
      const tail = result[cut.seq - 1];
      expect(tail.samples).toBe(720);
      expect(Buffer.from(tail.pcm, "base64").readInt16LE(1438)).toBe(0);
    }
    let cursor = 0;
    result.forEach((r, seq) => {
      expect(r.seq).toBe(seq);
      expect(r.sample_offset).toBe(cursor);
      if (r.type === "audio") cursor += r.samples;
    });
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: total_samples * 2 + 9600 });
    expect(await events.text()).toContain('"reason":"runaway_cut"');
    const attempts = s.calls.filter(c => c.method === "POST" && c.text === "Runaway.");
    expect(attempts).toHaveLength(2);
    expect(attempts[1].id).not.toBe(attempts[0].id);
  } finally { await s.stop(); }
}, 15_000);

test("a runaway retry is never queued behind the lookahead for the next piece", async () => {
  const s = service(true, text => text === "Runaway." ? "runaway" : "ok");
  try {
    const path = await s.create("Runaway. Continue.");
    for await (const r of records(await s.api(path + "/stream"))) void r;
    const posts = s.calls.filter(c => c.method === "POST");
    const lookahead = posts.find(c => c.text === "Continue.")!;
    const retry = posts.filter(c => c.text === "Runaway.")[1];
    const order = s.calls.map(c => c.method + ":" + c.id);
    // The lookahead queued during the first attempt is cancelled before the retry is requested.
    expect(order.indexOf("DELETE:" + lookahead.id)).toBeGreaterThan(-1);
    expect(order.indexOf("DELETE:" + lookahead.id)).toBeLessThan(order.indexOf("POST:" + retry.id));
    expect(posts.filter(c => c.text === "Continue.").length).toBeGreaterThanOrEqual(2);
  } finally { await s.stop(); }
}, 15_000);

test("stopping a paused HTTP reader releases the waiting read", async () => {
  const s = service();
  try {
    const first = await s.create("Opening words. Queued synthesis.");
    const paused = records(await s.api(first + "/stream"));
    await firstStubFrame(paused);
    const second = await s.create("Second.", "other");
    const queued = await s.api(second + "/stream", "GET", "other");
    expect((await s.api(second + "/play-end", "POST", "other")).status).toBe(409);
    // Neither a reader pull nor a resume is needed to acknowledge Stop.
    expect((await s.api(first + "/stream", "DELETE")).status).toBe(204);
    expect((await paused.next()).value).toMatchObject({ type: "read-end", status: "cancelled" });
    expect((await paused.next()).done).toBe(true);
    const result = [];
    for await (const r of records(queued)) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok" });
  } finally { await s.stop(); }
});

test("a lost audio response fences attempts and releases the next owner after disconnect grace", async () => {
  const s = service();
  const socket = connect(s.server.port!, "localhost");
  try {
    const first = await s.create("Opening words. Next piece.");
    const port = s.server.port;
    socket.write(`GET /v1/${first}/stream HTTP/1.1\r\nHost: localhost:${port}\r\nX-SpokenLayer-Client: desktop\r\n\r\n`);
    let prefix = "";
    while (!prefix.includes('"type":"audio"')) {
      const [chunk] = await once(socket, "data", { signal: AbortSignal.timeout(3000) });
      prefix += chunk.toString();
    }
    const second = await s.create("Second.", "other");
    const queued = await s.api(second + "/stream", "GET", "other");
    // Bun versions differ on whether cancelling fetch.body closes its TCP connection.
    socket.destroy();
    await Promise.allSettled(s.completions.slice(0, 2));
    expect((await s.api(second + "/play-end", "POST", "other")).status).toBe(409);
    const result = [];
    for await (const r of records(queued)) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok" });
    expect(s.calls.filter(c => c.method === "DELETE").map(c => c.id).sort())
      .toEqual(s.calls.filter(c => c.method === "POST").slice(0, 2).map(c => c.id).sort());
  } finally { socket.destroy(); await s.stop(); }
}, 8000);

test.each([false, true])("a full prefetch buffer recovers when the daemon has already finished: %s", async remoteDone => {
  const fast = await launchStub(0.05);
  const s = service(true, "ok", "whole", fast.url);
  try {
    const text = "word ".repeat(60).trim() + ".";
    await s.api("prefetch", "POST", "desktop", { text, format: "plain", playbackFormat });
    const bytes = await s.blocked;
    expect(bytes).toBeGreaterThanOrEqual(512 * 1024);
    expect(bytes).toBeLessThan(512 * 1024 + 2 * 7680);
    if (remoteDone) {
      // A lower-priority request completes only after the single worker finishes the parked request.
      await startCloneStream({ daemonUrl: fast.url, authToken: "fixture", body: { text: "Barrier." },
        priority: "batch", onAudio() {} }).done;
    }
    const path = await s.create(text);
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 60 * 9600 });
    expect(s.calls.map(c => c.method)).toEqual(remoteDone ? ["POST", "PATCH", "DELETE", "POST"] : ["POST", "PATCH"]);
    expect(s.calls[1].id).toBe(s.calls[0].id);
  } finally { await s.stop(); await fast.stop(); }
}, 5000);

// Keep the stub in its own process and shorten only the local 30 s stall/expiry timers.
async function shortStallWindow(run: () => Promise<void>) {
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number, ...args: unknown[]) =>
    original(callback, ms === 30_000 ? 100 : ms, ...args)) as typeof setTimeout;
  try { await run(); } finally { globalThis.setTimeout = original; }
}

test.each([false, true])("a paused read resumes past the stall window with every piece intact, queued timeout %s", async timeout => {
  const fast = await launchStub(0.05, !timeout);
  const blocked = Promise.withResolvers<void>();
  const source = clonePcmSource({ daemonUrl: fast.url, authToken: "fixture", referenceClip: "unused", referenceText: "unused" });
  let nextRequests = 0;
  const pieces = ["word ".repeat(60).trim(), "Next."].map((text, index) => ({ index, text, padAfterSeconds: 0 }));
  const read = createPcmRead({
    start(text, priority, onAudio, onStart, signal) {
      // Exercise the legacy silent queue by expiring only the speculative request.
      if (text === "Next." && ++nextRequests === 1 && timeout) {
        return startCloneStream({ daemonUrl: fast.url, authToken: "fixture", body: { text }, priority, onAudio, onStart, signal,
          clock: { now: () => performance.now(), schedule(callback, ms) {
            const timer = setTimeout(callback, ms > 4000 ? 100 : ms);
            return () => clearTimeout(timer);
          } },
        });
      }
      return source.start(text, priority, frame => {
        const drain = onAudio(frame);
        if (drain) blocked.resolve();
        return drain;
      }, onStart, signal);
    },
  }, pieces, Promise.resolve(true), () => {}, () => {});
  try {
    await shortStallWindow(async () => {
      // Read directly so HTTP buffering cannot drain the producer during the pause.
      const stream = read.open(() => {}, () => {})!;
      const lines = records(new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } }));
      while ((await lines.next()).value.type !== "audio") {}
      await blocked.promise;
      await Bun.sleep(200);
      const rest = [];
      for await (const r of lines) rest.push(r);
      expect(rest.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 61 * 9600 });
      expect(rest.filter(r => r.type === "piece-end").map(r => r.index)).toEqual([0, 1]);
      expect(nextRequests).toBe(timeout ? 2 : 1);
    });
  } finally { await read.fence().catch(() => {}); await fast.stop(); }
});

test("a large daemon frame splits into ordered records of at most 4800 samples", async () => {
  const pcm = Int16Array.from({ length: 30_720 }, (_, i) => i);
  const read = createPcmRead({
    start(_text, _priority, onAudio, onStart) {
      onStart();
      const done = Promise.resolve(onAudio({ seq: 0, sampleOffset: 0, pcm })).then(() =>
        ({ status: "ok" as const, total_samples: pcm.length, duration_ms: pcm.length / 24 }));
      return { requestId: crypto.randomUUID(), done, async cancel() {}, async promote() {} };
    },
  }, [{ index: 0, text: "Large.", padAfterSeconds: 0 }], Promise.resolve(true), () => {}, () => {});
  const stream = read.open(() => {}, () => {})!;
  const chunks: Buffer[] = [];
  let seq = 0, offset = 0;
  for await (const r of records(new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } }))) {
    expect(r.seq).toBe(seq++);
    expect(r.sample_offset).toBe(offset);
    if (r.type === "audio") {
      expect(r.samples).toBeLessThanOrEqual(4800);
      const bytes = Buffer.from(r.pcm, "base64");
      expect(bytes.length).toBe(2 * r.samples);
      chunks.push(bytes);
      offset += r.samples;
    }
  }
  expect(offset).toBe(pcm.length);
  expect(Buffer.concat(chunks).equals(Buffer.from(pcm.buffer))).toBe(true);
});

test.each([false, true])("losing PCM keeps the playback lease past grace, reconnect %s", async reconnect => {
  const s = service();
  const socket = connect(s.server.port!, "localhost");
  try {
    const first = await s.create("Opening words. Next piece.");
    const lease = reconnect ? undefined : await s.api(first + "/events?playback=1");
    socket.write(`GET /v1/${first}/stream HTTP/1.1\r\nHost: localhost:${s.server.port}\r\nX-SpokenLayer-Client: desktop\r\n\r\n`);
    let prefix = "";
    while (!prefix.includes('"type":"audio"')) {
      const [chunk] = await once(socket, "data", { signal: AbortSignal.timeout(3000) });
      prefix += chunk.toString();
    }
    const second = await s.create("Second.", "other");
    const queued = await s.api(second + "/stream", "GET", "other");
    socket.destroy();
    expect(await (await s.api(first + "/events")).text()).toContain("event: error");
    const playback = lease ?? await fetch(`http://localhost:${s.server.port}/v1/${first}/events?playback=1`, {
      headers: { "X-SpokenLayer-Client": "desktop", "Last-Event-ID": "3" }, signal: AbortSignal.timeout(4000),
    });
    expect(playback.status).toBe(200);
    await Bun.sleep(900);
    expect(s.calls.filter(c => c.text === "Second.")).toHaveLength(0);
    expect((await s.api(first + "/play-end", "POST")).status).toBe(204);
    const events = await playback.text();
    if (!reconnect) expect(events).toContain("event: error");
    expect(events).toContain("event: cancelled");
    expect(await queued.text()).toContain('"status":"ok"');
  } finally { socket.destroy(); await s.stop(); }
}, 8000);

test("Stop waits for an in-flight lookahead DELETE and reports failure", async () => {
  const fast = await launchStub(0.05);
  const deleting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const s = service(true, text => text === "Runaway." ? "runaway" : "ok", "breathing", fast.url,
    async () => { deleting.resolve(); await release.promise; return new Response(null, { status: 503 }); });
  try {
    const path = await s.create("Runaway. Continue.");
    const stream = await s.api(path + "/stream");
    await deleting.promise;
    const stopped = s.api(path + "/stream", "DELETE").then(res => res.status);
    expect(await Promise.race([stopped, Bun.sleep(100).then(() => "pending")])).toBe("pending");
    release.resolve();
    expect(await stopped).toBe(502);
    expect(s.calls.filter(c => c.method === "DELETE")).toHaveLength(1);
    expect(await stream.text()).toContain('"status":"cancelled"');
  } finally { release.resolve(); await s.stop(); await fast.stop(); }
});

test.each(["failed", "expired"])("a queued %s prefetch stays speculative and restarts fresh", async reason => {
  let broken = reason === "failed";
  const s = service(true, text => broken && text === "Selected." ? "engine-gone" : "ok");
  try {
    const first = await s.create("First.");
    await (await s.api(first + "/stream")).text();
    const text = "Selected.";
    const exercise = async () => {
      await s.api("prefetch", "POST", "other", { text, format: "plain", playbackFormat });
      const path = await s.create(text, "other");
      const queued = await s.api(path + "/stream", "GET", "other");
      const [completion] = await Promise.allSettled([s.completions[1]]);
      if (reason === "failed") expect(completion.status).toBe("rejected");
      broken = false;
      const beforeGrant = s.calls.filter(c => c.method === "PATCH").length;
      await s.api(first + "/play-end", "POST");
      const result = [];
      for await (const r of records(queued)) result.push(r);
      expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 9600 });
      expect(beforeGrant).toBe(0);
      expect(s.calls.filter(c => c.text === text).map(c => c.priority)).toEqual(["prefetch", "interactive"]);
    };
    if (reason === "expired") await shortStallWindow(exercise);
    else await exercise();
  } finally { await s.stop(); }
});

test("queue heartbeats keep one lookahead alive behind six seconds of speech", async () => {
  const s = service();
  try {
    const path = await s.create("word ".repeat(14) + "last. Next.");
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 16 * 9600 });
    expect(s.calls.map(c => c.method)).toEqual(["POST", "POST"]);
    expect((await s.completions[1]).stages!.queue_ms).toBeGreaterThan(5000);
  } finally { await s.stop(); }
}, 12_000);

test("queue heartbeats keep a prefetch promotable behind another client's long read", async () => {
  const s = service();
  const admitted = Promise.withResolvers<void>();
  const blocker = startCloneStream({ daemonUrl: stub.url, authToken: "fixture", body: { text: "hold ".repeat(20) },
    onStart: admitted.resolve, onAudio() {} });
  try {
    await admitted.promise;
    const text = "Selected.";
    await s.api("prefetch", "POST", "desktop", { text, format: "plain", playbackFormat });
    await Bun.sleep(5500);
    const path = await s.create(text);
    const result = [];
    for await (const r of records(await s.api(path + "/stream"))) result.push(r);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 9600 });
    expect(s.calls.map(c => c.method)).toEqual(["POST", "PATCH"]);
    expect(s.calls[1].id).toBe(s.calls[0].id);
    expect(await s.patched).toMatchObject({ state: "queued", priority: "interactive" });
    expect((await s.completions[0]).stages!.queue_ms).toBeGreaterThan(5000);
  } finally { await blocker.cancel(); await blocker.done; await s.stop(); }
}, 14_000);

test.each([false, true])("pause release drains staged PCM before retry or skip, prior runaway %s", async runaway => {
  const fast = await launchStub(0.03);
  const blocked = Promise.withResolvers<number>();
  const deletes: string[] = [], starts: string[] = [];
  const text = "word ".repeat(60).trim();
  const target = runaway ? 2 : 1;
  const read = createPcmRead({
    pauseReleaseMs: 60,
    start(text, priority, onAudio, onStart, signal) {
      const pass = starts.length + 1;
      const handle = startCloneStream({
        daemonUrl: fast.url, authToken: "fixture", body: { text }, priority, onStart, signal,
        onAudio(frame) {
          const drain = onAudio(frame);
          if (drain && pass === target) blocked.resolve(frame.sampleOffset + frame.pcm.length);
          return drain;
        },
        fetchImpl(url, init) {
          if (init.method === "DELETE") deletes.push(url.split("/").pop()!);
          const headers = new Headers(init.headers);
          if (runaway && pass === 1) headers.set("X-Stub-Scenario", "runaway");
          return fetch(url, { ...init, headers });
        },
      });
      starts.push(handle.requestId);
      return handle;
    },
  }, [{ index: 0, text, padAfterSeconds: 0 }], Promise.resolve(true), () => {}, () => {});
  try {
    const reader = read.open(() => {}, () => {})!.getReader();
    const notices = [];
    let begin = 0, cursor = 0, samples = 0;
    const chunks: Buffer[] = [];
    for (;;) {
      const r = JSON.parse(new TextDecoder().decode((await reader.read()).value));
      expect(r.sample_offset).toBe(cursor);
      if (r.type === "audio") {
        cursor += r.samples;
        if (notices.length !== target - 1) continue;
        chunks.push(Buffer.from(r.pcm, "base64"));
        if (!samples) {
          samples = await blocked.promise;
          await Bun.sleep(150);
          expect(deletes).toEqual([starts[target - 1]]);
          expect(starts).toHaveLength(target);
        }
      } else if (r.type === "retry" || r.type === "skip") {
        if (r.reason === "runaway_cut") begin = cursor;
        else {
          expect(starts).toHaveLength(target);
          expect(r).toMatchObject({ reason: "pause_release", cut_at_sample: begin + samples, index: 0 });
        }
        notices.push(r);
      } else if (r.type === "piece-end") {
        expect(r.status).toBe(runaway ? "skipped" : "ok");
      } else if (r.type === "read-end") {
        expect(r.status).toBe("ok");
        break;
      }
    }
    // The release cut gets the same 30 ms fade as a runaway cut; everything before it is exact.
    const got = Buffer.concat(chunks), want = Buffer.from(stubSignal(0, samples).buffer), exact = want.length - 720 * 2;
    expect(got.length).toBe(want.length);
    expect(got.subarray(0, exact).equals(want.subarray(0, exact))).toBe(true);
    expect(got.readInt16LE(got.length - 2)).toBe(0);
    expect(notices.map(r => r.type)).toEqual(runaway ? ["retry", "skip"] : ["retry"]);
    expect(notices[0]).toMatchObject({ restart_utf16: 0, repeated_from_piece_start: true });
    expect(starts).toHaveLength(2);
    expect(cursor).toBe(begin + samples + (runaway ? 0 : 60 * 9600));
  } finally { await read.fence(); await fast.stop(); }
});

test("a pause releases a full lookahead and leaves the completed opening intact", async () => {
  const fast = await launchStub(0.02);
  const full = Promise.withResolvers<number>();
  const source = clonePcmSource({ daemonUrl: fast.url, authToken: "fixture", referenceClip: "unused", referenceText: "unused" });
  const pieces = ["First.", "word ".repeat(60).trim()].map((text, index) => ({ index, text, padAfterSeconds: 0 }));
  const starts: string[] = [];
  const read = createPcmRead({
    pauseReleaseMs: 60,
    start(text, priority, onAudio, onStart, signal) {
      starts.push(text);
      return source.start(text, priority, frame => {
        const drain = onAudio(frame);
        if (drain) full.resolve(frame.sampleOffset + frame.pcm.length);
        return drain;
      }, onStart, signal);
    },
  }, pieces, Promise.resolve(true), () => {}, () => {});
  try {
    const reader = read.open(() => {}, () => {})!.getReader();
    const result = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const r = JSON.parse(new TextDecoder().decode(value));
      result.push(r);
      if (r.type === "audio" && r.index === 0 && r.sample_offset === 0) {
        await full.promise;
        await Bun.sleep(150);
      }
    }
    expect(starts).toEqual([pieces[0].text, pieces[1].text, pieces[1].text]);
    expect(result.filter(r => r.type === "retry")).toEqual([expect.objectContaining({
      index: 1, reason: "pause_release", cut_at_sample: 9600 + await full.promise,
    })]);
    expect(result.at(-1)).toMatchObject({ status: "ok", sample_offset: 61 * 9600 + await full.promise });
  } finally { await read.fence(); await fast.stop(); }
});

test.each(["rejected", "cancelled", "error", "then runaway"])(
  "an unexposed lookahead failing after piece-start restarts once: %s", async failure => {
    const fail = Promise.withResolvers<void>();
    const starts: string[] = [];
    const pieces = ["First.", "Second.", "Third."].map((text, index) => ({ index, text, padAfterSeconds: 0 }));
    const read = createPcmRead({
      start(text, _priority, onAudio, onStart) {
        const firstLookahead = text === "Second." && !starts.includes(text);
        starts.push(text);
        onStart();
        const done = (async () => {
          if (firstLookahead) {
            await fail.promise;
            if (failure === "rejected" || failure === "then runaway") throw new Error("first frame timeout");
            return { status: failure as "cancelled" | "error", total_samples: 0, duration_ms: 0 };
          }
          await onAudio({ seq: 0, sampleOffset: 0, pcm: new Int16Array(960) });
          const cut = text === "Second." && failure === "then runaway";
          return { status: cut ? "runaway_cut" as const : "ok" as const, total_samples: 960, duration_ms: 40 };
        })();
        return { requestId: crypto.randomUUID(), done, async cancel() {}, async promote() {} };
      },
    }, pieces, Promise.resolve(true), () => {}, () => {});
    try {
      const reader = read.open(() => {}, () => {})!.getReader();
      const result = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const r = JSON.parse(new TextDecoder().decode(value));
        result.push(r);
        if (r.type === "piece-start" && r.index === 1) {
          expect(starts).toEqual(["First.", "Second."]);
          fail.resolve();
        }
      }
      expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 2880 });
      expect(result.filter(r => r.type === "piece-start").map(r => r.index)).toEqual([0, 1, 2]);
      expect(result.filter(r => r.type === "piece-end").map(r => r.status))
        .toEqual(["ok", failure === "then runaway" ? "skipped" : "ok", "ok"]);
      expect(result.filter(r => r.type === "retry" || r.type === "skip").map(r => r.type))
        .toEqual(failure === "then runaway" ? ["skip"] : []);
      expect(starts.filter(t => t === "Second.")).toHaveLength(2);
    } finally { fail.resolve(); await read.fence(); }
  });

test("a release racing the last frame of a complete piece plays it once", async () => {
  const released = Promise.withResolvers<void>();
  const starts: string[] = [];
  const pieces = ["First.", "Second."].map((text, index) => ({ index, text, padAfterSeconds: 0 }));
  const read = createPcmRead({
    pauseReleaseMs: 60,
    start(text, _priority, onAudio, onStart) {
      starts.push(text);
      onStart();
      let cancelled = false;
      const done = (async () => {
        if (text !== "First.") {
          await onAudio({ seq: 0, sampleOffset: 0, pcm: new Int16Array(960) });
          if (cancelled) return { status: "cancelled" as const, reason: "client", total_samples: 0, duration_ms: 0 };
          return { status: "ok" as const, total_samples: 960, duration_ms: 40 };
        }
        await onAudio({ seq: 0, sampleOffset: 0, pcm: new Int16Array(960) });
        // This last frame fills the 512 KiB staging buffer; only `end` remains unread.
        await onAudio({ seq: 1, sampleOffset: 960, pcm: new Int16Array(262_144).fill(1000) });
        return { status: "ok" as const, total_samples: 263_104, duration_ms: 10_963 };
      })();
      return { requestId: crypto.randomUUID(), done, async cancel() {
        cancelled = true;
        if (text === "First.") released.resolve();
      }, async promote() {} };
    },
  }, pieces, Promise.resolve(true), () => {}, () => {});
  try {
    const reader = read.open(() => {}, () => {})!.getReader();
    const result = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const r = JSON.parse(new TextDecoder().decode(value));
      result.push(r);
      if (r.type === "piece-start" && r.index === 0) await released.promise;
    }
    expect(result.filter(r => r.type === "retry" || r.type === "skip")).toEqual([]);
    expect(starts.filter(t => t === "First.")).toHaveLength(1);
    expect(result.at(-1)).toMatchObject({ type: "read-end", status: "ok", sample_offset: 263_104 + 960 });
  } finally { released.resolve(); await read.fence(); }
});

test("a kept piece discards the lookahead its release cancelled, so the next piece keeps its retry", async () => {
  const released = Promise.withResolvers<void>();
  const starts: string[] = [];
  const pieces = ["First.", "Second."].map((text, index) => ({ index, text, padAfterSeconds: 0 }));
  const read = createPcmRead({
    pauseReleaseMs: 60,
    start(text, _priority, onAudio, onStart) {
      const attempt = starts.filter(t => t === text).length;
      starts.push(text);
      onStart();
      const cancelled = Promise.withResolvers<void>();
      const done = (async () => {
        if (text === "First.") {
          await onAudio({ seq: 0, sampleOffset: 0, pcm: new Int16Array(960) });
          await onAudio({ seq: 1, sampleOffset: 960, pcm: new Int16Array(262_144).fill(1000) });
          return { status: "ok" as const, total_samples: 263_104, duration_ms: 10_963 };
        }
        // The first Second. request is the lookahead the release cancels.
        if (attempt === 0) {
          await cancelled.promise;
          return { status: "cancelled" as const, reason: "client", total_samples: 0, duration_ms: 0 };
        }
        await onAudio({ seq: 0, sampleOffset: 0, pcm: new Int16Array(960) });
        return { status: attempt === 1 ? "runaway_cut" as const : "ok" as const, total_samples: 960, duration_ms: 40 };
      })();
      return { requestId: crypto.randomUUID(), done, async cancel() {
        cancelled.resolve();
        if (text === "First.") released.resolve();
      }, async promote() {} };
    },
  }, pieces, Promise.resolve(true), () => {}, () => {});
  try {
    const reader = read.open(() => {}, () => {})!.getReader();
    const result = [];
    let paused = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const r = JSON.parse(new TextDecoder().decode(value));
      result.push(r);
      if (r.type === "audio" && !paused) {
        paused = true;
        await released.promise;
      }
    }
    expect(starts).toEqual(["First.", "Second.", "Second.", "Second."]);
    expect(result.filter(r => r.type === "retry" || r.type === "skip").map(r => [r.type, r.index])).toEqual([["retry", 1]]);
    expect(result.filter(r => r.type === "piece-end").map(r => r.status)).toEqual(["ok", "ok"]);
  } finally { released.resolve(); await read.fence(); }
});
