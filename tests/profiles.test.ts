import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { withEnv } from "./compat/harness.js";

import { externalCommandConfigFromProfile, findProfile, parseProfilesYaml, qwenConfigFromProfile } from "../src/profiles.js";
import { createJobFromPayload, getRendererConfigForVoiceProfile } from "../src/service.js";

function createTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "narrationlayer-profiles-"));
}

function clearQwenOverrides() {
  const saved = new Map<string, string | undefined>();
  const keys = new Set(Object.keys(process.env).filter(key => /^(SPOKENLAYER|NARRATIONLAYER)_QWEN3_/.test(key)));
  // The provenance test sets this one even if it was absent on entry.
  keys.add("NARRATIONLAYER_QWEN3_REFERENCE_CLIP");
  for (const key of keys) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function checkLocalProfileOverlay() {
  const dataDir = createTempDir();
  const profileDir = createTempDir();
  const previousProfilesFile = process.env.SPOKENLAYER_PROFILES_FILE;
  const previousDataDir = process.env.SPOKENLAYER_DATA_DIR;
  const profilesPath = path.join(profileDir, "fixture.yaml");
  writeFileSync(
    profilesPath,
    `profiles:
  - id: local-reader
    name: Local Reader
    renderer: voicelayer-qwen3
    voice_profile:
      id: local-reader
    render:
      daemon_url: http://127.0.0.1:8880
      timeout_ms: 120000
      timing_backend: whisper-cli
      pause_strategy: punctuation
      max_utterance_words: 14
      min_utterance_words: 3
      sentence_pause_seconds: 0.65
      comma_pause_seconds: 0.25
      trim_silence: true
      silence_threshold_db: -45
      silence_padding_seconds: 0.08
      repair_word_timings: true
      max_chunk_duration_seconds: 45
      max_chunk_seconds_per_word: 3
      max_chunk_retries: 1
      reference_clip: /tmp/local-reference.wav
      reference_text: local reference text
`,
  );
  process.env.SPOKENLAYER_PROFILES_FILE = profilesPath;
  process.env.SPOKENLAYER_DATA_DIR = dataDir;

  const restoreOverrides = clearQwenOverrides();
  try {
    const created = await createJobFromPayload({
      job_id: "local-profile-job",
      voice_profile: "local-reader",
      segments: [{ id: "seg-1", title: "Intro", script: "Hello" }],
    });
    const job = JSON.parse(await Bun.file(created.job_path).text());
    expect(job.renderer).toBe("voicelayer-qwen3");

    expect((await getRendererConfigForVoiceProfile("local-reader")).qwen).toMatchObject({
      daemon_url: "http://127.0.0.1:8880",
      timeout_ms: 120000,
      timing_backend: "whisper-cli",
      pause_strategy: "punctuation",
      max_utterance_words: 14,
      min_utterance_words: 3,
      sentence_pause_seconds: 0.65,
      comma_pause_seconds: 0.25,
      trim_silence: true,
      silence_threshold_db: -45,
      silence_padding_seconds: 0.08,
      repair_word_timings: true,
      max_chunk_duration_seconds: 45,
      max_chunk_seconds_per_word: 3,
      max_chunk_retries: 1,
      reference_clip: "/tmp/local-reference.wav",
      reference_text: "local reference text",
    });
  } finally {
    restoreOverrides();
    if (previousProfilesFile === undefined) {
      delete process.env.SPOKENLAYER_PROFILES_FILE;
    } else {
      process.env.SPOKENLAYER_PROFILES_FILE = previousProfilesFile;
    }
    if (previousDataDir === undefined) {
      delete process.env.SPOKENLAYER_DATA_DIR;
    } else {
      process.env.SPOKENLAYER_DATA_DIR = previousDataDir;
    }
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  }
}

test("local profile overlay can select a local renderer without hardcoding profile names", checkLocalProfileOverlay);

for (const prefix of ["SPOKENLAYER_", "NARRATIONLAYER_"]) {
  test(`local profile overlay isolates and restores ${prefix}QWEN3 overrides`, async () => {
    const overrides = {
      [prefix + "QWEN3_REFERENCE_TEXT"]: "synthetic override",
      [prefix + "QWEN3_TIMEOUT_MS"]: "4567",
      [prefix + "QWEN3_PAUSE_STRATEGY"]: "none",
      [prefix + "QWEN3_MAX_CHUNK_RETRIES"]: "4",
    };
    await withEnv({
      SPOKENLAYER_QWEN3_REFERENCE_TEXT: undefined,
      SPOKENLAYER_QWEN3_TIMEOUT_MS: undefined,
      SPOKENLAYER_QWEN3_PAUSE_STRATEGY: undefined,
      SPOKENLAYER_QWEN3_MAX_CHUNK_RETRIES: undefined,
      ...overrides,
    }, async () => {
      await checkLocalProfileOverlay();
      for (const [key, value] of Object.entries(overrides)) expect(process.env[key]).toBe(value);
    });
  });
}

test("profile parser keeps render list values inside the render section", () => {
  const profiles = parseProfilesYaml(`profiles:
  - id: command-reader
    renderer: external-command
    voice_profile:
      id: command-reader
    render:
      command: /usr/bin/python
      args:
        - -m
        - local.runner
        - "{script}"
      output_ext: wav
`);

  expect(externalCommandConfigFromProfile(profiles[0])).toMatchObject({
    command: "/usr/bin/python",
    args: ["-m", "local.runner", "{script}"],
    output_ext: "wav",
  });
});

test("profile parser accepts SSOT metadata after the render section", () => {
  const profiles = parseProfilesYaml(`profiles:
  - id: theo-c4s
    renderer: voicelayer-qwen3
    voice_profile:
      id: theo-c4s
    render:
      reference_clip: /tmp/theo-c4s.wav
      reference_text: bright reference
    speaker: theo
    profile_version: c4s
    accepted: true
    aliases:
      - theo
`);

  expect(profiles[0]).toMatchObject({
    id: "theo-c4s",
    speaker: "theo",
    profile_version: "c4s",
    accepted: true,
    aliases: ["theo"],
  });
  expect(profiles[0].render).not.toHaveProperty("speaker");
  expect(profiles[0].render).not.toHaveProperty("accepted");
});

test("Qwen3 profiles can configure a private LoRA adapter path and inference scale", () => {
  const profiles = parseProfilesYaml(`profiles:
  - id: qwen3-lora-reader
    renderer: voicelayer-qwen3
    voice_profile:
      id: qwen3-lora-reader
    render:
      daemon_url: http://127.0.0.1:8880
      reference_clip: voices/ref.wav
      reference_text: local reference text
      lora_adapter_path: private-adapters/theo-qwen3/checkpoint-epoch-10
      lora_scale: 0.3
`, "/tmp/profiles/profiles.local.yaml");

  expect(qwenConfigFromProfile(profiles[0])).toMatchObject({
    reference_clip: "/tmp/profiles/voices/ref.wav",
    reference_text: "local reference text",
    lora_adapter_path: "/tmp/profiles/private-adapters/theo-qwen3/checkpoint-epoch-10",
    lora_scale: 0.3,
  });
});

test("speaker aliases resolve to the latest accepted canonical profile", async () => {
  const dataDir = createTempDir();
  const profileDir = createTempDir();
  const previousProfilesFile = process.env.SPOKENLAYER_PROFILES_FILE;
  const previousDataDir = process.env.SPOKENLAYER_DATA_DIR;
  const profilesPath = path.join(profileDir, "fixture.yaml");
  writeFileSync(
    profilesPath,
    `profiles:
  - id: theo-c4
    renderer: voicelayer-qwen3
    speaker: theo
    profile_version: c4
    accepted: false
    superseded_by: theo-c4s
    aliases:
      - theo
    voice_profile:
      id: theo-c4
    render:
      reference_clip: /tmp/theo-c4.wav
      reference_text: muffled
      model: qwen3-tts-4bit
  - id: theo-c4s
    renderer: voicelayer-qwen3
    speaker: theo
    profile_version: c4s
    accepted: true
    aliases:
      - theo
    voice_profile:
      id: theo-c4s
    render:
      reference_clip: /tmp/theo-c4s.wav
      reference_text: bright
      model: qwen3-tts-4bit
`,
  );
  process.env.SPOKENLAYER_PROFILES_FILE = profilesPath;
  process.env.SPOKENLAYER_DATA_DIR = dataDir;

  try {
    const profile = await findProfile("theo");
    expect(profile?.id).toBe("theo-c4s");

    const created = await createJobFromPayload({
      job_id: "alias-job",
      voice_profile: "theo",
      segments: [{ id: "seg-1", title: "Intro", script: "Hello" }],
    });
    const job = JSON.parse(await Bun.file(created.job_path).text());
    expect(job.voice_profile).toBe("theo-c4s");
    expect(job.renderer).toBe("voicelayer-qwen3");

    const explicitRenderer = await createJobFromPayload({
      job_id: "alias-explicit-renderer-job",
      voice_profile: "theo",
      renderer: "fake",
      segments: [{ id: "seg-1", title: "Intro", script: "Hello" }],
    });
    const explicitJob = JSON.parse(await Bun.file(explicitRenderer.job_path).text());
    expect(explicitJob.voice_profile).toBe("theo-c4s");
    expect(explicitJob.renderer).toBe("fake");
  } finally {
    if (previousProfilesFile === undefined) {
      delete process.env.SPOKENLAYER_PROFILES_FILE;
    } else {
      process.env.SPOKENLAYER_PROFILES_FILE = previousProfilesFile;
    }
    if (previousDataDir === undefined) {
      delete process.env.SPOKENLAYER_DATA_DIR;
    } else {
      process.env.SPOKENLAYER_DATA_DIR = previousDataDir;
    }
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(profileDir, { recursive: true, force: true });
  }
});

test("Qwen3 profiles surface voice-SSOT provenance fields", async () => {
  const profileDir = createTempDir();
  const previousProfilesFile = process.env.SPOKENLAYER_PROFILES_FILE;
  const profilesPath = path.join(profileDir, "fixture.yaml");
  const profileYaml = `profiles:
  - id: theo-c4s
    renderer: voicelayer-qwen3
    speaker: theo
    profile_version: c4s
    accepted: true
    reference_clip_sha: abc123
    voice_profile:
      id: theo-c4s
    render:
      reference_clip: voices/theo-c4s.wav
      reference_text: bright reference text
      model: qwen3-tts-4bit
      lora_adapter_path: private-adapters/theo-c4s
      lora_scale: 0.5
      eq_highshelf_hz: 3500
      loudness_target_db: -19
`;
  writeFileSync(profilesPath, profileYaml);
  process.env.SPOKENLAYER_PROFILES_FILE = profilesPath;

  const restoreOverrides = clearQwenOverrides();
  try {
    const profiles = parseProfilesYaml(profileYaml, profilesPath);
    expect(qwenConfigFromProfile(profiles[0])).toMatchObject({
      profile_id: "theo-c4s",
      profile_version: "c4s",
      reference_clip_sha: "abc123",
      model: "qwen3-tts-4bit",
    });

    expect((await getRendererConfigForVoiceProfile("theo")).qwen).toMatchObject({
      profile_id: "theo-c4s",
      profile_version: "c4s",
      reference_clip_sha: "abc123",
      model: "qwen3-tts-4bit",
      lora_adapter_path: path.join(profileDir, "private-adapters/theo-c4s"),
      lora_scale: 0.5,
      eq_highshelf_hz: 3500,
      loudness_target_db: -19,
    });

    process.env.NARRATIONLAYER_QWEN3_REFERENCE_CLIP = "/tmp/override.wav";
    expect((await getRendererConfigForVoiceProfile("theo")).qwen).toMatchObject({
      reference_clip: "/tmp/override.wav",
      reference_clip_sha: undefined,
    });
  } finally {
    if (previousProfilesFile === undefined) {
      delete process.env.SPOKENLAYER_PROFILES_FILE;
    } else {
      process.env.SPOKENLAYER_PROFILES_FILE = previousProfilesFile;
    }
    restoreOverrides();
    rmSync(profileDir, { recursive: true, force: true });
  }
});


test("profile resolves an independent colon pause including zero", () => {
  for (const seconds of [0, 0.7]) {
    const [profile] = parseProfilesYaml(`profiles:\n  - id: colon-reader\n    render:\n      colon_pause_seconds: ${seconds}\n`);
    expect(qwenConfigFromProfile(profile).colon_pause_seconds).toBe(seconds);
  }
});
