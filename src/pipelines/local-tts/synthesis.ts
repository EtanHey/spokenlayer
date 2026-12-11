import { synthesizeQwen3, Qwen3DaemonError } from "../../backends/qwen3-daemon.js";

import { RunnerFailure } from "./failure.js";

export class RunnerSynthesisLimitError extends RunnerFailure {}

export async function synthesize(opts: {
  daemonUrl: string;
  authToken: string;
  referenceClip: string;
  referenceText: string;
  model?: string;
  text: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<Buffer> {
  try {
    const payload = await synthesizeQwen3({
      url: `${opts.daemonUrl.replace(/\/+$/, "")}/synthesize`,
      authToken: opts.authToken,
      body: {
        text: opts.text,
        reference_wav: opts.referenceClip,
        reference_text: opts.referenceText,
        ...(opts.model ? { model: opts.model } : {}),
      },
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
    return Buffer.from(payload.audioBase64, "base64");
  } catch (error) {
    if (!(error instanceof Qwen3DaemonError)) throw error;
    const failure = error.failure;
    if (failure.kind === "http") {
      if (failure.status === 500 && failure.body.includes("Qwen synthesis exceeded its limits on both attempts")) {
        throw new RunnerSynthesisLimitError("Daemon generation limit exhausted");
      }
      throw new RunnerFailure(
        `daemon /synthesize failed (${failure.status}): ${failure.body || failure.statusText}`,
      );
    }
    if (failure.kind === "missing-audio") throw new RunnerFailure("daemon response missing audio_b64");
    throw failure.cause;
  }
}
