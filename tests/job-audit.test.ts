import { expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trimAudioSilence } from "../src/audio.js";

const scratch = () => mkdtemp(join(tmpdir(), "job-render-"));

test("tail trim preserves the final tone after an internal pause", async () => {
  const dir = await scratch();
  const raw = join(dir, "raw.wav");
  const out = join(dir, "trimmed.mp3");
  const tone = "aevalsrc=if(lt(t,4),sin(2*PI*220*t),between(t,4.5,4.9)*sin(2*PI*880*t)):d=5";
  expect(Bun.spawnSync(["ffmpeg", "-f", "lavfi", "-i", tone.replaceAll(",", "\\,"), raw]).exitCode).toBe(0);
  await trimAudioSilence(raw, out);
  const samples = Bun.spawnSync(["ffmpeg", "-i", out, "-ss", "4.6", "-t", "0.2", "-f", "s16le", "-"]);
  expect(samples.exitCode).toBe(0);
  expect(new Int16Array(samples.stdout.buffer, samples.stdout.byteOffset, samples.stdout.length / 2)
    .some(value => value > 1000)).toBe(true);
});
