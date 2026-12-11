import { afterAll, beforeAll, expect, test } from "bun:test";
import { createLiveServer } from "../src/live/server";
import { startCloneStream } from "../src/backends/clone-stream-client";
import type { StubScenario } from "./fixtures/voicelayer-stream/scripts/clone-stream-stub";

let child: ReturnType<typeof Bun.spawn>;
let daemonUrl: string;
beforeAll(async () => {
  const proc = Bun.spawn([process.execPath, import.meta.dir + "/fixtures/voicelayer-stream/scripts/clone-stream-stub.ts",
    "--port", "0", "--pace", "1"], { stdout: "pipe", stderr: "ignore" });
  child = proc;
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
    daemonUrl = url;
  } finally { clearTimeout(timer); reader.releaseLock(); }
});
afterAll(async () => {
  child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  try { await child.exited; } finally { clearTimeout(timer); }
});

const playbackFormat = "pcm-ndjson-v1";
function service(lookahead = true, scenario: StubScenario = "ok") {
  const calls: { id: string; method: string; text?: string; priority?: string }[] = [];
  const live = createLiveServer({ port: 0, profile: "fixture", plan: { policy: "breathing" },
    synthesize: async () => { throw new Error("Unexpected legacy synthesis"); }, health: async () => ({ warm: true }),
    pcm: { lookahead, start: (text, priority, onAudio, onStart) => startCloneStream({
      daemonUrl, authToken: "fixture", body: { text }, priority, onAudio, onStart,
      fetchImpl: (url, init) => {
        const body = init.method === "POST" ? JSON.parse(String(init.body)) : {};
        calls.push({ id: body.request_id ?? url.split("/").pop(), method: init.method!, text: body.text, priority: body.priority });
        const headers = new Headers(init.headers);
        headers.set("X-Stub-Scenario", scenario);
        return fetch(url, { ...init, headers });
      },
    }) },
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
  return { ...live, calls, api, create };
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
    const path = await s.create("Hello there. Second piece. Third piece.");
    let seq = 0, cursor = 0, lastEnd = 0, lastIndex = -1;
    const gaps = [], starts = [], ends = [], pads = [];
    let terminal = 0;
    for await (const r of records(await s.api(path + "/stream"))) {
      const at = performance.now();
      expect(r.seq).toBe(seq++);
      expect(r.sample_offset).toBe(cursor);
      if (!r.seq) expect(r).toMatchObject({ type: "read-start", version: 1, sample_rate: 24000, channels: 1, format: "s16le" });
      if (r.type === "piece-start") starts.push(r.index);
      if (r.type === "piece-end") ends.push(r.index);
      if (r.type === "pad") pads.push(r.index);
      if (r.type === "audio") {
        expect(Buffer.from(r.pcm, "base64").byteLength).toBe(2 * r.samples);
        expect(r.samples).toBeGreaterThan(0);
        if (lastIndex >= 0 && r.index !== lastIndex) gaps.push(Math.max(0, at - lastEnd));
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
    console.log("real-time stub: lookahead", lookahead, "excess join gaps (ms)", gaps.map(Math.round));
    expect((await s.api(path + "/play-end", "POST")).status).toBe(204);
  } finally { await s.stop(); }
}, 15_000);
