import path from "node:path";
import { findProfile, qwenConfigFromProfile, warnIfNonAcceptedProfile } from "../profiles.js";
import { readEnv } from "../core/env.js";
import { getReferenceClip, loadAuthToken, loadReferenceText } from "../pipelines/job-render/config.js";
import { hashReferenceClip } from "../pipelines/local-tts/take-cache.js";
import { resolveHomeDir } from "../home-dirs.js";

export async function resolveLiveConfig(profile = readEnv("LIVE_PROFILE") ?? "qwen3-voice", cwd = process.cwd()) {
  const voice = await findProfile(profile, cwd);
  if (!voice || (voice.renderer && voice.renderer !== "voicelayer-qwen3")) {
    throw new Error("live requires a registered Qwen3 clone profile (--profile or SPOKENLAYER_LIVE_PROFILE)");
  }
  warnIfNonAcceptedProfile(voice, profile);
  const config = qwenConfigFromProfile(voice);
  const daemonUrl = config.daemon_url ?? "http://127.0.0.1:8880";
  const url = new URL(daemonUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw new Error("live requires a loopback HTTP daemon URL without credentials");
  }
  const referenceClip = getReferenceClip(config);
  const referenceAudioSha256 = await hashReferenceClip(referenceClip);
  const referenceText = await loadReferenceText(config);
  const authToken = await loadAuthToken({ ...config, auth_token_file: config.auth_token_file ?? "~/.voicelayer/daemon.secret" });
  if (!authToken || !referenceText) throw new Error("live requires daemon authentication and reference text");
  return {
    profile: voice.id,
    profileVersion: voice.profile_version,
    model: config.model,
    daemonUrl,
    authToken,
    referenceClip,
    referenceText,
    referenceAudioSha256,
    timeoutMs: config.timeout_ms ?? 120_000,
    cacheDir: path.join(resolveHomeDir("data"), "tts-cache", "live-v1"),
    params: {
      eqHighshelfHz: config.eq_highshelf_hz,
      eqHighshelfGainDb: config.eq_highshelf_gain_db,
      loudnessTargetDb: config.loudness_target_db,
      atempo: config.atempo,
      sentencePauseSeconds: config.sentence_pause_seconds,
      commaPauseSeconds: config.comma_pause_seconds,
      colonPauseSeconds: config.colon_pause_seconds,
      splitting: config.splitting,
    },
  };
}
