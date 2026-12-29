import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";

import {
  preflightQwen3LoraRun,
  prepareQwen3LoraDataset,
  prepareQwen3LoraDatasetFromFile,
} from "../src/qwen3-lora.js";

function createTempDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "narrationlayer-qwen3-lora-"));
}

test("Qwen3 LoRA preparation converts XTTS metadata into official raw JSONL", async () => {
  const dataDir = createTempDir();
  const clipsDir = path.join(dataDir, "clips");
  const outputDir = path.join(dataDir, "qwen3-lora");
  const trainMetadataPath = path.join(dataDir, "metadata_train.csv");
  const evalMetadataPath = path.join(dataDir, "metadata_eval.csv");
  const refAudioPath = path.join(dataDir, "ref.wav");
  await Bun.$`mkdir -p ${clipsDir}`.quiet();
  writeFileSync(path.join(clipsDir, "clip-1.wav"), "fake wav");
  writeFileSync(path.join(clipsDir, "clip-2.wav"), "fake wav");
  writeFileSync(refAudioPath, "fake ref wav");
  writeFileSync(
    trainMetadataPath,
    [
      "audio_file|text|speaker_name",
      "clip-1.wav|First transcript with punctuation.|THEO",
      "missing.wav|Missing audio should be skipped.|THEO",
    ].join("\n"),
  );
  writeFileSync(
    evalMetadataPath,
    "audio_file|text|speaker_name\nclip-2.wav|Eval transcript.|THEO\n",
  );

  try {
    const result = await prepareQwen3LoraDataset({
      train_metadata_csv: trainMetadataPath,
      eval_metadata_csv: evalMetadataPath,
      clips_dir: clipsDir,
      ref_audio: refAudioPath,
      output_dir: outputDir,
      speaker_name: "theo_lora",
      copy_audio: false,
      init_model_path: "Custom/Qwen3-TTS-Base",
    });

    expect(result.train_count).toBe(1);
    expect(result.eval_count).toBe(1);
    expect(result.skipped.length).toBe(1);
    expect(result.commands.prepare_train).toContain("prepare_data.py");
    expect(result.commands.train_lora).toContain("train-qwen3-lora.sh");
    expect(result.commands.train_lora).toContain(
      "INIT_MODEL_PATH='Custom/Qwen3-TTS-Base'",
    );

    const trainJsonl = (await Bun.file(result.train_raw_jsonl).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const evalJsonl = (await Bun.file(result.eval_raw_jsonl).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(trainJsonl).toEqual([
      {
        audio: path.join(clipsDir, "clip-1.wav"),
        text: "First transcript with punctuation.",
        ref_audio: refAudioPath,
      },
    ]);
    expect(evalJsonl).toEqual([
      {
        audio: path.join(clipsDir, "clip-2.wav"),
        text: "Eval transcript.",
        ref_audio: refAudioPath,
      },
    ]);

    const envFile = await Bun.file(
      path.join(outputDir, "qwen3-lora.env"),
    ).text();
    expect(envFile).toContain("SPEAKER_NAME=theo_lora");
    expect(envFile).toContain("LORA_SCALE=0.3");
    expect(envFile).toContain("PYTHON_BIN=python");
    const trainScript = await Bun.file(
      path.join(outputDir, "train-qwen3-lora.sh"),
    ).text();
    expect(trainScript).toContain('--init_model_path "$INIT_MODEL_PATH"');
    expect(trainScript).toContain(
      '"$PYTHON_BIN" "$QWEN_DIR/finetuning/sft_12hz_lora.py"',
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Qwen3 LoRA preflight validates prepared files and reports runtime blockers", async () => {
  const dataDir = createTempDir();
  const clipsDir = path.join(dataDir, "clips");
  const outputDir = path.join(dataDir, "qwen3-lora");
  const qwenDir = path.join(dataDir, "tools", "Qwen3-TTS");
  const loraToolsDir = path.join(dataDir, "tools", "qwen3-tts-lora-finetuning");
  const trainMetadataPath = path.join(dataDir, "metadata_train.csv");
  const refAudioPath = path.join(dataDir, "ref.wav");

  try {
    mkdirSync(path.join(qwenDir, "finetuning"), { recursive: true });
    mkdirSync(path.join(qwenDir, "qwen_tts", "core", "models"), {
      recursive: true,
    });
    mkdirSync(path.join(loraToolsDir, "scripts"), { recursive: true });
    mkdirSync(clipsDir, { recursive: true });
    writeFileSync(
      path.join(qwenDir, "finetuning", "prepare_data.py"),
      "# prepare\n",
    );
    writeFileSync(
      path.join(qwenDir, "finetuning", "sft_12hz_lora.py"),
      [
        "parser.add_argument('--torch_dtype')",
        "parser.add_argument('--device')",
        "parser.add_argument('--attn_implementation', default='eager')",
        "input_text_embedding = model.talker.text_projection(model.talker.model.text_embedding(input_text_ids))",
        "assert input_text_embedding.shape == input_codec_embedding.shape",
        "outputs = model.talker(inputs_embeds=input_embeddings, attention_mask=attention_mask, labels=codec_0_labels)",
        "hidden_states = outputs.hidden_states[0][-1][:, :-1, :]",
        "talker_hidden_states = hidden_states[codec_mask[:, 1:]]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(qwenDir, "qwen_tts", "core", "models", "modeling_qwen3_tts.py"),
      "loss = self.loss_function(logits=logits, labels=None, shift_labels=labels.contiguous(), vocab_size=self.config.vocab_size)\n",
    );
    writeFileSync(
      path.join(loraToolsDir, "scripts", "run_lora_train.sh"),
      "#!/usr/bin/env bash\n",
    );
    writeFileSync(path.join(clipsDir, "clip-1.wav"), "fake wav");
    writeFileSync(refAudioPath, "fake ref wav");
    writeFileSync(
      trainMetadataPath,
      "audio_file|text|speaker_name\nclip-1.wav|First transcript.|THEO\n",
    );

    await prepareQwen3LoraDataset({
      train_metadata_csv: trainMetadataPath,
      clips_dir: clipsDir,
      ref_audio: refAudioPath,
      output_dir: outputDir,
      qwen_dir: qwenDir,
      lora_tools_dir: loraToolsDir,
    });

    const result = await preflightQwen3LoraRun({
      run_dir: outputDir,
      python_bin: path.join(dataDir, "missing-python"),
    });

    expect(result.ready).toBeFalse();
    expect(result.counts.train_raw_rows).toBe(1);
    expect(result.counts.missing_audio_rows).toBe(0);
    expect(
      result.checks.find((check) => check.id === "dataset.train_raw")?.status,
    ).toBe("pass");
    expect(
      result.checks.find((check) => check.id === "runtime.python")?.status,
    ).toBe("fail");
    expect(
      result.blockers.some((blocker) => blocker.includes("Python runtime")),
    ).toBeTrue();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const [platform, arch, device] of [
  ["darwin", "arm64", "mps"],
  ["darwin", "x64", "cpu"],
  ["linux", "arm64", "cpu"],
] as const) {
  test(`Qwen3 LoRA preparation defaults to ${device} on ${platform}/${arch}`, async () => {
    const originalPlatform = process.platform;
    const originalArch = process.arch;
    const dataDir = createTempDir();
    const clipsDir = path.join(dataDir, "clips");
    const outputDir = path.join(dataDir, "qwen3-lora");
    const trainMetadataPath = path.join(dataDir, "metadata_train.csv");
    const refAudioPath = path.join(dataDir, "ref.wav");
    const originalDevice = process.env.DEVICE;
    const originalQwenDevice = process.env.QWEN3_LORA_DEVICE;

    try {
      Object.defineProperty(process, "platform", { value: platform });
      Object.defineProperty(process, "arch", { value: arch });
      delete process.env.DEVICE;
      delete process.env.QWEN3_LORA_DEVICE;
      mkdirSync(clipsDir, { recursive: true });
      writeFileSync(path.join(clipsDir, "clip-1.wav"), "fake wav");
      writeFileSync(refAudioPath, "fake ref wav");
      writeFileSync(
        trainMetadataPath,
        "audio_file|text|speaker_name\nclip-1.wav|First transcript.|THEO\n",
      );

      const result = await prepareQwen3LoraDataset({
        train_metadata_csv: trainMetadataPath,
        clips_dir: clipsDir,
        ref_audio: refAudioPath,
        output_dir: outputDir,
      });

      const envFile = await Bun.file(
        path.join(outputDir, "qwen3-lora.env"),
      ).text();
      const mps = device === "mps";
      expect(envFile.split("\n").find(line => line.startsWith("DEVICE="))).toBe(`DEVICE=${device}`);
      expect(envFile).toContain(mps ? "BATCH_SIZE=1" : "BATCH_SIZE=4");
      expect(envFile).toContain(mps ? "GRAD_ACCUM_STEPS=16" : "GRAD_ACCUM_STEPS=4");
      expect(envFile).toContain(mps ? "MIXED_PRECISION=no" : "MIXED_PRECISION=bf16");
      expect(envFile).toContain("ATTN_IMPL=eager");
      expect(envFile).toContain("TORCH_DTYPE=float32");
      expect(envFile).toContain(mps ? "LORA_RANK=8" : "LORA_RANK=16");
      expect(envFile).toContain(mps ? "LORA_ALPHA=16" : "LORA_ALPHA=32");

      const trainScript = await Bun.file(result.train_script_path).text();
      expect(trainScript).toContain('--torch_dtype "$TORCH_DTYPE"');
      expect(trainScript).toContain('--device "$DEVICE"');
      expect(trainScript).toContain('ATTN_IMPL="${ATTN_IMPL:-eager}"');
      expect(trainScript).not.toContain("flash_attention_2");
      expect(result.commands.train_lora).toContain(`DEVICE='${device}'`);
      expect(result.commands.train_lora).toContain("ATTN_IMPL='eager'");
      expect(result.commands.train_lora).toContain("TORCH_DTYPE='float32'");
    } finally {
      Object.defineProperty(process, "platform", { value: originalPlatform });
      Object.defineProperty(process, "arch", { value: originalArch });
      if (originalDevice === undefined) {
        delete process.env.DEVICE;
      } else {
        process.env.DEVICE = originalDevice;
      }
      if (originalQwenDevice === undefined) {
        delete process.env.QWEN3_LORA_DEVICE;
      } else {
        process.env.QWEN3_LORA_DEVICE = originalQwenDevice;
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test("Qwen3 LoRA preparation preserves explicit CUDA env path", async () => {
  const dataDir = createTempDir();
  const clipsDir = path.join(dataDir, "clips");
  const outputDir = path.join(dataDir, "qwen3-lora");
  const trainMetadataPath = path.join(dataDir, "metadata_train.csv");
  const refAudioPath = path.join(dataDir, "ref.wav");
  const cudaDevice = ["cuda", "0"].join(":");

  try {
    mkdirSync(clipsDir, { recursive: true });
    writeFileSync(path.join(clipsDir, "clip-1.wav"), "fake wav");
    writeFileSync(refAudioPath, "fake ref wav");
    writeFileSync(
      trainMetadataPath,
      "audio_file|text|speaker_name\nclip-1.wav|First transcript.|THEO\n",
    );

    const result = await prepareQwen3LoraDataset({
      train_metadata_csv: trainMetadataPath,
      clips_dir: clipsDir,
      ref_audio: refAudioPath,
      output_dir: outputDir,
      device: cudaDevice,
    });

    const envFile = await Bun.file(
      path.join(outputDir, "qwen3-lora.env"),
    ).text();
    expect(envFile).toContain(`DEVICE=${cudaDevice}`);
    expect(envFile).toContain("ATTN_IMPL=flash_attention_2");
    expect(envFile).toContain("TORCH_DTYPE=bfloat16");
    expect(result.commands.train_lora).toContain(`DEVICE='${cudaDevice}'`);

    const trainScript = await Bun.file(result.train_script_path).text();
    expect(trainScript).toContain(
      'ATTN_IMPL="${ATTN_IMPL:-flash_attention_2}"',
    );
    expect(trainScript).toContain('--device "$DEVICE"');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Qwen3 LoRA preparation honors QWEN3_LORA_DEVICE env over the platform default", async () => {
  const dataDir = createTempDir();
  const clipsDir = path.join(dataDir, "clips");
  const outputDir = path.join(dataDir, "qwen3-lora");
  const trainMetadataPath = path.join(dataDir, "metadata_train.csv");
  const refAudioPath = path.join(dataDir, "ref.wav");
  const originalDevice = process.env.DEVICE;
  const originalQwenDevice = process.env.QWEN3_LORA_DEVICE;

  try {
    // No explicit input.device; env should win over the host platform default (mps on darwin).
    delete process.env.DEVICE;
    process.env.QWEN3_LORA_DEVICE = "cpu";
    mkdirSync(clipsDir, { recursive: true });
    writeFileSync(path.join(clipsDir, "clip-1.wav"), "fake wav");
    writeFileSync(refAudioPath, "fake ref wav");
    writeFileSync(
      trainMetadataPath,
      "audio_file|text|speaker_name\nclip-1.wav|First transcript.|THEO\n",
    );

    const result = await prepareQwen3LoraDataset({
      train_metadata_csv: trainMetadataPath,
      clips_dir: clipsDir,
      ref_audio: refAudioPath,
      output_dir: outputDir,
    });

    const envFile = await Bun.file(
      path.join(outputDir, "qwen3-lora.env"),
    ).text();
    expect(envFile).toContain("DEVICE=cpu");
    expect(envFile).toContain("ATTN_IMPL=eager");
    expect(envFile).toContain("TORCH_DTYPE=float32");
    expect(envFile).not.toContain("flash_attention_2");
    expect(result.commands.train_lora).toContain("DEVICE='cpu'");
  } finally {
    if (originalDevice === undefined) {
      delete process.env.DEVICE;
    } else {
      process.env.DEVICE = originalDevice;
    }
    if (originalQwenDevice === undefined) {
      delete process.env.QWEN3_LORA_DEVICE;
    } else {
      process.env.QWEN3_LORA_DEVICE = originalQwenDevice;
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Qwen3 LoRA preflight asserts upstream label-shift and text_projection fixes", async () => {
  const dataDir = createTempDir();
  const clipsDir = path.join(dataDir, "clips");
  const outputDir = path.join(dataDir, "qwen3-lora");
  const qwenDir = path.join(dataDir, "tools", "Qwen3-TTS");
  const loraToolsDir = path.join(dataDir, "tools", "qwen3-tts-lora-finetuning");
  const trainMetadataPath = path.join(dataDir, "metadata_train.csv");
  const refAudioPath = path.join(dataDir, "ref.wav");

  try {
    mkdirSync(path.join(qwenDir, "finetuning"), { recursive: true });
    mkdirSync(path.join(qwenDir, "qwen_tts", "core", "models"), {
      recursive: true,
    });
    mkdirSync(path.join(loraToolsDir, "scripts"), { recursive: true });
    mkdirSync(clipsDir, { recursive: true });
    writeFileSync(
      path.join(qwenDir, "finetuning", "prepare_data.py"),
      "# prepare\n",
    );
    writeFileSync(
      path.join(qwenDir, "finetuning", "sft_12hz_lora.py"),
      [
        "parser.add_argument('--torch_dtype')",
        "parser.add_argument('--device')",
        "parser.add_argument('--attn_implementation', default='eager')",
        "input_text_embedding = model.talker.text_projection(model.talker.model.text_embedding(input_text_ids))",
        "assert input_text_embedding.shape == input_codec_embedding.shape",
        "outputs = model.talker(inputs_embeds=input_embeddings, attention_mask=attention_mask, labels=codec_0_labels)",
        "hidden_states = outputs.hidden_states[0][-1][:, :-1, :]",
        "talker_hidden_states = hidden_states[codec_mask[:, 1:]]",
      ].join("\n"),
    );
    writeFileSync(
      path.join(qwenDir, "qwen_tts", "core", "models", "modeling_qwen3_tts.py"),
      "loss = self.loss_function(logits=logits, labels=None, shift_labels=labels.contiguous(), vocab_size=self.config.vocab_size)\n",
    );
    writeFileSync(
      path.join(loraToolsDir, "scripts", "run_lora_train.sh"),
      "#!/usr/bin/env bash\n",
    );
    writeFileSync(path.join(clipsDir, "clip-1.wav"), "fake wav");
    writeFileSync(refAudioPath, "fake ref wav");
    writeFileSync(
      trainMetadataPath,
      "audio_file|text|speaker_name\nclip-1.wav|First transcript.|THEO\n",
    );

    await prepareQwen3LoraDataset({
      train_metadata_csv: trainMetadataPath,
      clips_dir: clipsDir,
      ref_audio: refAudioPath,
      output_dir: outputDir,
      qwen_dir: qwenDir,
      lora_tools_dir: loraToolsDir,
      device: "mps",
    });

    const result = await preflightQwen3LoraRun({
      run_dir: outputDir,
      python_bin: path.join(dataDir, "missing-python"),
    });

    expect(
      result.checks.find((check) => check.id === "qwen.sft_lora_mps_patch")
        ?.status,
    ).toBe("pass");
    expect(
      result.checks.find(
        (check) => check.id === "qwen.sft_lora_attention_patch",
      )?.status,
    ).toBe("pass");
    expect(
      result.checks.find(
        (check) => check.id === "qwen.sft_lora_label_shift_patch",
      )?.status,
    ).toBe("pass");
    expect(
      result.checks.find(
        (check) => check.id === "qwen.modeling_label_shift_patch",
      )?.status,
    ).toBe("pass");
    expect(
      result.checks.find(
        (check) => check.id === "qwen.sft_lora_text_projection_patch",
      )?.status,
    ).toBe("pass");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function prepareFixture(dir: string) {
  const input = {
    train_metadata_csv: path.join(dir, "train.csv"),
    clips_dir: dir,
    ref_audio: path.join(dir, "ref.wav"),
    output_dir: path.join(dir, "run"),
    python_bin: path.join(dir, "probe"),
    qwen_dir: dir,
  };
  writeFileSync(input.ref_audio, "reference");
  writeFileSync(path.join(dir, "clip.wav"), "clip");
  writeFileSync(input.train_metadata_csv, "clip.wav|clip");
  return input;
}

test("LoRA file config preserves explicit zero dropout and scale", async () => {
  const dir = createTempDir();
  try {
    const input = prepareFixture(dir);
    const config = path.join(dir, "config.json");
    writeFileSync(config, JSON.stringify({ ...input, lora_dropout: 0, lora_scale: 0 }));
    await prepareQwen3LoraDatasetFromFile(config);
    const lines = (await Bun.file(path.join(input.output_dir, "qwen3-lora.env")).text()).split("\n");
    expect(lines.filter(line => /^LORA_(DROPOUT|SCALE)=/.test(line))).toEqual([
      "LORA_DROPOUT=0",
      "LORA_SCALE=0",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("copied clips keep their transcripts across duplicate names within and between splits", async () => {
  const dir = createTempDir();
  try {
    const input = prepareFixture(dir);
    for (const name of ["first", "second", "eval"]) {
      mkdirSync(path.join(dir, name));
      writeFileSync(path.join(dir, name, "001.wav"), name);
    }
    writeFileSync(input.train_metadata_csv, "first/001.wav|first\nsecond/001.wav|second\nclip.wav|clip");
    const evalPath = path.join(dir, "eval.csv");
    writeFileSync(evalPath, "eval/001.wav|eval");
    const run = await prepareQwen3LoraDataset({
      ...input, copy_audio: true, eval_metadata_csv: evalPath,
    });
    const contents = [];
    for (const file of [run.train_raw_jsonl, run.eval_raw_jsonl]) {
      for (const line of (await Bun.file(file).text()).trim().split("\n")) {
        const { audio, text } = JSON.parse(line);
        expect(path.dirname(audio)).toBe(path.join(input.output_dir, "audio"));
        if (text === "clip") expect(path.basename(audio)).toBe("clip.wav");
        contents.push([text, await Bun.file(audio).text()]);
      }
    }
    expect(contents).toEqual(["first", "second", "clip", "eval"].map(name => [name, name]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const reference of ["a-2.wav", "a.wav"]) {
  test(`generated clip names yield to the reference at ${reference} and other recordings`, async () => {
    const dir = createTempDir();
    try {
      const input = prepareFixture(dir);
      const audioDir = path.join(input.output_dir, "audio");
      mkdirSync(audioDir, { recursive: true });
      input.ref_audio = path.join(audioDir, reference);
      writeFileSync(input.ref_audio, "reference");
      const existing = path.join(audioDir, "a-3.wav");
      writeFileSync(existing, "keep");
      for (const name of ["one", "two"]) {
        mkdirSync(path.join(dir, name));
        writeFileSync(path.join(dir, name, "a.wav"), name);
      }
      writeFileSync(input.train_metadata_csv, "one/a.wav|one\ntwo/a.wav|two");
      const run = await prepareQwen3LoraDataset({ ...input, copy_audio: true });

      expect(await Bun.file(input.ref_audio).text()).toBe("reference");
      expect(await Bun.file(existing).text()).toBe("keep");
      const rows = (await Bun.file(run.train_raw_jsonl).text()).trim().split("\n").map(line => JSON.parse(line));
      expect(rows).toHaveLength(2);
      expect(rows.map(row => path.basename(row.audio))).toEqual([reference === "a.wav" ? "a-2.wav" : "a.wav", "a-4.wav"]);
      for (const row of rows) {
        expect(row.ref_audio).toBe(input.ref_audio);
        expect(await Bun.file(row.audio).text()).toBe(row.text);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("reusing a run without evaluation rows omits old validation codes", async () => {
  const dir = createTempDir();
  try {
    const input = prepareFixture(dir);
    writeFileSync(input.python_bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const evalPath = path.join(dir, "eval.csv");
    writeFileSync(evalPath, "clip.wav|validation");
    await prepareQwen3LoraDataset({ ...input, eval_metadata_csv: evalPath });
    const codes = path.join(input.output_dir, "val_with_codes.jsonl");
    writeFileSync(codes, "{}\n");
    const script = path.join(input.output_dir, "train-qwen3-lora.sh");
    const args = async () => (await Bun.$`bash ${script}`.quiet().text()).split("\n");
    expect(await args()).toContain("--val_jsonl");
    await prepareQwen3LoraDataset(input);
    expect(await args()).not.toContain("--val_jsonl");
    writeFileSync(evalPath, "missing.wav|missing");
    await prepareQwen3LoraDataset({ ...input, eval_metadata_csv: evalPath });
    expect(await args()).not.toContain("--val_jsonl");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preflight terminates when a successful probe logs after its JSON", async () => {
  const dir = createTempDir();
  try {
    const input = prepareFixture(dir);
    writeFileSync(input.python_bin, '#!/bin/sh\necho \'{"missing":[]}\'\necho shutdown\n', { mode: 0o755 });
    await prepareQwen3LoraDataset(input);
    // Isolate the synchronous parser so a loop cannot block the test timeout.
    const child = Bun.spawn([
      process.execPath, path.resolve(import.meta.dir, "../src/cli.ts"),
      "qwen3-lora-preflight", input.output_dir, "--json",
    ], { stdout: "pipe" });
    const deadline = setTimeout(() => child.kill("SIGKILL"), 2000);
    try {
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      expect(JSON.parse(output).checks).toContainEqual(expect.objectContaining({
        id: "runtime.python", status: "fail", detail: expect.stringContaining("non-JSON"),
      }));
    } finally {
      clearTimeout(deadline);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
