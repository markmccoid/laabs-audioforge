# LAABS Audioforge

Audioforge is a Windows desktop audiobook creator built with Tauri 2, Rust, and a local HTML/CSS/JavaScript interface. The Reading Room opens a single book or a library of book folders and individual audio files.

## Run the development build

Install the Windows MSVC Rust toolchain, Visual Studio C++ build tools, WebView2, Node.js with npm, and FFmpeg with both ffmpeg and ffprobe on PATH. The encoder needs AAC and libmp3lame. The tested machine uses Rust 1.92, Node 22 and FFmpeg 8.

```powershell
npm ci
npm run dev
```

Use `npm run build` to create `src-tauri/target/release/laabs-audioforge.exe`. This executable still requires the media tools on PATH. The root HTML files are the original design studies. Tauri embeds only the contents of `src/`.

## First conversion

1. Open **Settings** and choose an output folder. Pick M4B or MP3 and an audio quality preset.
2. Choose **Create one book** for a folder of chapters or a set of files. Use **Open library folder** to treat loose root files as separate books and discover book folders.
3. Check the source order, book title, chapter mode and output location. Library defaults flow to bookshelves and individual books unless overridden.
4. Review the proposed paths and skip reasons, then queue the books. AudioForge starts processing them automatically. For manual control, turn off **Auto-start queued conversions** in **Settings**, then use **Start conversion** in the queue.

The library opens to **Needs conversion**. The per-library **Conversion criteria** defaults to **Missing from destination**, so books converted to an earlier location (including those with a LAABS badge) are eligible when their current configured output is missing. Select **Never converted and missing from destination** to exclude any book with recorded conversion history. Both modes protect existing output files and saved Audiobookshelf folder matches. Unverified output paths are shown separately rather than treated as missing. Use **All visible** to browse by status. Select books and click **Hide** to take them out of the library view and conversion review. To bring them back, open **Hidden**, select them, and click **Restore to library**.

The app keeps preferences and library JSON under `%LOCALAPPDATA%/com.laabs.audioforge/library`. Home reads small cards that point to saved snapshots. Removing a library removes the saved project and its edits. The source audio stays in place. **Refresh library** checks the source folder and saves new books and updates automatically. If books or tracks are missing, review the changes before applying them. An empty scan keeps the previous library. Changes to a source path can make a book appear as a removal and an addition. The conversion queue is session-only.

## Design and limits

- `src/app.js` renders the workspace, book editor and settings. `src/room.js` owns native imports, storage, review and queue execution.
- `src-tauri/src/library.rs` discovers books, naturally sorts files, and saves snapshots off the UI thread. The scanner matches version 1 `laab.json` and `<stem>.laab.json` markers against the full source filename list. The LAABS badge shows the recorded destination and date. This history is independent of current output availability; bulk review ignores prior history in destination-based mode for conversions that create a new output. In-place updates with history remain excluded from bulk review.
- `src/details.js` requests book metadata and cover artwork separately from `src-tauri/src/metadata.rs`, loading covers from the current page first. Review checks remaining eligible books before queueing. **Change cover** searches the Apple Books audiobook catalog with the title and author. Adjust the query and press Enter to search again. Select a result and click **Use cover** or press Ctrl+Enter. You can also drop or paste an image or a public HTTPS image link in the picker or directly on the single-book screen. Web, dropped and pasted images are cached under `%LOCALAPPDATA%/com.laabs.audioforge/covers` (JPEG, PNG or WebP, up to 12 MiB and 25 megapixels). **Local file** links to the chosen file, which must remain available through conversion. Restore automatic artwork to use embedded art, a matching image or a generated fallback.
- **Source files** includes PDF, EPUB, AZW, AZW3, AZW4, MOBI, TXT, DOC and DOCX. Grid and list badges count companion documents. Each loose book includes all supported documents in its folder regardless of name. Folder books also include documents in their subfolders. Copying beside the audio is on by default. Turn it off for a book in its settings or during conversion review. Identical files are reused and conflicting names get a numbered suffix.
- Add short names and full output paths in **Settings** and choose a default. Hover over a selection to see the path. Use **Final path** in the book editor to switch destinations for that book and see the complete output filename. Conversion review can override the destination for that run.
- In settings dialogs, **Ctrl+Enter** saves and **Esc** cancels. Enter alone leaves the form open. Canceling with unsaved edits asks before discarding them.
- `src-tauri/src/engine.rs` probes sources, normalizes to PCM and calculates chapter boundaries from decoded frame counts, then encodes once. The layout follows lessons from LAABS Converter on heterogeneous inputs, chapter identity, cancellation, and safe output publication. Each source file can contribute its own chapter or existing embedded markers. Disc labels currently prefix file chapters. Some MP3 players ignore chapter tags.
- When the filesystem reports free space, conversion checks the estimated space for PCM, output, artwork and companion files. Conversion writes temporary PCM beside the destination, up to about 635 MB per hour of stereo at 44.1 kHz, plus the encoded output. Original files and existing destinations are protected by a final no-overwrite publish step. Avoid closing during conversion. The app blocks a normal close until the active encoder exits.

## Verification

Run `npm test` for scanner, storage and real FFmpeg regression tests. To include read-only acceptance checks against the six-book SampleAudio collection, including The Fourth Phase of Water, run the following in PowerShell. Excerpts and outputs go to a disposable system folder.

```powershell
$env:AUDIOFORGE_SAMPLE_DIR = 'D:\SampleAudio'
npm test -- -- --include-ignored --nocapture
```

## Path to the first public MVP

| Phase | Scope | Exit check |
| --- | --- | --- |
| 1 · Native foundation | Reading Room, native pickers, preferences, saved libraries and groups | Reopen a project after restart and verify overrides, exclusions and source order. |
| 2 · Conversion alpha | Single and batch jobs, M4B and MP3, chapter handling, review, progress and cancellation | Probe both outputs, test mixed rates and channels, verify cancellation and destination races. |
| 3 · Library fidelity | Read tags and artwork lazily, preserve covers and companion files, reconcile missing sources and previous conversion history. Add disk-space checks. | Compare tags, chapters, art, paths and companion files for the sample collection. Test a disconnected drive and a representative 500+ book library. |
| 4 · Release candidate | Validate full-length books, long paths, corrupt files and recovery. Package pinned FFmpeg and FFprobe builds with their license notices, or implement a verified prerequisite installer. | Install on a clean Windows machine, complete both workflows, interrupt a batch and verify source integrity. |
| 5 · MVP release | Version the installer, publish checksums and release notes, document known limitations and recovery. | Approve the release candidate after a listening check and an upgrade test that preserves saved libraries. |

The current build is a local alpha covering phases 1 through 3. Full-length acceptance and distribution remain release gates. Pass-through, in-place metadata updates, parallel encoding and project interchange can follow the first stable release.
