# LAABS AudioForge — Conversion Engine Parity & Optimization Spec

> [!NOTE]
> This specification defines the work required to bring `laabs-audioforge`'s Tauri/Rust conversion engine ([engine.rs](file:///C:/Users/Markm.000/Documents/GitHub/laabs-audioforge/src-tauri/src/engine.rs)) to full feature parity with LAAB Converter ([converter.ts](file:///C:/Users/Markm.000/Documents/GitHub/LAAB%20Converter/electron/converter.ts)), while incorporating targeted improvements that make conversions **faster**, **lighter on disk**, and **more accurate**.

---

## 1. Confirmed Architectural Decisions

| # | Decision Area | Locked-In Choice |
| --- | --- | --- |
| 1 | **Default Strategy & Breakeven** | **Auto-adaptive** (`pending_convert_books >= W` → parallel **Streaming Balanced** across `W` books; `< W` → **Turbo** using `W` workers), with user setting to force `Auto` / `Turbo` / `Balanced`. |
| 2 | **Turbo >1h File Splitting** | **Smart split**: snap splits to embedded chapter boundaries when present; fast `-ss` for container-indexed formats (`m4b`, `m4a`, `mp4`, `flac`, `wav`); auto-fallback to Streaming Balanced for VBR MP3s lacking reliable seek tables; compute chapter offsets from **actual encoded chunk durations**. |
| 3 | **No-Reencode Scope** | **M4B, M4A, and MP4 (AAC → M4B)** + **single-file MP3 → MP3**; multi-file MP3 only stream-copies when all files share identical codec, sample rate, channels, and bitrate mode (otherwise re-encodes). |
| 4 | **`update-in-place` Tagging** | **Native Rust** (`mp4ameta` + `lofty`, no `AtomicParsley`) supporting single-file **M4B, M4A, and MP3** via atomic temp-file-and-swap; explicit mode opt-in; writes `laab.json` pointing to the updated file. |
| 5 | **MP3 Narrator Tag** | Match LAAB Converter: write `narrator` to **`composer` (`TCOM`)** on both M4B (`©wrt`) and MP3 (`TCOM`). |
| 6 | **Adaptive & Manual UX** | Full engine parity for all 6 adaptive knobs + custom Manual + `fastMode` (`-aac_coder fast`), exposed via **progressive disclosure** (simple preset picker at top level, expandable **Advanced audio** section). |
| 7 | **Existing Output Overwrite** | **Safe `no-clobber` by default**, with an opt-in **"Replace existing output"** flag on single-book reconvert and batch review that atomically swaps the file. Overwriting any source file remains strictly forbidden. |
| 8 | **FFmpeg / FFprobe Binaries** | Bundle pinned `ffmpeg` + `ffprobe` via Tauri `externalBin` for release builds, with automatic `PATH` fallback in dev mode and an optional custom FFmpeg path override in Settings. |
| 9 | **Queue Persistence** | **Session-only queue** (matching LAAB Converter); interrupted batches resume cleanly via per-book `laab.json` markers during Library Review. |

---

## 2. Target Architecture

```mermaid
flowchart TD
    UI["Frontend Queue & Editor (JS)"] -->|"invoke(queue_job / cancel_job)"| Sched["Rust Job Scheduler (engine/scheduler.rs)"]
    Sched -->|"Fast Lane (Unlimited)"| Fast["Pass-Through & Update-in-Place"]
    Sched -->|"Encode Lane (Worker Budget W)"| Router["Strategy Router (Auto / Turbo / Balanced)"]

    Fast -->|"Single M4B/M4A/MP3 in-place"| NativeTag["Native Rust Tagger (mp4ameta / lofty)"]
    Fast -->|"Remux / Multi-file concat"| PT["Stream-Copy Remux (engine/passthrough.rs)"]

    Router --> Probe["Parallel FFprobe (engine/probe.rs)"]
    Probe --> Policy["Adaptive & Keep-Source Resolver (engine/audio.rs)"]
    Policy -->|"Source already fits"| PT
    Policy -->|"Auto (< W books) or Turbo"| Turbo["Smart-Split Parallel Chunk Encoder (engine/turbo.rs)"]
    Policy -->|"Auto (>= W books) or Balanced"| Bal["Streaming PCM Pipe Encoder (engine/balanced.rs)"]

    Turbo --> Final["Finalize Metadata, Chapters & Cover + Atomic Publish"]
    Bal --> Final
    PT --> Final
    Final --> Post["Transactional Companions + Write laab.json Marker"]
```

### Proposed Rust Module Layout (`src-tauri/src/engine/`)

| Module | Responsibility |
| --- | --- |
| `engine.rs` | Public `ConversionRequest`, `ConversionProgress`, orchestration entry point |
| `engine/probe.rs` | Unified, parallel `ffprobe` metadata/stream/chapter/seek-index extraction |
| `engine/audio.rs` | Full Adaptive & Manual audio resolution + `keep_source_audio` eligibility |
| `engine/turbo.rs` | Smart-split segmentation, multi-core worker pool, actual-duration chapter sync |
| `engine/balanced.rs` | Zero-disk streaming PCM-pipe single-encode + sample-accurate frame counting |
| `engine/passthrough.rs` | Single/multi-file compatibility validation and stream-copy remux/concat |
| `engine/tags.rs` | Native Rust tagger (`mp4ameta` + `lofty`) for `update-in-place` & `keyw` removal |
| `engine/chapters.rs` | Embedded, per-file, disc-folder, and grouped `chapter_plan` timeline builder |
| `engine/companions.rs` | Existing atomic staging, byte-dedup, and rollback |
| `engine/markers.rs` | Reads, writes, and clears v1 `laab.json` / `<stem>.laab.json` markers |
| `engine/scheduler.rs` | Session-only dual-lane concurrency scheduler, per-job `job_id` & cancel tokens |
| `engine/process.rs` | Sidecar/`PATH`/custom binary resolution, process spawn, `-progress pipe:1` |

---

## 3. Detailed Specification

### 3.1 Conversion Modes

| Mode | Behavior |
| --- | --- |
| **`convert`** | Re-encodes inputs to `.m4b` or `.mp3` using `Auto`, `Turbo`, or `Balanced`. |
| **`keep_source_audio`** (auto under `convert`) | Triggered automatically when `mode = Adaptive`, `lossy_source_protection = CapToSource`, and all inputs already fit the resolved profile and are compatible: `.m4b`/`.m4a`/`.mp4` (AAC audio → `.m4b`), single-file `.mp3` → `.mp3`, or multi-file `.mp3` → `.mp3` with identical codec/sample-rate/channels/bitrate mode. |
| **`pass-through`** | Explicit no-reencode mode for compatible `.m4b`, `.m4a`, `.mp4` (AAC → `.m4b`), or `.mp3`. Single-file updates metadata/cover while preserving embedded chapters (`-map_chapters 0`); multi-file validates matching codec, profile, `codec_tag_string`, sample rate, channels, and channel layout before stream-copy concat + metadata/chapters/cover finalize. |
| **`update-in-place`** | Explicit single-file mode for `.m4b`, `.m4a`, or `.mp3`. Edits tags, cover art, and optional `clear_keyword_tags` natively in Rust (`mp4ameta` for MP4/M4B/M4A; `lofty` for ID3v2.3 MP3) using a sibling temp file + atomic swap on the same volume. Preserves audio and embedded chapters verbatim, then writes `laab.json` pointing to the updated file. |

---

### 3.2 Strategy Router, Turbo, and Zero-Disk Streaming Balanced

#### A. Worker Budget `W` & Auto-Adaptive Breakeven
Port LAAB Converter's worker resolution ([parallelism.ts](file:///C:/Users/Markm.000/Documents/GitHub/LAAB%20Converter/src/utils/parallelism.ts)):
- `Auto`: `min(6, floor(cores / 2), cores - reserved)` where `reserved` is `0` (`<=2` cores), `1` (`<=4` cores), or `2` (`>4` cores).
- Explicit: `1 | 2 | 4 | 6 | 8 | All`, clamped to available logical cores.
- MP4 video-demux throttle: cap per-book workers at `min(4, ceil(cores / 2))` when any input is `.mp4`.
- **Auto Strategy Rule**:
  - When `pending_convert_books >= W`: dispatch up to `W` books concurrently in **Streaming Balanced** (1 encoder per book, 100% worker utilization, zero chunk-splitting seams).
  - When `pending_convert_books < W` (including single-book conversions): dispatch **Turbo** using up to `W` workers on the active book, releasing the worker budget as soon as `parallel_phase_complete: true` (stream-copy merge/finalize tail) so the next queued book overlaps immediately.
- Users can override `Auto` to force `Turbo` or `Balanced` in Settings.

#### B. Turbo Smart Split (`engine/turbo.rs`)
- **Segmentation**:
  - Files `<= 60 min` → 1 encode task.
  - Files `> 60 min`:
    1. If embedded chapters exist, snap ~30-minute target cut points to the nearest embedded chapter boundary.
    2. If the file is a container-indexed format (`m4b`, `m4a`, `mp4`, `flac`, `wav`) or CBR MP3 with reliable seek info, slice via fast `-ss <start> -t <duration>`.
    3. If the file is a single VBR MP3 lacking reliable seek headers, automatically fall back to **Streaming Balanced** for that file to prevent seek drift or dropped frames.
- **Worker Flags**: Pass `-threads 1` when `workers > 1`; pass `-aac_coder fast` when `fast_mode == true` and output is `m4b`.
- **Accurate Chapter Sync**: After each chunk encodes, read its actual encoded duration (`out_time_us` tail or fast single-stream `ffprobe` check) and accumulate chapter offsets from **actual chunk durations** rather than pre-encode estimates.
- **Finalize**: Stream-copy concat (`-f concat -safe 0 -c copy`), then stream-copy mux with `chapters.ffmeta`, tags, and cover.

#### C. Zero-Disk Streaming Balanced (`engine/balanced.rs`)
Eliminates the ~635 MB/hr temporary `audio.pcm` disk footprint while preserving AudioForge's sample-accurate chapter boundaries:
1. Spawn the final **encoder `ffmpeg`** upfront reading raw `s16le` from `pipe:0`, writing an audio-only staged file (`staged_audio.m4b` or `.mp3`).
2. Spawn each **decoder `ffmpeg`** sequentially, writing `s16le` to `pipe:1`.
3. A Rust pump thread copies decoder `stdout` → encoder `stdin` in 64 KB chunks while tracking exact `bytes_transferred` per source file (`frames = bytes_transferred / bytes_per_frame`).
4. Close encoder `stdin` on final EOF, wait for encoder exit, then run a ~1-second `-c:a copy` finalize pass to mux `chapters.ffmeta` (`TIMEBASE=1/{sample_rate}`), tags, `media_type=2` (M4B), and cover art into the final staged file.
5. Preflight disk-space check drops from `PCM + output` (~635 MB/hr + output) to `~2× output + cover + companions + 8 MiB`.

---

### 3.3 Unified Parallel Probing (`engine/probe.rs`)

- Consolidate `metadata.rs` and `engine.rs` probing into a single `ffprobe` call retrieving:
  `stream=index,codec_type,codec_name,profile,codec_tag_string,channels,channel_layout,sample_rate,bit_rate,duration`, `stream_disposition=attached_pic`, `format=duration,bit_rate`, `format_tags`, `stream_tags`, and `chapter=start_time,end_time:chapter_tags=title`.
- Run probes in parallel across a bounded thread pool (`min(4, cores)`), checking `cancel` between tasks and killing in-flight children immediately on cancel.
- **3-Tier Bitrate Fallback** (for VBR MP3 / sparse MP4 atoms):
  1. `audio_stream.bit_rate`
  2. `format.bit_rate`
  3. `(file_size_bytes * 8) / duration_seconds` (excluding attached-pic size when known)

---

### 3.4 Full Adaptive & Manual Audio Engine (`engine/audio.rs`)

Full typed parity with [audioSettings.ts](file:///C:/Users/Markm.000/Documents/GitHub/LAAB%20Converter/src/utils/audioSettings.ts):
- **Adaptive Policy** (all 6 knobs):
  - `quality_goal`: `SmallerFiles` (`48k/22.05k` mono, `64k/32k` stereo), `Balanced` (`64k/22.05k` mono, `96k/44.1k` stereo), `HigherQuality` (`96k/32k` mono, `128k/44.1k` stereo).
  - `missing_metadata_fallback`: `Mono` | `Stereo` (default `Stereo`).
  - `lossy_source_protection`: `CapToSource` (default) | `AllowTarget`. Caps lossy source bitrate to the highest detected lossy bitrate snapped to the nearest ladder step (`32, 48, 64, 96, 128, 192, 256, 320`) not exceeding target.
  - `max_bitrate`: `Option<64 | 96 | 128>`.
  - `max_sample_rate`: `Option<22050 | 32000 | 44100>`.
  - `high_quality_source_handling`: `FullProfile` | `ConservativeSpeech` (for `.flac`, `.wav`, `.ape`, `.ogg`).
  - **Non-upscaling**: Always clamp `sample_rate <= min(detected_source_sample_rates)`.
- **Manual Settings**: Presets (`Speech / Smallest`, `Standard Audiobook`, `Preserve Width`) + `Custom` (arbitrary channel mode, bitrate `32–320 kbps`, sample rate `16–44.1 kHz`).
- **AAC Fast Preset**: `fast_mode: bool` → adds `-aac_coder fast` on M4B encodes.
- **UI Progressive Disclosure**: Keep the clean preset selector at the top level; place all 6 adaptive knobs, custom manual selectors, and `fast_mode` inside an expandable **Advanced audio** section in Settings, Library/Bookshelf defaults, and Book overrides.

---

### 3.5 Metadata, Chapters, Publishing & Markers

#### Metadata Tag Mapping
| Field | M4B / M4A | MP3 (ID3v2.3) |
| --- | --- | --- |
| `title` | `title` + `album` (`©nam`, `©alb`) | `TIT2`, `TALB` |
| `author` | `artist` + `album_artist` (`©ART`, `aART`) | `TPE1`, `TPE2` |
| `genre` | `genre` (`©gen`) | `TCON` |
| `narrator` | `composer` (`©wrt`) | `composer` (`TCOM`) |
| `series_title` | `show` (`tvsh`) | `grouping` (`TIT1`) |
| `series_part` | `disc` (`disk`) | `disc` (`TPOS`) |
| `description` | `comment` (`©cmt`) | `comment` (`COMM`) |
| `year` | `date` (`©day`) | `date` (`TYER`/`TDRC`) |
| `media_type` | `media_type=2` (`stik=2`) | N/A |
| `clear_keyword_tags` | Remove `keyw` atom via `mp4ameta` + `keywords=` | `keywords=` / clear keyword frame |

#### Chapter Grouping
- Finish `chapter_plan` / `chapters::Group` in [engine/chapters.rs](file:///C:/Users/Markm.000/Documents/GitHub/laabs-audioforge/src-tauri/src/engine/chapters.rs) so consecutive files sharing a group identity merge into one chapter marker, while adjacent groups with identical titles still emit separate markers.

#### Atomic Publishing & Overwrite Policy
- Default: `overwrite_existing = false` → `ensure_unused_output` + `persist_noclobber` (preserves existing outputs).
- Opt-in (`overwrite_existing = true` on single-book reconvert or batch review): strictly reject if `output` matches any input source file; otherwise atomically replace the existing non-source destination via `staged.persist(&output)` after companions succeed.

#### Conversion Markers (`engine/markers.rs`)
- Write v1 `laab.json` (folder book) or `<stem>.laab.json` (single loose file) atomically via `NamedTempFile::persist` after successful conversion, pass-through, or `update-in-place`.
- Best-effort write: log warning on read-only source media without failing the completed job.
- Expose a Tauri command `clear_conversion_marker` so users can reset a book's "LAABS ✓" status for clean re-conversion.

---

### 3.6 Binary Resolution & Distribution (`engine/process.rs`)

Resolution order for `ffmpeg` and `ffprobe`:
1. Optional user-configured custom binary folder in Settings (if set and valid).
2. Bundled Tauri `externalBin` sidecar (`ffmpeg-<triple>.exe`, `ffprobe-<triple>.exe`) in release builds.
3. System `PATH` fallback (primary path during local development).
- Run a lightweight startup/preflight check verifying both binaries execute and support `aac` and `libmp3lame`.

---

### 3.7 Dual-Lane Session Scheduler (`engine/scheduler.rs`)

- Replace `ActiveJob(Mutex<Option<Arc<AtomicBool>>>)` in [main.rs](file:///C:/Users/Markm.000/Documents/GitHub/laabs-audioforge/src-tauri/src/main.rs) with a Rust-owned session queue:
  - Commands: `enqueue_jobs`, `cancel_job(job_id)`, `remove_queued_job(job_id)`, `clear_finished_jobs`.
  - **Fast Lane**: Unlimited concurrent `pass-through` and `update-in-place` jobs.
  - **Encode Lane**: Enforces worker budget `W` and `max_concurrent_convert` (`1..=4`, default `2`) for overlapping stream-copy tails, and auto-selects parallel Streaming Balanced vs. Turbo based on `pending_convert_books >= W`.
  - Emits structured `conversion-progress` events keyed by `job_id` (stage, percent, counter label `Files`/`Segments`, strategy, worker count, `parallel_phase_complete`).

---

## 4. Phased Implementation Plan

| Phase | Scope | Exit Criteria |
| --- | --- | --- |
| **Phase 1: Engine Core & Parity Data** | Finish `chapter_plan` in `chapters.rs`; unified parallel `probe.rs` with 3-tier bitrate fallback; full `audio.rs` (Adaptive + Manual + `fast_mode`); missing metadata fields + MP3 `composer` narrator; `markers.rs` write/clear; opt-in `overwrite_existing` atomic swap. | Unit & FFmpeg tests pass for all adaptive rules, chapter grouping, metadata tags, overwrite guard, and `laab.json` round-trips. |
| **Phase 2: Streaming Balanced & Turbo Smart Split** | Zero-disk streaming PCM pipe in `balanced.rs`; smart-split parallel worker pool + actual-duration chapter sync in `turbo.rs`. | 10h+ book benchmark: Balanced temp disk < 2× output; Turbo ≥ 3× faster on 8+ cores with ≤ 5ms chapter drift; VBR MP3 safely falls back to Balanced. |
| **Phase 3: No-Reencode & Native Rust Tagging** | `passthrough.rs` (M4B/M4A/MP4 + eligible MP3 + `keep_source_audio`); `tags.rs` (`mp4ameta` + `lofty`) for atomic `update-in-place` (M4B/M4A/MP3) and `keyw` removal. | Stream-copy tests confirm bit-identical audio; in-place tag tests verify atomic swap, preserved chapters, cover replacement, and `keyw` deletion. |
| **Phase 4: Dual-Lane Scheduler & UI** | `scheduler.rs` with Auto-adaptive breakeven (`>= W` parallel Balanced vs. `< W` Turbo), per-job cancel, and fast lane; progressive-disclosure UI in `src/app.js` & `src/room.js` for Advanced audio, Strategy/Workers, Mode, extra metadata, and Replace-existing toggle. | Concurrent batch test verifies fast-lane overlap, Turbo tail overlap, and breakeven switching. |
| **Phase 5: Bundled Sidecars** | Configure Tauri `externalBin` for `ffmpeg`/`ffprobe` with license notices, `PATH` dev fallback, custom path setting, and startup codec check. | Clean Windows VM without FFmpeg on `PATH` passes full M4B, MP3, Pass-Through, and Update-in-Place acceptance suite. |
