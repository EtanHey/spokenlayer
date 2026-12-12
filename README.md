# SpokenLayer

SpokenLayer (formerly NarrationLayer) is a public-safe, backend-neutral narration service for agents.
It turns structured explanatory scripts into durable narrated assets with
renderer pluggability (`fake` for deterministic local smoke tests and
`voicelayer-qwen3` for an optional local VoiceLayer daemon, and
`external-command` for local model runners such as F5-TTS MLX or IndexTTS2).

It is intentionally not Theo-specific: renderer backends are adapters only, and
repo identity stays neutral.

## Renamed from NarrationLayer

SpokenLayer was called NarrationLayer. Every old name still works, so nothing needs to change
at once:

| Old name | New name | How the old name keeps working |
|---|---|---|
| package `narrationlayer` | `spokenlayer` | not published; consumers import `src/api/index.ts` by path |
| bins `narrationlayer`, `narrationlayer-mcp`, `narrationlayer-local-tts` | `spokenlayer`, `spokenlayer-mcp`, `spokenlayer-local-tts` | same files, both names in `package.json` `bin`; `bun run narrationlayer` still runs the CLI |
| env `NARRATIONLAYER_<NAME>` | `SPOKENLAYER_<NAME>` | `src/core/env.ts`: the new name wins when set, the old one is the fallback, with one deprecation note on stderr |
| `~/.narrationlayer`, `~/.config/narrationlayer`, `~/.local/state/narrationlayer` | `~/.spokenlayer`, `~/.config/spokenlayer`, `~/.local/state/spokenlayer` | `src/home-dirs.ts`: an old folder is used in place while the new one is absent; `spokenlayer migrate-data` copies it, marks the copy and never deletes the original |
| GitHub repo `EtanHey/narrationlayer` | `EtanHey/spokenlayer` | GitHub redirects the old URL for web, git and API; local clones were repointed |
| MCP server `narrationlayer-mcp` | `spokenlayer-mcp` | the server starts under either bin name |
| MCP tools `create_narration_job`, `render_narration_job`, `get_narration_status`, `get_narration_result`, `list_narration_jobs` | `spokenlayer_create_job`, `spokenlayer_render_job`, `spokenlayer_get_status`, `spokenlayer_get_result`, `spokenlayer_list_jobs` | still listed and answered (`src/contract.ts` `LEGACY_MCP_TOOL_ALIASES`) |

Unchanged on purpose: the job and timing JSON field names (including `narrationlayer_commit` in provenance), the render
and checks versions, and the take-cache keys. Renaming re-renders nothing.

## Storage

- Default data directory: `~/.spokenlayer` (an existing `~/.narrationlayer` is used in place while `~/.spokenlayer` is absent)
- Override with `SPOKENLAYER_DATA_DIR` (or the older `NARRATIONLAYER_DATA_DIR`)
- `bun run spokenlayer migrate-data [--dry-run]` copies the old data, config and state folders to their new names
- Job and segment IDs must be 1–128 ASCII letters, digits, dots, underscores or
  hyphens, starting with a letter or digit. Unsafe IDs are rejected, not rewritten.
  Omitted IDs still default to a UUID for jobs and `segment-N` for segments.
- Legacy jobs with invalid job IDs (for example, `my job`) still list, but
  `status`/`result`/`render` refuse them with `Invalid job_id`. Invalid segment IDs
  (for example, `Intro (part 1)`) make `result`/`render` refuse with `Invalid segment_id`.
  Recreate affected jobs with valid job and segment IDs.
- Each job is stored under `<data-dir>/jobs/<job-id>/` with:
  - `job.json`
  - `status.json`
  - `manifest.json`
  - `DONE` or `FAILED`

## Install

```bash
bun install
```

## Library Use

The package's front door is `src/api/index.ts` (`import { renderJob } from "spokenlayer"`):
jobs, spoken-form text, the planning `Piece` and its two policies, word timing, the
local TTS runner and its take cache, and the teleprompter. Other modules are not
importable by package name, except the legacy file paths kept for existing callers.
The module map, the import rules and the tests that enforce them are in
[docs/architecture.md](docs/architecture.md).

## CLI

```bash
bun run spokenlayer doctor
bun run spokenlayer create-job <job.json>
bun run spokenlayer render <job-id>
bun run spokenlayer status <job-id>
bun run spokenlayer result <job-id>
bun run spokenlayer dashboard <job-id> --open
bun run spokenlayer bakeoff-create <bakeoff.json>
bun run spokenlayer qwen3-lora-prepare <config.json>
bun run spokenlayer qwen3-lora-preflight <run-dir>
bun run spokenlayer list-jobs
bun run spokenlayer watch <job-id>
```

`words.json` files rendered before PR #33 can fail the narration gate's COUNT
check for respelled terms because they may contain spoken tokens instead of
authored display words. Re-render the job with the current version using
`bun run spokenlayer render <job-id>` to regenerate its timing artifacts;
this invokes the job's configured renderer and replaces its output artifacts.

Use `--json` with `doctor`, `create-job`, `render`, `bakeoff-create`,
`qwen3-lora-prepare`, and `qwen3-lora-preflight` for machine-readable stdout.
`status`, `result`, `dashboard`, and `list-jobs` always emit JSON.

### Live speech

For read-aloud in any local client, start a loopback server with a registered Qwen3
clone profile. Profile and bearer-token resolution stays in this process:

```bash
spokenlayer live --profile <name> --port 8890
```

The default profile is `SPOKENLAYER_LIVE_PROFILE`, or the `qwen3-voice` template
(which needs real local reference configuration). Use `SPOKENLAYER_PROFILES_FILE`
to load profiles outside this checkout. The daemon must already be available;
the live server never starts or reconfigures it. Nothing plays on the server.

Only `127.0.0.1:<port>` and `localhost:<port>` Host headers are accepted. Requests
with an Origin must use an exact configured origin (defaults: `t3code://app` and
`t3code-dev://app`). Repeat `--allow-origin <origin>`, or set the comma-separated
`SPOKENLAYER_LIVE_ORIGINS`, to replace those defaults. Native clients and
desktop shells that omit Origin receive `Access-Control-Allow-Origin: *`,
including on preflight, and still need an allowed Host. The server rejects
`Origin: null` from opaque origins and never allows CORS credentials.
Use `http://127.0.0.1:<port>`; the server binds IPv4 loopback.

| Request | Result |
|---|---|
| `GET /v1/health` | `200 {ok, warm, profile, version}`; `warm` observes daemon model residency. `503` if unavailable. |
| `POST /v1/warmup` | `200 {ok: true, warm}` after a health probe. Only an unloaded daemon needs a tiny synthesis, once per unloaded episode; failed attempts are throttled for 60 seconds. Speak preempts it. Concurrent calls share it. `502` on failure. |
| `POST /v1/speak` with `{text, format: "plain"\|"markdown"}` | `202 {id, pieces: [{index, text, padAfterSeconds}]}` immediately, reserving FIFO synthesis and playback order across clients. |
| `POST /v1/prefetch` with the same body as Speak | `202 {status:"ready"}` once the opening piece is cached. It stays outside the playback queue. A newer prefetch from the same client or a Speak job starting synthesis can drop it (`202 {status:"dropped"}`). While Speak is synthesizing or caching is disabled it returns `202 {status:"skipped"}`. |
| `GET /v1/speak/:id/piece/:n` | Waits for complete `audio/wav` or `audio/mpeg`, selected with `--audio-format`; `404` for unknown/expired IDs or out-of-range indices, `410` after Stop, `422 {skip:true, reason, index}` after two duration, deadline or generation-limit failures, `502` on other synthesis failure. |
| `DELETE /v1/speak/:id` | `204`, including repeat cancellation. Stops all jobs owned by the calling client, aborting active synthesis and releasing waiting GETs. Other clients keep their place. |
| `POST /v1/speak/:id/play-end` | `204` releases the playback slot after the client finishes playing. Queued jobs return `409`. |
| `GET /v1/speak/:id/events` | `200 text/event-stream`: `queued` with `position` (zero for active) and `speakingClient`, then `piece-ready` with index, text, pad, duration, synthesis time and cache state; `piece-failed` with index, text, pad, a short excerpt, and reason `duration` or `generation-limit` for skipped file pieces, or `runaway_cut` or `pause_release` for skipped PCM pieces; then `done` for synthesis completion, `cancelled` or `error`. Set `?playback=1` to keep the stream open after `done`. Without it, the stream ends at `done` and reconnecting with its terminal `Last-Event-ID` gets `204`. Unknown IDs return `404`, cancelled IDs `410`. |

A client with a streaming clone daemon can request `"playbackFormat":"pcm-ndjson-v1"`
on Speak. When the 202 response echoes that format, open one
`GET /v1/speak/:id/stream` with the same owner headers. Keep the playback SSE
lease until the final sample and pad have played, then POST `play-end`. Stop with
`DELETE /v1/speak/:id/stream`. This fences only the named read. A missing
format in the 202 response selects the existing piece endpoint.

The NDJSON response opens with `read-start` (version 1, 24 kHz mono s16le).
Every record has a contiguous `seq` and a read-global `sample_offset`.
`audio` carries the piece `index`, sample count `samples` and base64 `pcm`.
`piece-start` and `piece-end` delimit pieces. Apply each `pad.seconds` on the
playback clock while keeping the source cursor stationary. A runaway cut fades
the final 30 ms of available audio. `retry` carries the global `cut_at_sample`
and `repeated_from_piece_start` when word alignment is unavailable. A second
cut emits `skip` with a reason and excerpt and continues to the next piece.
Require exactly one final `read-end` with `status:"ok"` for successful completion.
An error or truncated response after audio starts requires an explicit new read.

When a 512 KiB PCM staging buffer stays full without a pull for 60 seconds
(`live --pause-release-ms 60000`, at least 45000), the server releases the upstream worker.
The playback lease stays active. On resume the client receives the buffered
samples, faded over 30 ms, then a `retry` with reason `pause_release` before the piece repeats
from its start. A fully received piece plays once. A failed lookahead
can restart silently until the piece emits its first audio record, even after
`piece-start`. This recovery, pause releases and runaway cuts share one
restart per piece. A cut or release with no restart left emits `skip`.

PCM uses raw daemon samples with the selected model and voice reference.
File-based EQ, tempo, loudness processing and the MP3/WAV disk cache belong to
the piece path. A prefetch with the same playback format stages the first piece
in memory and returns `202 {status:"prefetching", playbackFormat:"pcm-ndjson-v1"}`.
A matching owner and opening text can claim that same attempt. Only validated
complete PCM counts as a cache hit. Staged work expires after 30 seconds.

The client plays pieces in index order and inserts `padAfterSeconds` as silence.
Markdown code blocks are omitted, then the usual speech normalization and
profile breathing pauses apply. Text predicted at twelve seconds or less is kept
whole by default. Longer replies open at the first clause or sentence boundary
within roughly four to fourteen words; a nearby conjunction or line boundary is
preferred over a word-count fallback, and tiny openings merge forward. Later
pieces group sentences toward 13.5 predicted seconds (0.0593 seconds per
character, with a 0.344 seconds per word floor), with a thirty-second maximum.
When a sentence exceeds that maximum, the best available natural break is used
before falling back to a word boundary. Paragraphs may share a piece: the server
assembles their audio with at least one second of internal silence. A paragraph
at a piece boundary retains its client-inserted pad. Punctuation stays in the
synthesis text.
`--later-seconds` tunes the continuation target. `--no-split-under-seconds` tunes
the twelve-second threshold; zero disables it. `--later-words` remains a comparison
alias, converted to seconds at the corpus word rate. MP3 is the default transport.
`--first-words` sets the opening's word-count fallback, and `--audio-format mp3|wav`
and `--policy whole|breathing|short-first|buffered` support silent comparisons.
`--max-words` and `--min-words` apply only to the legacy breathing/short-first
clause policies. The thirty-second duration bound applies to buffered planning;
`whole` intentionally bypasses splitting for benchmark comparisons.
This path skips offline word checks and timing recognition. A duration-implausible
or timed-out piece gets one fresh retake. The daemon exposes no generation-start
acknowledgement, so the first attempt allows sixty seconds for external queue wait
in addition to three times predicted audio duration, with a twenty-second minimum
and the profile timeout as its ceiling. A retry gets the full profile timeout.
These are transport bounds, not measured generation time. If both fail, no audio
is served for that piece: clients skip it on `piece-failed` or HTTP `422` and
continue. This coarse screen does not check words or pronunciation.

Live pieces use model-aware content-hash keys in a separate `tts-cache/live-v1`
namespace, so they cannot replace checked offline takes. The cache is capped at
64 MiB, evicting the least recently read audio and its receipt first. `--no-cache`
measures fresh synthesis. Cache hits bypass daemon health and synthesis, but
still wait for their playback slot. The last known model identity is persisted
with the cache and refreshed by health probes; it remains a synthesis pin.
MP3 without profile processing is measured directly from complete MP3 frames;
other formats and EQ/tempo/loudness settings use ffmpeg. Only daemon calls occupy
the synthesis FIFO; conversion, probing and cache writes can overlap the next call.

Each browser Origin identifies one client. Native clients send a stable
`X-SpokenLayer-Client` header on every request; omitted IDs share `local`.
`X-SpokenLayer-Client-Name` optionally supplies a display name for queue events.
These headers identify queue ownership, not authentication. Job endpoints require
the creating client identity. Speak replaces that client's queued and active jobs;
other clients stay FIFO without preemption, including cached replays.

The server withholds a queued job's audio and piece-ready events until the
previous client's playback slot ends. Playback clients keep `/events?playback=1`
open through pauses and speed changes, including after `done`. They play pieces
in index order, insert the pads and POST `play-end` after the final audio finishes
or DELETE to stop. If the stream disconnects, an open piece request or a
reconnection within 30 seconds keeps the job alive. An active slot expires after
30 minutes, even with the stream open.

Clients using only finite progress streams or piece requests have a duration-based
fallback. With no requests open, a fully delivered job releases after its
projected playback time (audio, pads and 500 milliseconds per piece); a partially
delivered job gets another 30 seconds beyond the delivered tail to request more.

Invalid requests return `400`, non-JSON speak bodies `415`, disallowed Host/Origin
`403`, bodies above 64 KiB `413`, and a full queue `429`. Retained jobs expire ten minutes after last access; active playback stays protected by its playback/abandonment timers. At most
eight are retained. The server binds only to IPv4 loopback: it is for a client on
the same machine. SSE reconnects can use `Last-Event-ID` to resume after a piece;
late subscribers receive ready pieces and synthesis completion. Word timing and
microphone streaming are not part of this API.

`spokenlayer live-bench --out <dir> --label <name> [--warmup|--warmup-overlap] [--audio-dir <dir>]`
silently requests a fixed five-text corpus and writes JSON plus `TABLE.md`.
`--corpus <file>` accepts an array of strings or `{name, text, format}` objects.
TTFS measures the speak request through the first complete piece download;
The overlap option sends warmup concurrently with the first Speak.
Gaps simulate playback from all concurrently requested piece completion times,
WAV durations and pads. This is a transport measurement and duration plausibility
screen, without speaker playback or a pronunciation/voice-quality verdict.

### Take checks for narration builds

Run `spokenlayer check-take <wav> --sent <text-file> --words <words.json> --voice <id> --pitch-ceiling <hz>` after synthesis and recognition (ffmpeg required). It prints a JSON verdict and exits 0 on pass, 1 for a failing take, or 2 for usage, input or decode errors. Supply spoken text and an array of `{word, start, end}` recognition records. The first-word screen lowercases and removes everything except ASCII letters and digits, skips leading symbol-only tokens, searches only the first three recognised tokens, accepts a word split across consecutive tokens, and matches English number words to digits in either direction (up to three tokens). This screens recognition rather than proving an acoustic omission. The build supplies each voice's pitch ceiling from that voice's controls; there is no global default. Pitch uses a dependency-free YIN difference estimator at 8 kHz, 64 ms frames, 10 ms hop, 65–450 Hz and threshold 0.2. Only full nonoverlapping one-second windows with at least ten voiced frames are judged; skipped windows have a null median. JSON reports all full windows and those above the ceiling. No judged windows fails the combined verdict. Octave and recognition errors remain possible; the build owns regeneration.

`openingPitch` catches a shouted opening that stays under the ceiling. From the same YIN frames, it takes the median of the voiced frames in the first 2 s after the first voiced frame, and the median of every voiced frame after that. The take fails when the opening median is more than 1.8× the body median. It needs at least 20 voiced opening frames and 50 voiced body frames; with fewer, it says "not judged: too little voiced opening or body" and does not fail. The runner's `--take-checks` applies it as a pitch gate, so the take is retried with the reason `opening-pitch: opening pitch 2.0× body (280 Hz vs 140 Hz)` and is never kept as the best word-mismatch take. The 1.8× line comes from one page's 114 expert takes: the take heard as yelling measured 2.00×, the next 1.69×, the median 1.14×.

The JSON also includes `wordMatch`: a whole-take, token-level edit alignment with
zero-based sent/recognised positions, deletion/insertion/substitution evidence and
recognition times (null for a deletion, which names a boundary). Any remaining edit
fails `pass`. Empty recognition fails. This is an English/Latin-script recognition
screen; recognition can repair an audible defect and make it invisible to this check.
Setting (a), the default, tolerates case/punctuation, exact split/join groups of up to
three tokens, explicit apostrophe contractions (including is/has and would/had alternatives),
English integer words through 99 versus digits, and Levenshtein distance at most one
when both words have at least six letters. Contraction tokens are excluded from this
one-letter allowance; other apostrophe words, such as possessive names, retain it.
No missing/extra-word allowance is applied. Spelling tolerance can also hide a genuine
one-letter substitution. Every `--take-checks` attempt, including cache hits and short
takes with unjudged pitch, checks the whole spoken text with whisper-cli after pitch
acceptance; mismatches use the bounded retry loop. At the retry bound, the runner publishes the
pitch-passing take with the fewest word edits (ties keep the earliest). The receipt
records `wordMatch.keptBest: true` and each attempt's edit count; this take is never
written to the take cache, so rebuilding tries again. Pitch give-up throws only when no pitch-passing take exists; a final pitch rejection
still publishes an earlier usable best take. Non-Latin-only spoken text skips word
judging with `wordMatch.note: "not judged: no Latin-script words"`.
Recognition errors fail without a
retry or publication. This requires a Whisper model; `SPOKENLAYER_WHISPER_BINARY`
can override the binary for all Whisper callers. Take checks pin
`~/.cache/whisper/ggml-large-v3-turbo.bin`, record its name in the receipt, and fail
with its expected path when missing; they do not use the general model fallback
or `SPOKENLAYER_WHISPER_MODEL`. Audio bytes,
pauses and the render version are unchanged.

The checked take may also carry raw timed words bound to its WAV and recognizer.
See the [kept-take recognition receipt](docs/architecture.md#kept-take-recognition-receipt).

After recognition, every `--take-checks` attempt also checks for a cut ending
(`cutEnding` in `src/quality/take-checks.ts`): the take stopped while its last word was
still sounding. The take is decoded at 16 kHz; the audio end is the first sample of any
trailing digital silence. The check measures the 25 ms window that ends 10 ms before the
audio end against the take's speech level (the mean of the 20 ms frames within 25 dB of
the loudest). The take fails when that window is 8 dB or less under speech level, or 12 dB
or less when the last recognised word also ends within 20 ms of the audio end. A window
quieter than -45 dBFS never fails. Recognised timing alone never fails a take, because the
recogniser also stretches clean last words to the end. A word can also fade out before it is
finished, leaving a quiet tail. Fade detection measures each 50 ms pair in the last 150 ms
of sound. A pair qualifies only when its own starting 10 ms frame is within 3 dB of speech
level and above the audibility floor; the fall must reach 7 dB per 10 ms.
**Fade rejection is off by default pending more listening labels.** Both commands accept
`--reject-fades` to opt in (the runner requires `--take-checks`); programmatic callers set
`takeChecks.rejectFades: true`, or `CutEndingOptions.rejectFades: true` on the checker.
Without that setting a detected fade is reported and does not reject or re-make a take.
The receipt records `fadeDetected`, `fadeDbPer10ms` and the same pair's `fadePeakRelDb` at
the take end, and `cutJoins.fadeMeasurements` for every judged join. Opting in uses a distinct
cache key; absent and false preserve the default key. A cut take uses the bounded retry
loop like a pitch failure and is never kept as the best word-mismatch take. The receipt's
`takeChecks.cutEnding` records the kept take's tail level. `check-take` runs the same check
on the finished take with its `--words`, through the same code (`cutTakeEnd` in
`src/quality/check-take.ts`); it needs no `--pieces`. A cut ending fails the verdict (exit 1),
and the JSON's `cutEnding` has the receipt's fields.

The same check, with the same thresholds, runs on the end of every breathing piece except
the last (`cutPieceEndings`): each piece is its own generation, so it is measured on its own
audio as joined, against its own speech level, with the recognised words whose start falls
in that piece and its pause. The runner adjusts the absolute audibility floor by the
applied output gain, so a quiet piece boosted by loudness normalization is judged at its
published level; the relative thresholds stay unchanged. A cut piece fails the take through
the same retry loop; the receipt's `takeChecks.cutJoins` lists each cut piece (number, text, measure, tail level, end
time). A cache hit renders no pieces, so its joins are recorded as not judged.

`check-take --pieces <dir>` runs the same join check on a finished take, with the same code
and thresholds (`cutJoinsInKeptPieces` in `src/quality/check-take.ts`). `<dir>` is the
runner's `--keep-pieces` directory for that take (`pieces.json` plus each piece's WAV); the
take's receipt names it as `keptPieces.dir`. A cut piece fails the verdict (exit 1), and
the JSON's `cutJoins` lists it as the receipt does. Kept pieces whose total length differs
from the take's by more than 20 ms, or whose rows have malformed or inconsistent timing/counts,
are an input error (exit 2). Without `--pieces`,
`cutJoins.judged` is `false` and stderr says "joins not judged": the piece boundaries are
not re-found by splitting the finished take at its silences, and the verdict comes from the
other checks alone. A one-piece take has no join to judge (`piecesChecked: 0`).

Each checked take frozen in the cache records the take-checks version it passed and its WAV's SHA-256 in
`<key>.checks.json` beside `<key>.wav` (`TAKE_CHECKS_VERSION` in
`src/pipelines/local-tts/take-cache.ts`; raised when a check is added or made stricter, apart
from `LOCAL_TTS_RENDER_VERSION`). The digest is validated against the copied candidate,
so an interrupted replacement or a newer writer's sidecar cannot attest different bytes.
A missing or mismatched digest counts as an unrecorded version.
A hit whose recorded version is older or missing is re-made
when its text has breathing joins, because its pieces are gone and the joins cannot be judged.
Re-splitting the frozen WAV at its pauses was measured and rejected: on 943 real pieced takes
the pauses matched the plan on only 575, and their edges moved by up to 97 ms after the
loudness pass. A hit without joins is judged whole as before and recorded as current once kept.
The receipt's `takeChecks.cachedChecks` says which happened; a current hit has no such field.

`check-take --word-check-setting a|b|c|d` selects alternatives: (b) additionally
ignores jargon substitutions with character edit distance / maximum length <= 0.5;
(c) also ignores common-word substitutions unless both tokens have 4+ letters or
the recognized token is common; (d) judges only deletions and insertions. Settings
(b)/(c) require `--word-dictionary <newline-delimited-file>` (default
`/usr/share/dict/words`); a missing dictionary is an input error. Jargon means absent
from that normalized dictionary, camelCase, containing digits, or capitalized within
a sentence. These alternatives filter the same alignment; ignored substitutions stay
in `ignoredEdits`. The pipeline API accepts `takeChecks.wordCheckSetting` and, for
(b)/(c), `takeChecks.commonWords`. The page build can use `bun bin/local-tts-runner.ts --text "..." --output out.wav
--reference <profile> --take-checks --pitch-ceiling <hz> --take-retries 2
--word-check-setting a` (plus its auth/profile flags). The runner also accepts
`--word-dictionary <path>` for (b)/(c). `check-take` remains a diagnostic that exits 1
on word mismatches; runner publication uses the keep-best rule.
The page-corpus comparison did **not** meet the
15% acceptance gate for any setting; retain opt-in use pending review of its failure
rate. Setting (a) retains the greatest detection coverage, not a claim of corpus
acceptance.


## MCP

Starts a stdio MCP server in `src/mcp-server.ts` exposing:

- `spokenlayer_create_job`
- `spokenlayer_render_job`
- `spokenlayer_get_status`
- `spokenlayer_get_result`
- `spokenlayer_list_jobs`

The server is `spokenlayer-mcp` (also startable as `narrationlayer-mcp`), and it still lists and answers the
NarrationLayer tool names (`create_narration_job` and the rest) as deprecated aliases; see `docs/mcp-contract.md`.

```bash
bun run mcp-server
```

## Manifest & Teleprompter Contracts

- `schemas/narration-job.schema.json`
- `schemas/render-manifest.schema.json`
- `schemas/words.schema.json`
- `docs/mcp-tools.json`

The manifest contract includes segment artifact references (`audio_path`,
`words_path`). Each words file contains `word`, `start`, `end`, and optional
`confidence` fields plus timing availability metadata.

## Local Profiles

Public repo defaults are neutral. Copy `profiles.example.yaml` to ignored
`profiles.local.yaml` for private local voice profiles. A local profile can map a
private `voice_profile` id to `voicelayer-qwen3` without committing private
reference audio, transcripts, tokens, or cloned voice materials.
For local model bakeoffs, use `external-command` profiles that point to ignored
runner scripts and reference files outside git.

`SPOKENLAYER_PROFILES_FILE` can point at one or more extra profile files
separated by the platform path delimiter.

For local cloned-voice dashboard demos, set `timing_backend: whisper-cli` in the
ignored profile. SpokenLayer will measure the rendered MP3 duration with local
audio tooling and use Whisper token timestamps for teleprompter word timing when
available. Set `pause_strategy: punctuation` to synthesize shorter utterances and
insert real silence at sentence and comma boundaries instead of relying on prompt
text such as bracketed pause instructions. For cloned-voice adapters, enable
`trim_silence: true` and `repair_word_timings: true` to remove long generated
tails and fall back from bad Whisper word timestamps to script-based timings.
Use a moderate `max_utterance_words` value so adjacent short sentences can stay
in one take instead of creating noisy join boundaries. The Qwen3 adapter also
rejects runaway chunks with implausible duration for the requested word count;
it retries once by default before failing the segment. Use
`max_chunk_duration_seconds`, `max_chunk_seconds_per_word`, and
`max_chunk_retries` to tune that guard for a local profile.

Qwen3 LoRA profiles can add `lora_adapter_path` and `lora_scale`. When these
fields are present, SpokenLayer forwards them to the Qwen3 daemon and fails
closed unless the daemon explicitly confirms the adapter was applied.

## Local Model Bakeoffs

`bakeoff-create` expands a shared script set into one normal SpokenLayer job
per candidate. Each candidate names a `voice_profile` and renderer, so local
Qwen3, F5-TTS MLX, IndexTTS2, VoxCPM2, or future runners can be compared through
the same manifest and dashboard contract.

The public repo only stores neutral specs and runner templates. Real voice
reference media, transcripts, LoRA adapters, model checkpoints, and command
paths belong in ignored local files.

`qwen3-lora-prepare` converts a private XTTS/Coqui-style metadata CSV
(`audio_file|text|speaker_name`) into Qwen3-TTS raw JSONL files and writes local
launcher scripts for Qwen data-code extraction and LoRA training. See
`examples/qwen3-lora-prepare.example.json`. Run `qwen3-lora-preflight` against
the generated run directory before starting training; it verifies the raw JSONL,
audio paths, 24 kHz sample rates, patched Qwen files, LoRA launcher scripts,
Python imports, and CUDA readiness.

## Dashboard Demo

`bun run spokenlayer dashboard <job-id> --open` writes a local
`dashboard.html` next to the job. It embeds the manifest and word timings, plays
the generated segment audio, and highlights teleprompter words as playback
progresses. Clicking a teleprompter word seeks the audio to that word without
changing whether playback is currently playing or paused. Re-selecting the
active section seeks rather than restarting; only a real section change reloads
the audio.

By default the audio is referenced via `file://` URLs (the dashboard is meant to
be opened directly from disk). To serve the dashboard over HTTP instead, pass
`--audio-base-url <url>` (or set `SPOKENLAYER_AUDIO_BASE_URL`); each segment's
audio is then referenced as `<url>/<audio-filename>`.

> **The HTTP server behind `--audio-base-url` must support range requests**
> (`Accept-Ranges: bytes` / `206 Partial Content`). Without ranges the browser's
> `audio.seekable` is empty and word-click seeking / scrubbing silently do not
> work — this is the most common cause of "seeking does nothing" in a served
> dashboard. `file://` already supports seeking, so the default path is fine.

## Development

```bash
bun install
bun test
bun run typecheck
bun run spokenlayer doctor
```

## New-Machine Fake Smoke

```bash
export SPOKENLAYER_DATA_DIR="$(mktemp -d)"
bun run spokenlayer doctor
bun run spokenlayer create-job examples/sample-job.json --json
bun run spokenlayer render <job-id> --json
bun run spokenlayer status <job-id>
bun run spokenlayer dashboard <job-id> --open
```

Expected result: `status` is `done`, `done` is `true`, `manifest_exists` is
`true`, and every rendered segment has non-empty `audio_path` and `words_path`.

For MCP, run `bun run mcp-server`. Tool names, descriptions, and input schemas
are documented in `docs/mcp-tools.json` and drift-tested against
`src/contract.ts`.

## Repository Layout

- `src/cli.ts` — CLI command implementation
- `src/mcp-server.ts` — MCP stdio server
- `src/job-store.ts` — filesystem storage helpers
- `src/renderers/fake.ts` — deterministic fake renderer for local smoke tests
- `src/renderers/voicelayer-qwen3.ts` — legacy path: re-exports the Qwen3 job renderer (`src/pipelines/job-render/`), `getWordsFromScript` (`src/timing/script-words.ts`) and its config type (`src/core/render-types.ts`); the daemon client is `src/backends/qwen3-daemon.ts`
- `src/renderers/external-command.ts` — configurable local runner adapter
- `src/renderers/types.ts` — shared renderer interface
- `src/qwen3-lora.ts` — Qwen3 LoRA dataset preparation and preflight helpers
- `src/schema.ts` — schema and validation helpers
- `src/contract.ts` — shared MCP tool contract
- `src/service.ts` — shared CLI/MCP job lifecycle
The standalone runner accepts `--take-checks --pitch-ceiling <hz>` to screen every
final take, including cache hits, for pitch runaway. `--take-retries <count>` allows
zero through ten retries after the first render (default two). Rejected takes are
never frozen or published; exhaustion exits 1 and reports attempts, failure reasons
and give-up in stderr only, preserving the previous audio and receipt. Successful receipts record render attempts and each failure
reason. Checks use their own cache key; leaving the switch off preserves existing
keys and bytes. The runner has no recognition pass, so first-word omission remains
the build's `check-take` responsibility. Each retry sends a fresh request; the daemon
supplies variance because this backend request has no seed field.


Check execution errors stop immediately without retrying or publishing audio; the runner exits 2. A failing take uses the bounded retry path and exits 1 on give-up.

A take shorter than one full second passes the runner pitch screen without retry; its receipt and output say "not judged: shorter than one window". Longer takes with no judged pitch windows still use the bounded failure path.
