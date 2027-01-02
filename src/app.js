const $ = (s) => document.querySelector(s);
const escapeText = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const icons = {
  logo: "M2 10v4m4-8v12M10 3v18m4-15v12m4-10v8m4-6v4",
  library: "M3 4h4v16H3z M10 4h3v16h-3z M15 5l3-1 4 15-3 1z",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  queue: "M3 5h17M3 11h12M3 17h8m5-3 6 4-6 4z",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M7 4h4v6H7zM13 14h4v6h-4z",
  folder: "M2 6q0-2 2-2h5l3 3h8q2 0 2 2v10H2z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  plus: "M5 12h14M12 5v14",
  refresh: "M3 10a9 9 0 0 1 15-5l3 3m0-6v6h-6M21 14a9 9 0 0 1-15 5l-3-3m0 6v-6h6",
  undo: "M9 5l-6 6 6 6M3 11h12a5 5 0 0 1 0 10h-2",
  minusCircle: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0zM8 12h8",
  next: "M4 12h16m-6-6 6 6-6 6",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  list: "M3 5h18M3 12h18M3 19h18",
  edit: "M3 21l1-5L17 3l4 4L8 20zM14 6l4 4",
  check: "M4 12l5 5L20 6",
  save: "M4 3h13l4 4v14H3V3zM8 3v6h8V3M8 21v-7h8v7",
  sun: "M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM12 1v3m0 16v3M4.2 4.2l2.1 2.1m11.4 11.4 2.1 2.1M1 12h3m16 0h3M4.2 19.8l2.1-2.1m11.4-11.4 2.1-2.1",
  moon: "M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z",
  chevronDown: "M6 9l6 6 6-6",
};
const icon = (k) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[k]}"/></svg>`;
const button = (action, label, i = "", cls = "") =>
  `<button type="button" data-do="${escapeText(action)}" class="${cls}">${i ? icon(i) : ""}${escapeText(label)}</button>`;
const options = (items, value) =>
  items
    .map(
      (x) =>
        `<option ${x === value ? "selected" : ""}>${escapeText(x)}</option>`,
    )
    .join("");
const select = (name, label, items, value) =>
  `<label>${label}<select name="${name}">${options(items, value)}</select></label>`;
const field = (name, label, value) =>
  `<label>${label}<input name="${name}" value="${escapeText(value)}"></label>`;
const check = (name, label, on) =>
  `<label class="check"><input type="checkbox" name="${name}" ${on ? "checked" : ""}>${label}</label>`;
icons.home = "M2 11L12 3l10 8M5 9v12h5v-7h4v7h5V9";
const titleCleanupKeys = Object.keys(TITLE_CLEANUP_FIELDS);
const legacyTitleSettings = Object.fromEntries(titleCleanupKeys.map((key) => [key, false]));
const DEFAULTS = {
  ...Object.fromEntries(titleCleanupKeys.map((key) => [key, true])),
  format: "M4B",
  quality: "Adaptive · Balanced",
  mode: "Convert",
  strategy: "Auto",
  workerLimit: "Auto",
  fastMode: false,
  clearKeywordTags: false,
  writeAbsMetadata: false,
  absAutoScan: false,
  absServerUrl: "",
  absApiToken: "",
  absLibraryId: "",
  absLibraryName: "",
  lossyProtection: "Cap to source",
  missingChannels: "Stereo",
  hqHandling: "Full profile",
  maxBitrate: "No limit",
  maxSampleRate: "No limit",
  manualChannel: "Mono",
  manualBitrate: "64",
  manualSampleRate: "22050",
  maxConcurrentConvert: "2",
  autoStartQueue: true,
  groupByConversion: true,
  librarySort: "Title (A-Z)",
  libraryPageSize: "Auto",
  ffmpegDir: "",
  destination: "",
  pattern: "{Author}/{Title}",
  author: "",
  genre: "",
  flat: "One book per folder",
  nested: "Detect discs and collections",
  folders: [],
  resume: false,
  lastId: "",
  theme: "System",
};
const THEMES = ["System", "Light", "Dark"];

function normalizeTheme(value) {
  return THEMES.includes(value) ? value : "System";
}

function effectiveTheme(value = prefs?.theme) {
  const mode = normalizeTheme(value);
  if (mode === "Dark") return "dark";
  if (mode === "Light") return "light";
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

function applyTheme(value = prefs?.theme) {
  const mode = normalizeTheme(value);
  const attr = mode.toLowerCase();
  document.documentElement.dataset.theme = attr;
  try {
    localStorage.setItem("audioforge.theme", attr);
  } catch {}
}

window
  .matchMedia?.("(prefers-color-scheme: dark)")
  .addEventListener?.("change", () => {
    if (normalizeTheme(prefs?.theme) === "System") render();
  });
const QUALITIES = [
  "Adaptive · Balanced",
  "Adaptive · Smaller",
  "Adaptive · High",
  "Mono · 64 kbps",
  "Stereo · 96 kbps",
  "Custom manual",
];
const MODES = ["Convert", "Pass-through", "Update in place"];
const STRATEGIES = ["Auto", "Turbo", "Balanced"];
const WORKER_LIMITS = ["Auto", "1", "2", "4", "6", "8", "All"];
const MANUAL_BITRATES = ["32", "48", "64", "96", "128", "192", "256", "320"];
const MANUAL_SAMPLE_RATES = ["16000", "22050", "32000", "44100"];

function engineMode(label) {
  if (label === "Pass-through") return "pass-through";
  if (label === "Update in place") return "update-in-place";
  return "convert";
}

function engineStrategy(label) {
  if (label === "Turbo") return "turbo";
  if (label === "Balanced") return "balanced";
  return "auto";
}

function engineWorkerLimit(label) {
  if (label === "All") return "all";
  const parsed = Number(label);
  if (Number.isInteger(parsed) && parsed >= 1) return { fixed: parsed };
  return "auto";
}

function buildAudioProfile(s) {
  const isManual =
    s.quality === "Custom manual" ||
    s.quality === "Mono · 64 kbps" ||
    s.quality === "Stereo · 96 kbps";
  const goal =
    s.quality === "Adaptive · Smaller"
      ? "smaller-files"
      : s.quality === "Adaptive · High"
        ? "higher-quality"
        : "balanced";
  const manual =
    s.quality === "Mono · 64 kbps"
      ? { channelMode: "mono", bitrate: 64, sampleRate: 22050 }
      : s.quality === "Stereo · 96 kbps"
        ? { channelMode: "stereo", bitrate: 96, sampleRate: 44100 }
        : {
            channelMode: s.manualChannel === "Stereo" ? "stereo" : "mono",
            bitrate: Number(s.manualBitrate) || 64,
            sampleRate: Number(s.manualSampleRate) || 22050,
          };
  return {
    mode: isManual ? "manual" : "adaptive",
    adaptive: {
      qualityGoal: goal,
      missingMetadataFallback:
        s.missingChannels === "Mono" ? "mono" : "stereo",
      lossySourceProtection:
        s.lossyProtection === "Allow target" ? "allow-target" : "cap-to-source",
      maxBitrate: Number(s.maxBitrate) || null,
      maxSampleRate: Number(s.maxSampleRate) || null,
      highQualitySourceHandling:
        s.hqHandling === "Conservative speech"
          ? "conservative-speech"
          : "full-profile",
    },
    manual,
    fastMode: Boolean(s.fastMode),
  };
}

function audioDefaultsSummary(s) {
  const mode = engineMode(s.mode);
  if (mode === "update-in-place") return "Update in place · original audio";
  if (mode === "pass-through") return `${s.format} · Pass-through`;
  const profile = buildAudioProfile(s);
  if (profile.mode === "manual") {
    const { bitrate, sampleRate, channelMode } = profile.manual;
    return `${s.format} ${bitrate} kbps ${sampleRate} Hz ${channelMode}`;
  }
  const { qualityGoal, maxBitrate, maxSampleRate } = profile.adaptive;
  const goal = { "smaller-files": "Smaller", "higher-quality": "High", balanced: "Balanced" }[qualityGoal];
  return [`${s.format} · Adaptive (${goal})`, maxBitrate && `max ${maxBitrate} kbps`, maxSampleRate && `max ${maxSampleRate} Hz`].filter(Boolean).join(" · ");
}
const AUDIO_EXTENSIONS = [
  "mp3",
  "m4b",
  "m4a",
  "flac",
  "ogg",
  "wav",
  "aac",
  "ape",
  "mp4",
];
const SOURCE_FOLDER = "Source folder";
const NEEDS_CONVERSION = "Needs conversion";
const LIBRARY_SORTS = ["Title (A-Z)", "Title (Z-A)", "Author (A-Z)", "Author (Z-A)", "Folder modified (newest)", "Folder modified (oldest)"];
const LIBRARY_PAGE_SIZES = ["Auto", "10", "20", "25", "40", "50", "100", "200"];
const libraryCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function librarySort() {
  return LIBRARY_SORTS.includes(prefs.librarySort) ? prefs.librarySort : DEFAULTS.librarySort;
}

function libraryPageSize() {
  const value = String(prefs.libraryPageSize);
  return LIBRARY_PAGE_SIZES.includes(value) && value !== "Auto" ? Number(value) : grid ? 20 : 40;
}

function sortedLibraryBooks(entries) {
  const sort = librarySort();
  const author = sort.startsWith("Author");
  const date = sort.startsWith("Folder");
  const direction = /Z-A|newest/.test(sort) ? -1 : 1;
  // Resolve each key once, rather than rebuilding inherited settings during comparisons.
  const rows = entries.map((book) => ({ book, key: date ? book.folderModifiedAt : author ? settings(book).author.trim() : book.title.trim() }));
  rows.sort((a, b) => {
    const aKnown = date ? Number.isFinite(a.key) : Boolean(a.key);
    const bKnown = date ? Number.isFinite(b.key) : Boolean(b.key);
    if (aKnown !== bKnown) return aKnown ? -1 : 1;
    const primary = aKnown ? (date ? a.key - b.key : libraryCollator.compare(a.key, b.key)) : 0;
    return primary * direction || libraryCollator.compare(a.book.title, b.book.title) || a.book.id - b.book.id;
  });
  return rows.map(({ book }) => book);
}

let prefs = { ...DEFAULTS };
let view = "home",
  books = [],
  groups = [],
  library = {},
  solo = null,
  editing = null;
let editorTakeover = false;
let editorCompactPane = "overview";
let expandedDescriptionKey = "";
let activeId = "",
  root = "",
  originalFolder = "",
  recent = [];
let group = "All books",
  query = "",
  filter = NEEDS_CONVERSION,
  page = 0,
  grid = true;
let sourceQuery = "",
  sourceLimit = 40,
  loading = "",
  openGroupingMenu = "";
let unassignedDocuments = [];
let existing = new Set(),
  checkedOutputs = new Set(),
  unavailableOutputs = new Set(),
  selected = new Set();
const dirtyLibraryMetadata = new WeakSet();
let indexingLibrary = null;
const jobs = [];
let mediaToolsWarning = "";

const pathKey = (path) => path.replaceAll("/", "\\").toLowerCase();
const basename = (path) => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const parentPath = (path) =>
  path.slice(0, Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/")) + 1);
const stem = (path) => basename(path).replace(/\.[^.]+$/, "");
const relativePath = (path, root) => {
  const prefix = root.replace(/[\\/]+$/, "") + "\\";
  return pathKey(path).startsWith(pathKey(prefix))
    ? path.slice(prefix.length)
    : basename(path);
};
const count = (n, singular, plural = singular + "s") =>
  `${n} ${n === 1 ? singular : plural}`;

const audioNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

function formatAudioFileSize(bytes) {
  const [scale, unit] = bytes >= 1024 ** 3 ? [1024 ** 3, "GiB"]
    : bytes >= 1024 ** 2 ? [1024 ** 2, "MiB"]
    : bytes >= 1024 ? [1024, "KiB"]
    : [1, "B"];
  return `${audioNumber.format(bytes / scale)} ${unit}`;
}

function formatElapsedTime(seconds) {
  const elapsed = Math.floor(seconds);
  const min = String(Math.floor(elapsed / 60) % 60).padStart(2, "0");
  const sec = String(elapsed % 60).padStart(2, "0");
  return Math.floor(elapsed / 3600) + ":" + min + ":" + sec;
}

const current = () => editing ?? solo;
const groupOf = (b) =>
  b.id === -1 ? undefined : groups.find((g) => g.name === b.group);
const groupNames = () => ["Unassigned", ...groups.map((g) => g.name)];
const scope = () =>
  books.filter((b) => group === "All books" || group === b.group);
const isAllVisible = () => filter !== NEEDS_CONVERSION && filter !== "Hidden";
const libraryDefaults = (bookshelf) => ({ ...prefs, ...library, ...bookshelf });
const bookDefaults = (b) => b.id === -1 ? { ...prefs } : libraryDefaults(groupOf(b));
const settings = (b) => {
  const resolved = {
    ...bookDefaults(b),
    ...b.over,
  };
  if (b.over?.author !== "")
    resolved.author ||= b.tags?.author || b.author || b.history?.author || "";
  if (b.over?.genre !== "") resolved.genre ||= b.tags?.genre || "";
  return resolved;
};
const bookKey = (b) => b.key || `${activeId}:${b.id}`;
function isDescriptionExpanded(b) {
  return Boolean(b && expandedDescriptionKey === bookKey(b));
}

function newBook(
  {
    title,
    files,
    folder,
    chapter,
    source,
    companions,
    history,
    folderSource,
    folderModifiedAt = null,
    grouping = null,
    parentFolder = null,
    parentFolderName = null,
    parentCount = null,
  },
  id,
) {
  const detected =
    chapter ||
    (files.length === 1 && /\.m4b$/i.test(files[0])
      ? "Embedded"
      : "One per file");
  return {
    id,
    source,
    companions,
    history,
    // Folder scans identify a folder book by using the same value for source
    // and folder. Preserve that contract for marker placement after reload.
    folderSource: folderSource ?? (source && pathKey(source) === pathKey(folder)),
    originalTitle: title,
    key: crypto.randomUUID(),
    title,
    author: "",
    files,
    folder,
    folderModifiedAt,
    grouping: grouping ?? null,
    parentFolder: parentFolder ?? null,
    parentFolderName: parentFolderName ?? null,
    parentCount: parentCount ?? null,
    chapter: detected === "Disc folders" ? "One per file" : detected,
    detected,
    group: "Unassigned",
    on: true,
    over: {},
  };
}

function output(b, override = "", files) {
  const s = settings(b);
  if (typeof override === "string" && override) s.destination = override;
  return resolveBookOutput(b, s, files);
}

function resolveBookOutput(b, s, files) {
  const mode = engineMode(s.mode);
  if (mode === "update-in-place") return b.files[0] || "";
  const folder = outputRoot(b, s.destination);
  if (!folder) return "";
  if (mode === "pass-through") s.format = passThroughOutputFormat(files ?? chapterSelection(b).files);
  return resolveNamingPattern(folder, s.pattern, namingTokens(b, s));
}

function outputCandidates(book, files, defaultsOnly = false) {
  const { destination, pattern, mode, format } = bookDefaults(book);
  const effective = settings(book);
  const sources = new Set(book.files.map(pathKey));
  const defaults = { ...effective, destination, pattern, mode, format };
  const namingSettings = defaultsOnly ? [defaults] : [defaults, effective];
  // Recognize files saved before title cleanup was introduced.
  const legacySettings = namingSettings.map((s) => ({ ...s, ...legacyTitleSettings }));
  const paths = new Set();
  for (const s of [...namingSettings, ...legacySettings]) {
    const mode = engineMode(s.mode);
    if (mode === "update-in-place") continue;
    if (mode === "pass-through") files ??= chapterSelection(book).files;
    const path = resolveBookOutput(book, s, files);
    if (path && !sources.has(pathKey(path))) paths.add(path);
  }
  return [...paths];
}

function existingOutput(book, defaultsOnly = false) {
  return outputCandidates(book, undefined, defaultsOnly).find((path) => existing.has(pathKey(path)));
}

function passThroughOutputFormat(files) {
  return files.every((file) => /\.mp3$/i.test(file)) ? "MP3" : "M4B";
}

function passThroughIssue(files) {
  if (!files.length) return "Pass-through requires at least one source file";
  const extensions = new Set(
    files.map((file) => file.split(".").pop()?.toLowerCase() || ""),
  );
  if ([...extensions].every((extension) => extension === "mp3")) return "";
  if (
    [...extensions].every((extension) =>
      ["m4b", "m4a", "mp4"].includes(extension),
    )
  )
    return "";
  if (extensions.has("mp3"))
    return "Pass-through cannot mix MP3 with M4B, M4A, or MP4 source files";
  return "Pass-through supports M4B, M4A, MP4 (AAC), or MP3 source files only";
}

function displayChapter(chapter) {
  return chapter === "Disc folders" ? "Per file with disc names" : chapter;
}

function status(b) {
  if (!b.on) return "Excluded";
  const job = jobs.findLast((entry) => entry.key === bookKey(b));
  if (job && ["Queued", "Converting", "Cancelling"].includes(job.status))
    return job.status;
  if (readErrors.has(b)) return "Unavailable";
  if (b.history) return "LAABS";
  if (job?.status === "Done" && pathKey(job.path) === pathKey(output(b)))
    return "Done";
  if (job?.status === "Failed" || job?.status === "Cancelled")
    return job.status;
  return "Ready";
}
const colors = [
  ["#ecb365", "#ac5036", "#512e32", "#222c29"],
  ["#f5ca82", "#98a25a", "#356555", "#153933"],
  ["#ef926d", "#ad4f55", "#573c62", "#212441"],
  ["#d9dfc0", "#71abb4", "#226784", "#102f46"],
  ["#ffd19d", "#d98063", "#973e48", "#4b2839"],
  ["#efc16f", "#6ba8a1", "#15565c", "#172c39"],
];
function cover(b) {
  const attr = `data-book-cover="${b.id}"`;
  const original = thumbnails.get(b);
  const image = customArt.get(b) || original;
  if (image) return `<img class="art" ${attr} alt="" src="${escapeText(image)}">`;
  if (coverSources.get(b) !== null || (b.coverPath && !customArt.has(b)))
    return `<span class="art art-pending" ${attr} aria-hidden="true"></span>`;
  return `<canvas class="art" width="420" height="525" ${attr} aria-hidden="true"></canvas>`;
}
const coverCache = new Map();
const BINDING_PALETTES = [
  ["#1d4536", "#143127", "#d6b981", "#f6eed9"], // Fieldguide pine
  ["#5c262a", "#3e171a", "#e1bf8a", "#f9efe0"], // Oxblood burgundy
  ["#233b54", "#17283a", "#d9c292", "#f4f1e6"], // Slate navy
  ["#594221", "#3d2c14", "#e3c78d", "#faf3e3"], // Aged ochre
  ["#2e4742", "#1e312e", "#d4be8e", "#f3f2ea"], // Deep teal
];

function bookMonogram(title) {
  const skip = new Set(["a", "an", "the", "of", "and", "in", "on", "to", "for"]);
  const raw = String(title || "")
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const words = raw.filter((w) => !skip.has(w.toLowerCase()));
  const pool = words.length ? words : raw;
  if (!pool.length) return "AF";
  if (pool.length === 1) return pool[0].slice(0, 2).toUpperCase();
  return (pool[0][0] + pool[1][0]).toUpperCase();
}

function titlePalette(title) {
  let hash = 0;
  for (const ch of String(title || "")) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return BINDING_PALETTES[hash % BINDING_PALETTES.length];
}

function paint() {
  for (const canvas of document.querySelectorAll("canvas[data-book-cover]:not([data-painted])")) {
    canvas.dataset.painted = "";
    const id = Number(canvas.dataset.bookCover),
      b = displayedCoverBook(canvas);
    if (!b) continue;
    const ctx = canvas.getContext("2d");
    const author = settings(b).author || "";
    const key = JSON.stringify([b.title, author]);
    if (coverCache.has(key)) {
      ctx.drawImage(coverCache.get(key), 0, 0);
      continue;
    }
    const [base, spine, gold, ink] = titlePalette(b.title);
    const bg = ctx.createLinearGradient(0, 0, 420, 525);
    bg.addColorStop(0, base);
    bg.addColorStop(1, spine);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 420, 525);

    // Book spine shadow and vertical groove
    ctx.fillStyle = "rgba(0, 0, 0, 0.24)";
    ctx.fillRect(0, 0, 34, 525);
    ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
    ctx.fillRect(34, 0, 2, 525);

    // Double gold-foil editorial border
    ctx.strokeStyle = gold;
    ctx.globalAlpha = 0.72;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(50, 26, 344, 473);
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 1;
    ctx.strokeRect(58, 34, 328, 457);
    ctx.globalAlpha = 1;

    // Centered monogram medallion
    ctx.strokeStyle = gold;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(222, 200, 68, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = gold;
    ctx.font = "bold 56px Georgia, serif";
    ctx.fillText(bookMonogram(b.title), 222, 202);

    // Title & author
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = ink;
    ctx.font = "bold 32px Georgia, serif";
    const words = String(b.title || "Audiobook").split(/\s+/);
    const cut = words.length > 2 ? Math.ceil(words.length / 2) : words.length;
    ctx.fillText(words.slice(0, cut).join(" "), 222, 338, 310);
    if (cut < words.length) {
      ctx.fillText(words.slice(cut).join(" "), 222, 378, 310);
    }
    if (author) {
      ctx.fillStyle = gold;
      ctx.font = "600 17px 'Segoe UI', sans-serif";
      ctx.fillText(author.toUpperCase(), 222, 462, 310);
    }
    if (coverCache.size >= 64)
      coverCache.delete(coverCache.keys().next().value);
    coverCache.set(key, canvas);
  }
}

function bookshelfMissingCounts() {
  const counts = new Map();
  for (const book of books) {
    if (book.hidden || !book.on || groupOf(book)?.disabled ||
        engineMode(settings(book).mode) === "update-in-place" ||
        audiobookshelfFolders(book).length || bookOutputState(book) !== "missing") continue;
    counts.set(book.group, (counts.get(book.group) || 0) + 1);
    counts.set("All books", (counts.get("All books") || 0) + 1);
  }
  return counts;
}

const missingCountLabel = (counts, name) => counts.get(name) ? ` (${counts.get(name)})` : "";
const bookshelfCount = (counts, name) =>
  `<span data-bookshelf-count="${escapeText(name)}" title="Books missing from destination">${missingCountLabel(counts, name)}</span>`;

function refreshBookshelfCounts() {
  const labels = document.querySelectorAll("[data-bookshelf-count]");
  if (!labels.length) return;
  const counts = bookshelfMissingCounts();
  for (const label of labels)
    label.textContent = missingCountLabel(counts, label.dataset.bookshelfCount);
}

function navigation(missingCounts = new Map()) {
  const nav = [
    ["home", "Home"],
    ["library", "Library"],
    ["book", "Single book"],
  ];
  const quickAccess = recent
    .slice(0, 5)
    .map((card) => button("resume:" + card.id, card.name, "folder"))
    .join("");
  const shelves = ["All books", ...groupNames()]
    .map((name) =>
      `<button type="button" data-do="group:${escapeText(name)}" class="${view === "library" && name === group ? "active" : ""}">${icon("folder")}<span>${escapeText(name)}${bookshelfCount(missingCounts, name)}</span></button>`,
    )
    .join("");
  const dark = effectiveTheme() === "dark";
  return `<aside><div class="brand"><img src="librarian.png" alt="">AudioForge</div><nav aria-label="Workspace">${nav.map(([key, label]) => button(key, label, key, view === key ? "active" : "")).join("")}
    ${button("queue", "Queue", "queue", view === "queue" ? "active" : "")}
    <ul class="queue-counts">${queueCounts()}</ul></nav>
    ${view === "home" && quickAccess ? '<section class="sidenav"><small>SAVED LIBRARIES</small>' + quickAccess + "</section>" : ""}
    ${activeId && ["library", "sources"].includes(view) ? '<section class="sidenav"><div class="line"><small>BOOKSHELVES</small>' + button("new", "+") + "</div>" + shelves + button("sources", "Source files", "list", view === "sources" ? "active" : "") + "</section>" : ""}
    <div class="end">${button("toggleTheme", dark ? "Light mode" : "Dark mode", dark ? "sun" : "moon")}${button("settings", "Settings", "settings")}</div></aside>`;
}

function render() {
  const views = {
    home: homeView,
    library: libraryView,
    book: editor,
    sources: sourcesView,
    queue: queueView,
  };
  const missingCounts = activeId && ["library", "sources"].includes(view) ? bookshelfMissingCounts() : new Map();
  $("#app").innerHTML =
    navigation(missingCounts) +
    '<main id="main" tabindex="-1">' +
    (mediaToolsWarning
      ? '<section class="tool-warning" role="status"><span>' +
        escapeText(mediaToolsWarning) +
        "</span>" +
        button("settings", "Open Settings") +
        "</section>"
      : "") +
    (loading
      ? '<p class="loading" role="status" aria-live="polite">' +
        escapeText(loading) +
        "</p>"
      : "") +
    (view === "library" ? libraryView(missingCounts) : views[view]()) +
    "</main>";
  paint();
  if (view === "book") {
    bindInspector(current());
    if (typeof syncDescriptionOverflow === "function")
      syncDescriptionOverflow();
  }
  loadDisplayedBooks();
}

function homeView() {
  return `<div class="welcome"><div><small>LAABS AUDIOFORGE</small><h1>Reading Room</h1><p>Turn a folder of recordings into a book, or convert a whole library.</p><div class="line">${button("open", "Open library folder", "folder", "primary")}${button("book", "Create one book", "book")}</div></div><img src="librarian.png" alt="The AudioForge ape reading with headphones"></div>
    <div class="line savedHeading"><h2>Saved libraries</h2>${recent.length ? button("last", "Resume last library", "next") : ""}</div>
    ${recent.length ? recent.map((card) => `<div class="saved"><button class="openSaved" data-do="resume:${escapeText(card.id)}">${icon("folder")}<span><b>${escapeText(card.name)}</b><em>${escapeText(card.folder)} · ${count(card.count, "book")}</em></span></button><time>${new Date(card.time).toLocaleDateString()}</time>${button("manage:" + card.id, "Manage")}</div>`).join("") : "<p>Choose a library folder to save it here and return to your work later.</p>"}`;
}

function bookshelfDefaultsBanner() {
  const defaults = libraryDefaults(groups.find((item) => item.name === group));
  const inPlace = engineMode(defaults.mode) === "update-in-place";
  const destination = inPlace ? "Original source files"
    : defaults.destination === SOURCE_FOLDER ? "Beside each source book"
    : defaults.destination || "Not configured";
  const genre = defaults.genre || "Use book metadata";
  const format = audioDefaultsSummary(defaults);
  return `<div class="bookshelf-defaults" aria-label="${group === "All books" ? "Library" : "Bookshelf"} defaults">
    <div class="bookshelf-defaults-meta">
      <div><small>Default genre</small><strong>${escapeText(genre)}</strong></div>
      <div><small>Output format</small><strong>${escapeText(format)}</strong></div>
      ${button("defaults", "Defaults", "settings")}
    </div>
    <div class="bookshelf-defaults-paths">
      <div><small>Source directory</small><span class="bookshelf-path">${icon("folder")}<span>${escapeText(originalFolder)}</span></span></div>
      <span class="bookshelf-path-arrow" role="img" aria-label="to">${icon("next")}</span>
      <div><small>Output directory</small><span class="bookshelf-path">${icon("folder")}<span>${escapeText(destination)}</span></span></div>
    </div>
  </div>`;
}

function libraryView(missingCounts = bookshelfMissingCounts()) {
  if (!activeId)
    return `<header><h1>Library</h1></header><div class="empty"><h2>Open an audiobook library</h2><p>Choose the folder that holds your books. AudioForge will scan it and save a library you can return to.</p>${button("open", "Open library folder", "folder", "primary")}${recent.length ? button("last", "Resume last library", "next") : ""}</div>`;
  const libraryFilter = isAllVisible() ? "All statuses" : filter;
  const viewButton = (value, label) =>
    `<button type="button" data-do="libraryFilter:${value}" aria-pressed="${libraryFilter === value}" class="${libraryFilter === value ? "primary" : ""}">${label}</button>`;
  return `<header class="bookshelf-header"><div class="line bookshelf-heading"><h1>${escapeText(group === "All books" ? root : group)}${bookshelfCount(missingCounts, group)}</h1><div class="line">${button("open", "Open library folder", "folder")}${button("rescan", "Refresh library", "refresh")}${button("audiobookshelfScan", "Find on Audiobookshelf", "search")}${filter !== "Hidden" ? button("review", "Review conversion", "next", "primary") : ""}</div></div>
    ${bookshelfDefaultsBanner()}</header>
    <div class="library-filters" role="group" aria-label="Library view">${viewButton(NEEDS_CONVERSION, NEEDS_CONVERSION)}${viewButton("All statuses", "All visible")}${viewButton("Hidden", "Hidden")}</div>
    <div class="tools"><div class="search">${icon("search")}<input id="search" placeholder="Search title or author" aria-label="Search title or author" value="${escapeText(query)}"></div>
    <select id="group" aria-label="Bookshelf">${options(["All books", ...groupNames()], group)}</select>
    ${libraryFilter === "All statuses" ? `<select id="filter" aria-label="Status">${options(["All statuses", "Ready", "LAABS", "On Audiobookshelf", "Unavailable", "Exists", "Output missing", "Output not verified", "Excluded", "Queued", "Converting", "Cancelling", "Cancelled", "Failed", "Done"], filter)}</select>` : ""}
    ${libraryFilter === "All statuses" ? `<label class="check"><input type="checkbox" id="groupByConversion" ${prefs.groupByConversion ? "checked" : ""}>Group by conversion status</label>` : ""}
    <label class="library-view-option">Conversion criteria<select id="conversionCriteria" title="Determines which books need conversion and are eligible for bulk conversion">${options(CONVERSION_CRITERIA, normalizeConversionCriteria(library.conversionCriteria))}</select></label>
    <label class="library-view-option">Sort by<select id="librarySort">${options(LIBRARY_SORTS, librarySort())}</select></label>
    <label class="library-view-option">Books per page<select id="libraryPageSize">${options(LIBRARY_PAGE_SIZES, String(prefs.libraryPageSize))}</select></label>
    ${button("toggle", grid ? "List" : "Grid", grid ? "list" : "grid")}</div><div id="results">${results()}</div>`;
}

function filteredBooks() {
  const q = query.trim().toLowerCase();
  return scope().filter(
    (book) =>
      matchesStatus(book) &&
      (book.title + " " + settings(book).author).toLowerCase().includes(q),
  );
}

function needsConversion(book) {
  return libraryConversionBucket(book) === "pending";
}

function bookOutputState(book) {
  return outputCheckState(outputCandidates(book).map(pathKey), existing, checkedOutputs, unavailableOutputs);
}

function libraryConversionBucket(book) {
  return conversionBucketFor({
    enabled: book.on && !groupOf(book)?.disabled,
    history: book.history,
    criteria: library.conversionCriteria,
    inPlace: engineMode(settings(book).mode) === "update-in-place",
    onAudiobookshelf: audiobookshelfFolders(book).length > 0,
    outputState: bookOutputState(book),
  });
}

function matchesStatus(book) {
  if (filter === "Hidden") return Boolean(book.hidden);
  if (book.hidden) return false;
  if (filter === NEEDS_CONVERSION) return needsConversion(book);
  if (filter === "All statuses") return true;
  if (filter === "Exists") return Boolean(existingOutput(book));
  if (filter === "Output missing") return bookOutputState(book) === "missing";
  if (filter === "Output not verified") return libraryConversionBucket(book) === "unknown";
  if (filter === "LAABS") return Boolean(book.history);
  if (filter === "On Audiobookshelf") return Boolean(audiobookshelfFolders(book).length);
  const state = status(book);
  if (filter === "Ready")
    return needsConversion(book) && !readErrors.has(book) &&
      !jobs.some((job) => job.key === bookKey(book) && isPending(job));
  return state === filter;
}

function results() {
  let matched = sortedLibraryBooks(filteredBooks());
  const unverified = filter === NEEDS_CONVERSION
    ? scope().filter((book) => !book.hidden && libraryConversionBucket(book) === "unknown" &&
        (book.title + " " + settings(book).author).toLowerCase().includes(query.trim().toLowerCase())).length
    : 0;
  const grouped = prefs.groupByConversion && isAllVisible();
  let needsCount = 0;
  let convertedCount = 0;
  let unknownCount = 0;
  if (grouped) {
    const needs = [];
    const converted = [];
    const unknown = [];
    const excluded = [];
    const buckets = { pending: needs, converted, unknown, excluded };
    for (const book of matched) buckets[libraryConversionBucket(book)].push(book);
    needsCount = needs.length;
    convertedCount = converted.length;
    unknownCount = unknown.length;
    matched = needs.concat(converted, unknown, excluded);
  }
  const size = libraryPageSize();
  page = Math.max(0, Math.min(page, Math.ceil(matched.length / size) - 1));
  const start = page * size;
  const visible = matched.slice(start, start + size);
  const split = Math.max(0, needsCount - start);
  const convertedEnd = Math.max(0, needsCount + convertedCount - start);
  const unknownEnd = Math.max(0, needsCount + convertedCount + unknownCount - start);
  const collection = grouped
    ? conversionBucket("pending", NEEDS_CONVERSION, visible.slice(0, split)) +
      conversionBucket("converted", "Converted", visible.slice(split, convertedEnd)) +
      conversionBucket("unknown", "Output not verified", visible.slice(convertedEnd, unknownEnd)) +
      conversionBucket("excluded", "Excluded", visible.slice(unknownEnd))
    : bookCollection(visible);
  const selectionActions = filter === "Hidden"
    ? button("unhide", "Restore to library")
    : button("move", "Move") + button("off", "Exclude") + button("on", "Include") +
      button("hide", "Hide") + button("checked", "Review selected");
  return `<div class="summary"><b>${count(matched.length, "book")}</b>${visible.length ? button("pickpage", "Select page") : ""}${button("groups", "Bookshelves")}${button("save", "Save library", "save")}${button("sources", "Source files", "folder")}</div>
    ${indexingLibrary === books ? '<p class="library-index-status" role="status">Indexing book details. Titles and authors may update as metadata loads.</p>' : ""}
    ${unverified ? `<div class="library-index-status" role="status">${count(unverified, "book")} with output not verified. ${button("libraryFilter:Output not verified", "Show books")}</div>` : ""}
    ${selected.size ? `<div class="selected">${selected.size} selected ${selectionActions}${button("clear", "Clear")}</div>` : ""}
    ${
      visible.length
        ? `${collection}<footer><span>${start + 1}-${start + visible.length} of ${matched.length}</span>${page ? button("previous", "Previous") : ""}${start + size < matched.length ? button("next", "Next") : ""}</footer>`
        : "<p>No books match this view.</p>"
    }`;
}

function conversionBucket(kind, label, entries) {
  if (!entries.length) return "";
  return `<section class="conversion-bucket" data-conversion="${kind}" aria-label="${label}"><h2>${label}</h2>${bookCollection(entries)}</section>`;
}

function bookDuration(book) {
  const tags = book.tags;
  if (!tags) return null;
  const removed = removedChapterFiles(book);
  if (!tags.audioFiles)
    return !removed.size && Number.isFinite(tags.duration) && tags.duration > 0
      ? tags.duration
      : null;

  const durations = new Map(tags.audioFiles.map(({ file, duration }) => [pathKey(file), duration]));
  let total = 0;
  for (const file of book.files) {
    const key = pathKey(file);
    if (removed.has(key)) continue;
    const duration = durations.get(key);
    if (!Number.isFinite(duration) || duration <= 0) return null;
    total += duration;
  }
  return total || null;
}

function bookDurationLabel(book) {
  const duration = bookDuration(book);
  return duration == null
    ? '<span class="book-duration" title="Audiobook duration unavailable">&mdash;</span>'
    : `<time class="book-duration" datetime="PT${Math.floor(duration)}S" title="Audiobook duration">${formatElapsedTime(duration)}</time>`;
}

function renderGroupingControl(b) {
  if (!b.grouping || b.parentFolder) {
    return `<span class="source">${b.files.length === 1 ? escapeText(b.files[0].split(".").pop().toUpperCase()) : count(b.files.length, "file")}</span>`;
  }
  const menuId = `struct:${b.id}`;
  const isOpen = openGroupingMenu === menuId;
  const isFlat = b.grouping.kind === "flat";
  const splitCount = b.grouping.splitCount || b.files.length;
  const triggerLabel = isFlat ? count(b.files.length, "file") : count(splitCount, "disc");
  const oneLabel = isFlat ? "One book" : "Discs / parts of one book";
  const splitLabel = `${splitCount} separate books${isFlat ? " (one per file)" : ""}`;
  const reason = `${b.grouping.overridden ? "Manual override" : "Auto-detected"} · ${isFlat ? "flat folder" : "nested folders"}`;
  return `<span class="grouping-wrap">
    <button type="button" class="grouping-trigger" data-do="toggleGrouping:${menuId}" aria-expanded="${isOpen}" title="${escapeText(reason)}">${escapeText(triggerLabel)}${icon("chevronDown")}</button>
    ${
      isOpen
        ? `<div class="grouping-menu" role="menu">
            <button type="button" class="grouping-item active" data-do="toggleGrouping:${menuId}"><span class="grouping-mark" aria-hidden="true">✓</span><span>${escapeText(oneLabel)}</span></button>
            <button type="button" class="grouping-item" data-do="regroup:${b.id}:separate"><span class="grouping-mark" aria-hidden="true"></span><span>${escapeText(splitLabel)}</span></button>
            <div class="grouping-foot">${escapeText(reason)}</div>
          </div>`
        : ""
    }
  </span>`;
}

function renderCollectionTag(b, inline = false) {
  if (!b.parentFolder) return "";
  const menuId = `parent:${b.id}`;
  const isOpen = openGroupingMenu === menuId;
  const folderName = b.parentFolderName || basename(b.parentFolder);
  const overridden = Boolean(folderGroupingOverrides(library)[normalizeFolderGroupingKey(b.parentFolder)]);
  const foot = `${overridden ? "Manual override" : "Auto-detected"}${b.parentCount ? ` · ${count(b.parentCount, "item")} in folder` : ""}`;
  return `<div class="collection-tag${inline ? " inline" : ""}">
    <button type="button" class="collection-pill" data-do="toggleGrouping:${menuId}" aria-expanded="${isOpen}" title="Separate book inside ${escapeText(b.parentFolder)}">${icon("folder")}<span class="collection-name">${escapeText(folderName)}</span>${icon("chevronDown")}</button>
    ${
      isOpen
        ? `<div class="grouping-menu" role="menu">
            <div class="grouping-head">Separate book inside<strong>${escapeText(folderName)}</strong></div>
            <button type="button" class="grouping-item" data-do="regroup:${b.id}:one"><span class="grouping-mark" aria-hidden="true">↩</span><span>Treat folder as one book</span></button>
            <div class="grouping-foot">${escapeText(foot)}</div>
          </div>`
        : ""
    }
  </div>`;
}

function bookCollection(entries) {
  return `<div class="${grid ? "shelf" : "table"}">${grid ? "" : '<div class="head row"><span></span><span>Book</span><span>Duration</span><span>Source</span><span>Books</span><span>Chapters</span><span>Status</span><span></span></div>'}
    ${entries
      .map((b) => {
        const state = status(b);
        const hasOpenMenu = openGroupingMenu === `struct:${b.id}` || openGroupingMenu === `parent:${b.id}`;
        const picker = `<input type="checkbox" aria-label="Select ${escapeText(b.title)}" data-pick="${b.id}" ${selected.has(b.id) ? "checked" : ""}>`;
        const duration = bookDurationLabel(b);
        const author = `<em>${escapeText(settings(b).author || "Unknown author")}</em>`;
        const byline = grid ? `<span class="shelf-byline">${author}${duration}</span>` : author;
        const title = `<button class="title" data-do="edit:${b.id}" title="${escapeText(b.title)}">${cover(b)}<span><b>${escapeText(b.title)}</b>${byline}</span></button>`;
        const tableBookCell = b.parentFolder
          ? `<div class="table-book-cell">${title}${renderCollectionTag(b, true)}</div>`
          : title;
        const source = renderGroupingControl(b);
        const chapters = `<button class="chap" data-do="chapters:${b.id}" title="${escapeText(displayChapter(chapterSource(b)))}">${escapeText(grid ? displayChapter(chapterSource(b)) : chapterSource(b))}</button>`;
        const found = existingOutput(b);
        const outputState = bookOutputState(b);
        const outputStatusBadge = !found && !audiobookshelfFolders(b).length && engineMode(settings(b).mode) !== "update-in-place"
          ? outputState === "missing" && b.history
            ? '<span class="badge" data-state="Output missing" title="Previously converted, but no file was found at the current output destination.">Output missing</span>'
            : outputState === "unavailable"
              ? '<span class="badge" data-state="Output unavailable" title="The output destination could not be checked.">Output unavailable</span>'
              : outputState === "unchecked"
                ? '<span class="badge" data-state="Output unchecked">Output unchecked</span>'
                : ""
          : "";
        const outputBadge = found
          ? `<button type="button" class="badge" data-state="Exists" data-do="existingOutput:${b.id}" title="Bulk conversion skips this book. Show the output location.">Output exists</button>`
          : "";
        const historyBadge =
          b.history
            ? button("history:" + b.id, "LAABS ✓", "", "badge prior")
            : "";
        const serverBadge = audiobookshelfFolders(b).length
          ? `<button type="button" class="badge" data-state="Audiobookshelf" data-do="audiobookshelfFolders:${b.id}" title="Open Audiobookshelf folder. Bulk conversion skips this book.">On Audiobookshelf</button>`
          : "";
        const stateBadge = state === "LAABS" || ((found || serverBadge) && state === "Ready")
          ? ""
          : `<span class="badge" data-state="${state}">${state}</span>`;
        const hiddenBadge = b.hidden ? `<span class="badge" data-state="Hidden">Hidden</span>` : "";
        const badges = `<div class="book-statuses">${hiddenBadge}${historyBadge}${outputBadge}${outputStatusBadge}${serverBadge}${stateBadge}</div>`;
        const edit = `<button class="edit" aria-label="Edit settings for ${escapeText(b.title)}" data-do="options:${b.id}">${icon("edit")}</button>`;
        const rowClass = hasOpenMenu ? "row menu-open" : "row";
        return grid
          ? `<article class="${rowClass}">${renderCollectionTag(b, false)}${title}<div class="shelf-details">${source}${chapters}${bookFileLabel(b)}</div><div class="shelf-controls">${badges}${picker}${edit}</div></article>`
          : `<article class="${rowClass}">${picker}${tableBookCell}${duration}${source}${bookFileLabel(b)}${chapters}${badges}${edit}</article>`;
      })
      .join(
        "",
      )}</div>`;
}

function sourceFileSummary(files) {
  if (!files.length) return "0 source files";
  const formats = new Map();
  for (const file of files) {
    const format = basename(file).match(/\.([^.]+)$/)?.[1].toUpperCase() || "audio";
    formats.set(format, (formats.get(format) || 0) + 1);
  }
  return Array.from(formats, ([format, total]) => count(total, format + " file")).join(", ");
}

function applyInspectorEdit(b, name, rawValue) {
  if (!b) return false;
  const val = String(rawValue ?? "").trim();
  const inherited = settings({ ...b, over: {} });
  if (name === "title") {
    if (!val || val === b.title) return false;
    b.title = val;
    b.editedTitle = true;
    return true;
  }
  if (name === "author" || name === "genre") {
    b.over = b.over || {};
    const prev = b.over[name];
    if (val === (inherited[name] || "")) delete b.over[name];
    else b.over[name] = val;
    return b.over[name] !== prev;
  }
  if (
    [
      "narrator",
      "year",
      "seriesTitle",
      "seriesPart",
      "publisher",
      "asin",
      "isbn",
      "description",
      "bookTags",
    ].includes(name)
  ) {
    const prev = b[name];
    if (val === (b.tags?.[name] || "")) delete b[name];
    else b[name] = val;
    return b[name] !== prev;
  }
  return false;
}

function renderBookDossier(b) {
  const s = settings(b);
  const selection = chapterSelection(b);
  const tags = b.tags;
  const seriesTitle = String(b.seriesTitle ?? tags?.seriesTitle ?? "").trim();
  const seriesPart = String(b.seriesPart ?? tags?.seriesPart ?? "").trim();
  const seriesLabel = [seriesTitle, seriesPart ? `#${seriesPart}` : ""]
    .filter(Boolean)
    .join(" · ");
  const narrator = String(b.narrator ?? tags?.narrator ?? "").trim();
  const durationSec = bookDuration(b);
  const durationMins = durationSec != null ? Math.round(durationSec / 60) : 0;
  const durationText =
    durationSec == null
      ? ""
      : durationSec < 60
        ? formatElapsedTime(durationSec)
        : `${Math.floor(durationMins / 60)}h ${durationMins % 60}m`;
  const artworkSource =
    typeof coverSources !== "undefined" ? coverSources.get(b) : null;
  const artworkLabel = b.coverPath
    ? "Custom cover"
    : artworkSource === "embedded"
      ? "Embedded artwork"
      : artworkSource === "folder"
        ? "Folder artwork"
        : "";
  const searchQuery = [s.author, b.title]
    .map((value) => value.trim())
    .filter(Boolean)
    .join(" ");
  const sourceLocation = b.folder
    ? `<div class="book-location"><small>SOURCE LOCATION</small>${locationButton("openFolder", b.folder, b.folder, "Open source folder")}</div>`
    : "";
  const detailsHtml = typeof showDetails === "function" ? showDetails(b) : "";
  return `<div class="dossier-identity">
      <div class="credits-stack">
        ${seriesLabel ? `<span class="series-kicker">${escapeText(seriesLabel)}</span>` : ""}
        <p class="author-line">${escapeText(s.author || "Unknown author")}</p>
        ${narrator ? `<p class="narrator-line">Read by ${escapeText(narrator)}</p>` : ""}
      </div>
      <div class="tech-strip" aria-label="Source audio summary">
        ${durationText ? `<span class="tech-pill">${escapeText(durationText)}</span>` : ""}
        <span class="tech-pill" data-source-summary>${escapeText(sourceFileSummary(selection.files))}</span>
        ${artworkLabel ? `<span class="tech-pill">${escapeText(artworkLabel)}</span>` : ""}
      </div>
    </div>
    ${chapterOverview(b, selection.names)}
    ${detailsHtml}
    <div class="dossier-footer">
      ${sourceLocation}
      <div class="actions">${button("lookup:" + b.id, "Search Online", "search")}${searchQuery ? button("searchGoogle:" + searchQuery, "Search Google", "search", "text-link") : ""}</div>
    </div>`;
}

let inspectorSaveTimer = null;
function bindInspector(b) {
  const form = $("#inspectorForm");
  if (!form || !b) return;
  const commit = (input, immediate = false) => {
    const changed = applyInspectorEdit(b, input.name, input.value);
    if (!changed) return;
    if (input.name === "title") {
      const heading = $("main header h1");
      if (heading) heading.textContent = b.title;
    }
    const finalPath = $("#finalPath");
    if (finalPath && typeof finalPathPicker === "function") {
      finalPath.innerHTML = finalPathPicker(b);
    }
    const dossier = $("#bookDossier");
    if (dossier) {
      dossier.innerHTML = renderBookDossier(b);
      if (typeof syncDescriptionOverflow === "function")
        syncDescriptionOverflow();
    }
    clearTimeout(inspectorSaveTimer);
    if (activeId && b.id !== -1) {
      if (immediate) saveLibrary();
      else inspectorSaveTimer = setTimeout(() => saveLibrary(), 400);
    }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
  });
  form.addEventListener("input", (event) => {
    if (event.target?.name) commit(event.target, false);
  });
  form.addEventListener("change", (event) => {
    if (event.target?.name) commit(event.target, true);
  });
}

function editor() {
  const b = current();
  const importActions =
    button("files", "Choose audio files", "plus", b ? "" : "primary") +
    button("folder", "Choose book folder", "folder");
  if (!b)
    return `<header><h1>Single book</h1></header><div class="empty"><h2>Create one audiobook</h2><p>Choose audio files or a folder for this book. You can adjust the metadata and file order before converting.</p><div class="actions">${importActions}</div></div>`;
  const s = settings(b);
  const resolvedMode = engineMode(s.mode);
  const modeLabel = s.mode || "Convert";
  const strategyLabel = resolvedMode === "convert" ? s.strategy || "Auto" : "";
  const selection = chapterSelection(b);
  const passThroughFormat = passThroughOutputFormat(selection.files);
  const passThroughProblem =
    resolvedMode === "pass-through" ? passThroughIssue(selection.files) : "";
  const completed = jobs.findLast(
    (job) => job.key === bookKey(b) && job.status === "Done",
  );
  const convertedOutput =
    completed?.output || completed?.path || b.history?.outputPath || existingOutput(b);
  const outputLocation = convertedOutput
    ? `<div class="book-location"><small>OUTPUT LOCATION</small>${locationButton("openBookOutput", convertedOutput, convertedOutput, "Open converted output folder")}</div>`
    : "";
  const coverDimsHtml =
    typeof formatCoverDimensions === "function"
      ? formatCoverDimensions(coverDimensions(b))
      : "";
  const val = (key) => escapeText(b[key] ?? b.tags?.[key] ?? "");
  return `<header><div><small>${editing ? "LIBRARY / BOOK EDITOR" : "SINGLE BOOK"}</small><h1>${escapeText(b.title)}</h1></div><div class="line"><button type="button" data-do="toggleEditorTakeover" aria-pressed="${editorTakeover}">${editorTakeover ? "Exit full-screen editor" : "Full-screen editor"}</button>${editing ? button("library", "Back to library") : importActions}${button("singleReview", "Review conversion", "next", "primary")}</div></header>
    <div class="editor-mode-bar" role="toolbar" aria-label="Editor layout" data-takeover="${editorTakeover}">
      <div class="segmented" role="tablist">
        <button type="button" role="tab" data-do="editorPane:overview" aria-selected="${!editorTakeover && editorCompactPane === "overview"}">Book Overview</button>
        <button type="button" role="tab" data-do="editorPane:editor" aria-selected="${editorTakeover || editorCompactPane === "editor"}">Edit Book (Full Screen)</button>
      </div>
      ${button("chapters:" + b.id, "Chapter Editor", "list", "ghost")}
    </div>
    <div class="studio" data-takeover="${editorTakeover}" data-compact-pane="${editorCompactPane}"><section class="content"><div class="master dossier-card" id="bookDossier">${renderBookDossier(b)}</div>${historyPanel(b)}${companionList(b)}</section>
    <section class="inspector">
      <div class="inspector-topbar">
        <h2>Edit Book</h2>
        <button type="button" class="ghost inspector-expand-btn" data-do="toggleEditorTakeover">${editorTakeover ? "Restore split view" : "Expand editor"}</button>
      </div>
      <div class="inspector-cover">
        <div class="editor-art">${cover(b)}</div>
        <div class="inspector-cover-meta">
          <small>COVER ARTWORK</small>
          ${coverDimsHtml || '<span class="cover-dims">Embedded / Folder</span>'}
          ${button("cover:" + b.id, "Change cover", "edit")}
        </div>
      </div>
      <form id="inspectorForm" class="inspector-form" autocomplete="off">
        <div class="inspector-wide-grid">
          <div class="inspector-col">
            <div class="inspector-group">
              <label>Title<input name="title" value="${escapeText(b.title)}"></label>
              <div class="inspector-pair-eq">
                <label>Author<input name="author" value="${escapeText(s.author)}"></label>
                <label>Narrator<input name="narrator" value="${val("narrator")}"></label>
              </div>
            </div>
            <div class="inspector-group">
              <div class="inspector-pair">
                <label>Series<input name="seriesTitle" value="${val("seriesTitle")}"></label>
                <label>Part #<input name="seriesPart" value="${val("seriesPart")}"></label>
              </div>
              <div class="inspector-triple">
                <label>Genre<input name="genre" value="${escapeText(s.genre)}"></label>
                <label>Year<input name="year" value="${val("year")}"></label>
                <label>Publisher<input name="publisher" value="${val("publisher")}"></label>
              </div>
              <div class="inspector-pair-eq">
                <label>ASIN<input name="asin" value="${val("asin")}"></label>
                <label>ISBN<input name="isbn" value="${val("isbn")}"></label>
              </div>
              <label>Tags<input name="bookTags" placeholder="Comma-separated tags" value="${val("bookTags")}"></label>
            </div>
          </div>
          <div class="inspector-col">
            <div class="inspector-group">
              <label>Description<textarea name="description" rows="4" placeholder="Add a book synopsis…">${val("description")}</textarea></label>
            </div>
            <details class="inspector-output" open>
              <summary>Output</summary>
              <div class="inspector-output-body">
                <div class="engine-badges"><span class="badge engine">${escapeText(modeLabel)}</span>${strategyLabel ? `<span class="badge engine">${escapeText(strategyLabel)}</span>` : ""}</div>
                ${resolvedMode === "convert" ? `<div class="formats">${["M4B", "MP3"].map((format) => button("format:" + format, format, "", s.format === format ? "primary" : "")).join("")}</div><small>AUDIO QUALITY</small><p>${escapeText(s.quality)}</p><div id="finalPath">${finalPathPicker(b)}</div>` : resolvedMode === "pass-through" ? `<small>LOSSLESS OUTPUT</small><p>${escapeText(passThroughFormat)} · source audio copy</p>${passThroughProblem ? `<p class="form-error">${escapeText(passThroughProblem)}</p>` : ""}<div id="finalPath">${finalPathPicker(b)}</div>` : `<p class="mode-note">Updates tags, artwork, and embedded chapter names on the original source file.</p>`}
                ${outputLocation}
                <div class="inspector-actions">${button("options:" + b.id, "Book Details", "settings")}${button("settings", "App defaults")}</div>
              </div>
            </details>
          </div>
        </div>
      </form>
    </section></div>`;
}

function sourceRows() {
  const q = sourceQuery.trim().toLowerCase();
  const otherFiles = unassignedDocuments.filter((path) =>
    path.toLowerCase().includes(q),
  );
  const rows = books.filter((b) =>
    [b.folder, b.title, ...b.files, ...(b.companions || [])].some((value) =>
      value.toLowerCase().includes(q),
    ),
  );
  return (
    (otherFiles.length
      ? '<section class="documents"><h3>Other books and documents</h3><p>These files are not assigned to an audiobook.</p>' +
        otherFiles
          .slice(0, sourceLimit)
          .map(
            (file) =>
              '<div class="track"><small>' +
              escapeText(file.split(".").pop().toUpperCase()) +
              "</small><span>" +
              escapeText(relativePath(file, originalFolder)) +
              "</span></div>",
          )
          .join("") +
        "</section>"
      : "") +
    rows
      .slice(0, sourceLimit)
      .map(
        (b) =>
          `<details class="src" ${q ? "open" : ""}><summary>${icon("folder")}<span>${escapeText(b.title)}</span><em>${count(b.files.length, "audio file")}${b.companions?.length ? " · " + b.companions.map((f) => escapeText(f.split(".").pop().toUpperCase())).join(", ") : ""}</em></summary><div><p>${escapeText(b.folder)}</p>${button("edit:" + b.id, "Edit " + b.title, "edit")}<ol>${b.files.map((f) => '<li title="' + escapeText(f) + '">' + escapeText(relativePath(f, b.folder)) + "</li>").join("")}</ol>${companionList(b)}</div></details>`,
      )
      .join("") +
    (Math.max(rows.length, otherFiles.length) > sourceLimit
      ? button("more", "Show more")
      : "") +
    (rows.length || otherFiles.length ? "" : "<p>No matching files.</p>")
  );
}

function sourcesView() {
  return `<header><div><small class="location">${escapeText(originalFolder)}</small><h1>Source files</h1></div>${button("library", "Back to library", "library")}</header><div class="search">${icon("search")}<input id="sourceSearch" aria-label="Search source files" placeholder="Search folders, titles or file names" value="${escapeText(sourceQuery)}"></div><section id="sources">${sourceRows()}</section>`;
}

function refresh() {
  refreshBookshelfCounts();
  const list = $("#results");
  if (list) {
    list.innerHTML = results();
    paint();
    loadDisplayedBooks();
  }
}

const panel = $("#panel");
const discard = $("#discard");
const formState = (form) => JSON.stringify([...new FormData(form)]);
function cancelPanel() {
  const form = panel.querySelector("form");
  if (form?.dataset.saving) return;
  if (form?.dataset.initial && formState(form) !== form.dataset.initial) {
    discard.showModal();
    return;
  }
  reviewing = null;
  panel.close();
}
panel.addEventListener("cancel", (event) => {
  event.preventDefault();
  cancelPanel();
});
$("#keep").onclick = () => discard.close();
$("#lose").onclick = () => {
  if ($("#covers").open) {
    discard.close();
    $("#covers").close();
    return;
  }
  reviewing = null;
  discard.close();
  panel.close();
};
document.addEventListener("keydown", (event) => {
  if (
    !panel.open ||
    discard.open ||
    $("#covers").open ||
    $("#namingHelp")?.open
  )
    return;
  if (event.key !== "Enter" || event.isComposing) return;
  const form = panel.querySelector("form");
  const submit = form?.querySelector("[type=submit]");
  if (!submit) return;
  if (event.ctrlKey) {
    event.preventDefault();
    if (!event.repeat && !submit.disabled) form.requestSubmit(submit);
  } else if (
    event.target.tagName !== "SELECT" &&
    event.target.tagName !== "TEXTAREA" &&
    event.target.type !== "button"
  ) {
    event.preventDefault();
  }
});
function modal(title, html, save, label = "Save") {
  panel.innerHTML = `<form><div class="line"><h2>${escapeText(title)}</h2></div>${html}<p class="form-error" role="alert" hidden></p><footer>${button("close", save ? "Cancel" : "Close")}${save ? '<button class="primary" type="submit">' + escapeText(label) + "</button>" : ""}</footer></form>`;
  const form = panel.querySelector("form");
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!save || form.dataset.saving) return;
    form.dataset.saving = "true";
    const submit = form.querySelector("[type=submit]");
    submit.disabled = true;
    showFormError("");
    try {
      const result = await save(Object.fromEntries(new FormData(form)));
      if (result !== false && panel.contains(form)) {
        panel.close();
        render();
      }
    } catch (error) {
      if (panel.contains(form) && panel.open)
        showFormError(errorMessage(error));
      else notify(errorMessage(error));
    } finally {
      delete form.dataset.saving;
      submit.disabled = false;
    }
  };
  if (save) form.dataset.initial = formState(form);
  if (!panel.open) panel.showModal();
  panel.scrollTop = 0;
}

function showFormError(message) {
  const error = panel.querySelector(".form-error");
  if (error) {
    error.textContent = message;
    error.hidden = !message;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function notify(message) {
  $("#notice").textContent = message;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => {
    $("#notice").textContent = "";
  }, 6000);
}

function parseBookTags(raw) {
  if (Array.isArray(raw)) raw = raw.join(",");
  const seen = new Set();
  const result = [];
  for (const part of String(raw || "").split(/[,;]+/)) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return result;
}

const conversionFields = [
  "format",
  "quality",
  "mode",
  "strategy",
  "workerLimit",
  "lossyProtection",
  "missingChannels",
  "hqHandling",
  "maxBitrate",
  "maxSampleRate",
  "manualChannel",
  "manualBitrate",
  "manualSampleRate",
  "destination",
  "pattern",
  "author",
  "genre",
];

function settingsForm(type, b, bookshelf) {
  const app = type === "app";
  const showTitleCleanup = !b;
  const target = app ? prefs : b ? b.over : bookshelf || library;
  const inherited = b
    ? settings({ ...b, over: {} })
    : bookshelf
      ? { ...prefs, ...library }
      : prefs;
  const title = app
    ? "Settings & defaults"
    : b
      ? "Book Details"
      : bookshelf
        ? bookshelf.name + " defaults"
        : "Library defaults";
  const inherit = "Use default · ";
  const settingField = (key, content) =>
    `<div class="setting-field" data-setting="${key}">${content}</div>`;
  const choice = (key, label, items) => {
    const suggestions = app ? items : [inherit + inherited[key], ...items];
    return settingField(
      key,
      select(key, label, suggestions, target[key] ?? suggestions[0]),
    );
  };
  const destination =
    target.destination === SOURCE_FOLDER ? "" : target.destination || "";
  const folderConfig = { app, destination, inherited: inherited.destination };
  const bookTextDefaults = b
    ? {
        author: inherited.author,
        genre: inherited.genre,
        pattern: inherited.pattern || DEFAULTS.pattern,
      }
    : {};
  const authorField = field(
      "author",
      app ? "Default author" : b ? "Author" : "Author · blank uses default",
      target.author ?? bookTextDefaults.author,
    );
  const genreField = field(
      "genre",
      app ? "Default genre" : b ? "Genre" : "Genre · blank uses default",
      target.genre ?? (b ? inherited.genre : ""),
    );
  const credits =
    (app
      ? select("theme", "Appearance", THEMES, normalizeTheme(prefs.theme)) +
        check("autoStartQueue", "Auto-start queued conversions", prefs.autoStartQueue)
      : "") +
    (b ? authorField + field("narrator", "Narrator", b.narrator ?? b.tags?.narrator) + genreField
      : genreField + authorField);
  const metadata = b
    ? bookArtFields(b) +
      field("title", "Title", b.title) +
      credits +
      field("year", "Year", b.year ?? b.tags?.year) +
      field("seriesTitle", "Series title", b.seriesTitle ?? b.tags?.seriesTitle ?? "") +
      field("seriesPart", "Series part / book #", b.seriesPart ?? b.tags?.seriesPart ?? "") +
      field("publisher", "Publisher", b.publisher ?? b.tags?.publisher ?? "") +
      field("bookTags", "Tags (comma-separated)", b.bookTags ?? "") +
      field("asin", "ASIN", b.asin ?? b.tags?.asin ?? "") +
      field("isbn", "ISBN", b.isbn ?? b.tags?.isbn ?? "") +
      `<label>Description<textarea name="description" rows="3">\n${escapeText(b.description ?? b.tags?.description ?? "")}</textarea></label>`
    : credits;
  const membership = b && b.id !== -1
    ? select("group", "Bookshelf", groupNames(), b.group) +
      check("on", "Allow conversion", b.on) +
      check("hidden", "Hide from library", b.hidden)
    : "";
  const conversion =
    choice("format", "Output format", ["M4B", "MP3"]) +
    choice("quality", "Audio quality", QUALITIES) +
    `<details class="advanced-audio"><summary>Advanced audio &amp; engine</summary>` +
    choice("mode", "Conversion mode", MODES) +
    choice("strategy", "Conversion strategy", STRATEGIES) +
    choice(
      "workerLimit",
      app ? "Auto scheduler worker budget" : "Turbo worker limit",
      WORKER_LIMITS,
    ) +
    settingField("fastMode", check(
      "fastMode",
      "AAC fast encoder preset (-aac_coder fast)",
      target.fastMode ?? inherited.fastMode,
    )) +
    settingField("clearKeywordTags", check(
      "clearKeywordTags",
      "Clear keyword tags on write",
      target.clearKeywordTags ?? inherited.clearKeywordTags,
    )) +
    (!app
      ? settingField("writeAbsMetadata", check(
          "writeAbsMetadata",
          "Write Audiobookshelf metadata.json",
          target.writeAbsMetadata ?? inherited.writeAbsMetadata,
        ))
      : "") +
    choice("lossyProtection", "Lossy source protection", [
      "Cap to source",
      "Allow target",
    ]) +
    choice("missingChannels", "When channel detection is unclear", [
      "Stereo",
      "Mono",
    ]) +
    choice("hqHandling", "High-quality sources (FLAC/WAV/APE/OGG)", [
      "Full profile",
      "Conservative speech",
    ]) +
    choice("maxBitrate", "Max adaptive bitrate (kbps)", [
      "No limit",
      "64",
      "96",
      "128",
    ]) +
    choice("maxSampleRate", "Max adaptive sample rate (Hz)", [
      "No limit",
      "22050",
      "32000",
      "44100",
    ]) +
    choice("manualChannel", "Custom manual channels", ["Mono", "Stereo"]) +
    choice("manualBitrate", "Custom manual bitrate (kbps)", MANUAL_BITRATES) +
    choice(
      "manualSampleRate",
      "Custom manual sample rate (Hz)",
      MANUAL_SAMPLE_RATES,
    ) +
    (app
      ? select(
          "maxConcurrentConvert",
          "Overlapping convert jobs",
          ["1", "2", "3", "4"],
          String(prefs.maxConcurrentConvert || "2"),
        ) +
        field(
          "ffmpegDir",
          "Custom FFmpeg folder (optional)",
          prefs.ffmpegDir || "",
        )
      : "") +
    `</details>`;
  const titleCleanup = showTitleCleanup
    ? `<fieldset class="title-cleanup"><legend>Title cleanup</legend>
        <p>Applies to converted titles and the {title} token in output paths.</p>
        ${titleCleanupKeys.map((key) =>
          check(key, TITLE_CLEANUP_FIELDS[key], (target[key] ?? inherited[key]) !== false),
        ).join("")}
      </fieldset>`
    : "";
  const output =
    settingField("destination", folderPicker(folderConfig)) +
    settingField("source", check(
      "source",
      "Write beside source files",
      target.destination === SOURCE_FOLDER,
    )) +
    settingField("pattern", namingField(target.pattern || bookTextDefaults.pattern, app)) +
    titleCleanup +
    (app
      ? `<fieldset class="abs-server"><legend>Audiobookshelf</legend>
          ${check("writeAbsMetadata", "Write Audiobookshelf metadata.json with converted books", prefs.writeAbsMetadata)}
          ${check("absAutoScan", "Scan Audiobookshelf library after conversion finishes", prefs.absAutoScan)}
          <label>Server URL<input name="absServerUrl" spellcheck="false" placeholder="http://192.168.1.100:13378" value="${escapeText(prefs.absServerUrl || "")}"></label>
          <label>API token<input type="password" name="absApiToken" autocomplete="off" spellcheck="false" value="${escapeText(prefs.absApiToken || "")}"></label>
          <div class="abs-library-row">
            <label>Target library<select name="absLibraryId">${
              prefs.absLibraryId
                ? `<option value="${escapeText(prefs.absLibraryId)}" selected>${escapeText(prefs.absLibraryName || prefs.absLibraryId)}</option>`
                : `<option value="">Load libraries to select…</option>`
            }</select></label>
            <button type="button" data-abs="loadLibraries">Load libraries</button>
          </div>
          <input type="hidden" name="absLibraryName" value="${escapeText(prefs.absLibraryName || "")}">
          <p class="abs-status" data-abs-status role="status" hidden></p>
        </fieldset>` +
        check(
          "resume",
          "Reopen the last saved library at startup",
          prefs.resume,
        ) +
        select(
          "flat",
          "Flat folders",
          ["One book per folder", "One book per file"],
          prefs.flat,
        ) +
        select(
          "nested",
          "Nested folders",
          [
            "Detect discs and collections",
            "Combine as discs",
            "Separate books",
          ],
          prefs.nested,
        )
      : "") +
    (bookshelf
      ? check(
          "disabled",
          "Exclude bookshelf from bulk conversion",
          bookshelf.disabled,
        )
      : "") +
    (b?.companions?.length
      ? check("copyFiles", "Copy " + count(b.companions.length, "companion file") + " with this book", b.copyFiles !== false)
      : "");
  const resetButton = app ? "" : button("resetDefaults", "Reset conversion overrides");
  const section = (heading, fields) =>
    `<section class="settings-fields"><h3>${heading}</h3>${fields}</section>`;
  const html = b
    ? `<div class="book-details">
        ${section("Book information", metadata)}
        <div class="book-settings">
          ${membership ? section("Library", membership) : ""}
          ${section("Conversion", conversion)}
          ${section("Output", output)}
          ${resetButton}
        </div>
      </div>`
    : `<div class="settings-fields">${metadata + conversion + output + resetButton}</div>`;
  modal(title, html, async (data) => {
    if (b && !data.title.trim()) {
      showFormError("Enter a book title.");
      return false;
    }
    const values = {};
    for (const key of conversionFields) {
      const value = (data[key] ?? "").trim();
      if (Object.hasOwn(bookTextDefaults, key)) {
        if (key === "pattern") validateNamingPattern(value);
        if (value !== bookTextDefaults[key].trim()) values[key] = value;
      } else if (value && (key === "pattern" || !value.startsWith(inherit))) {
        values[key] = value;
      }
    }
    if (!b && values.pattern) validateNamingPattern(values.pattern);
    if (data.source) values.destination = SOURCE_FOLDER;
    if (showTitleCleanup) {
      for (const key of titleCleanupKeys) {
        const enabled = Boolean(data[key]);
        if (app || enabled !== (inherited[key] !== false)) values[key] = enabled;
        else delete target[key];
      }
    }
    if (app) {
      const absAutoScan = Boolean(data.absAutoScan);
      const absServerUrl = (data.absServerUrl ?? "").trim();
      const absApiToken = (data.absApiToken ?? "").trim();
      const absLibraryId = (data.absLibraryId ?? "").trim();
      const absSelect = form.elements.absLibraryId;
      const selectedOption = absSelect?.selectedOptions?.[0];
      const absLibraryName = absLibraryId
        ? (selectedOption?.textContent || data.absLibraryName || absLibraryId).trim()
        : "";
      if (absAutoScan && (!absServerUrl || !absApiToken || !absLibraryId)) {
        showFormError(
          "Enter your Audiobookshelf server URL, API token, and target library to enable auto-scan.",
        );
        return false;
      }
      const next = {
        ...prefs,
        ...Object.fromEntries(
          conversionFields.map((key) => [key, DEFAULTS[key]]),
        ),
        ...values,
        fastMode: Boolean(form.elements.fastMode?.checked),
        clearKeywordTags: Boolean(data.clearKeywordTags),
        writeAbsMetadata: Boolean(data.writeAbsMetadata),
        absAutoScan,
        absServerUrl,
        absApiToken,
        absLibraryId,
        absLibraryName,
        maxConcurrentConvert: data.maxConcurrentConvert || "2",
        autoStartQueue: Boolean(data.autoStartQueue),
        ffmpegDir: (data.ffmpegDir ?? "").trim(),
        folders: readFolders(form),
        resume: Boolean(data.resume),
        flat: data.flat,
        nested: data.nested,
        theme: normalizeTheme(data.theme),
      };
      applyTheme(next.theme);
      await updatePreferences(next);
      await syncEngineConfig(next);
      autoStartQueue();
      await checkMediaToolsWarning();
    } else {
      for (const key of conversionFields) delete target[key];
      Object.assign(target, values);
      if (Boolean(form.elements.fastMode?.checked) !== Boolean(inherited.fastMode))
        target.fastMode = Boolean(form.elements.fastMode?.checked);
      else delete target.fastMode;
      if (
        Boolean(data.clearKeywordTags) !== Boolean(inherited.clearKeywordTags)
      )
        target.clearKeywordTags = Boolean(data.clearKeywordTags);
      else delete target.clearKeywordTags;
      if (
        Boolean(data.writeAbsMetadata) !== Boolean(inherited.writeAbsMetadata)
      )
        target.writeAbsMetadata = Boolean(data.writeAbsMetadata);
      else delete target.writeAbsMetadata;
      if (bookshelf) bookshelf.disabled = Boolean(data.disabled);
      if (b) {
        applyBookArt(form, b, data);
        if (b.title !== data.title.trim()) b.editedTitle = true;
        b.title = data.title.trim();
        for (const key of [
          "narrator",
          "year",
          "seriesTitle",
          "seriesPart",
          "description",
          "publisher",
          "bookTags",
          "asin",
          "isbn",
        ]) {
          const val = (data[key] ?? "").trim();
          if (val === (b.tags?.[key] || "")) delete b[key];
          else b[key] = val;
        }
        if (data.group) {
          b.group = data.group;
          b.on = Boolean(data.on);
          const hidden = Boolean(data.hidden);
          if (hidden !== Boolean(b.hidden)) selected.delete(b.id);
          b.hidden = hidden;
        }
      }
      if (activeId && b?.id !== -1) await saveLibrary();
    }
    await refreshExisting();
  });
  const form = panel.querySelector("form");
  bindFolderPicker(form, folderConfig);
  const updateNaming = bindNamingField(form, app, b, inherited);
  if (b) bindBookArt(form, b);
  if (app) {
    const loadAbsBtn = form.querySelector('[data-abs="loadLibraries"]');
    const absSelect = form.elements.absLibraryId;
    const absNameInput = form.elements.absLibraryName;
    const absStatus = form.querySelector("[data-abs-status]");
    const setAbsStatus = (text, isError = false) => {
      if (!absStatus) return;
      absStatus.textContent = text;
      absStatus.hidden = !text;
      absStatus.classList.toggle("form-error", isError);
    };
    absSelect?.addEventListener("change", () => {
      const opt = absSelect.selectedOptions?.[0];
      if (absNameInput)
        absNameInput.value = absSelect.value ? (opt?.textContent || "") : "";
    });
    loadAbsBtn?.addEventListener("click", async () => {
      const serverUrl = (form.elements.absServerUrl?.value || "").trim();
      const apiToken = (form.elements.absApiToken?.value || "").trim();
      loadAbsBtn.disabled = true;
      setAbsStatus("Connecting to Audiobookshelf…");
      try {
        const libs = await invoke("list_audiobookshelf_libraries", {
          serverUrl,
          apiToken,
        });
        if (!panel.contains(form)) return;
        const previous = absSelect.value;
        absSelect.innerHTML = libs.length
          ? libs
              .map(
                (lib) =>
                  `<option value="${escapeText(lib.id)}">${escapeText(lib.name)}</option>`,
              )
              .join("")
          : '<option value="">No libraries found</option>';
        if (libs.some((lib) => lib.id === previous)) absSelect.value = previous;
        else if (libs.length) absSelect.value = libs[0].id;
        const opt = absSelect.selectedOptions?.[0];
        if (absNameInput)
          absNameInput.value = absSelect.value ? (opt?.textContent || "") : "";
        setAbsStatus(
          libs.length
            ? `Connected · ${count(libs.length, "library")} found.`
            : "Connected, but no libraries were returned.",
        );
      } catch (error) {
        setAbsStatus(errorMessage(error), true);
      } finally {
        loadAbsBtn.disabled = false;
      }
    });
  }
  const source = panel.querySelector("[name=source]");
  const updateDestination = () => {
    for (const element of form.querySelectorAll(
      "[name=destination],[data-folder-browse]",
    ))
      element.disabled = source.checked;
  };
  source.onchange = updateDestination;
  updateDestination();
  const resolvedChoice = (key) => {
    const value = form.elements[key]?.value || "";
    return !app && value.startsWith(inherit) ? inherited[key] : value;
  };
  const showSetting = (key, visible) => {
    const field = form.querySelector(`[data-setting="${key}"]`);
    if (field) field.hidden = !visible;
  };
  const syncConversionControls = () => {
    const mode = resolvedChoice("mode");
    const quality = resolvedChoice("quality");
    const format = resolvedChoice("format");
    const converts = mode === "Convert";
    const isAdaptive = quality.startsWith("Adaptive ·");
    const isCustomManual = quality === "Custom manual";

    for (const key of ["format", "quality", "strategy", "workerLimit"])
      showSetting(key, converts);
    showSetting("fastMode", converts);
    for (const key of [
      "lossyProtection",
      "missingChannels",
      "hqHandling",
      "maxBitrate",
      "maxSampleRate",
    ])
      showSetting(key, converts && isAdaptive);
    for (const key of ["manualChannel", "manualBitrate", "manualSampleRate"])
      showSetting(key, converts && isCustomManual);
    for (const key of ["destination", "source", "pattern"])
      showSetting(key, mode !== "Update in place");

    // Disabled controls are omitted from FormData, so save reads this checkbox
    // directly and its inherited/local override remains intact while MP3 is on.
    const fastMode = form.elements.fastMode;
    if (fastMode) fastMode.disabled = converts && format === "MP3";
  };
  for (const key of ["mode", "quality", "format"])
    form.elements[key]?.addEventListener("change", syncConversionControls);
  syncConversionControls();
  form.dataset.initial = formState(form);
  const reset = panel.querySelector('[data-do="resetDefaults"]');
  if (reset)
    reset.onclick = () => {
      for (const key of conversionFields) {
        const input = panel.querySelector("[name=" + key + "]");
        if (input.tagName === "SELECT") input.selectedIndex = 0;
        else input.value = bookTextDefaults[key] ?? "";
      }
      if (form.elements.copyFiles) form.elements.copyFiles.checked = true;
      if (form.elements.fastMode)
        form.elements.fastMode.checked = Boolean(inherited.fastMode);
      if (form.elements.clearKeywordTags)
        form.elements.clearKeywordTags.checked = Boolean(
          inherited.clearKeywordTags,
        );
      if (form.elements.writeAbsMetadata)
        form.elements.writeAbsMetadata.checked = Boolean(
          inherited.writeAbsMetadata,
        );
      for (const key of titleCleanupKeys)
        if (form.elements[key]) form.elements[key].checked = inherited[key] !== false;
      form.elements.destination.dispatchEvent(new Event("change"));
      source.checked = false;
      updateDestination();
      updateNaming();
      syncConversionControls();
    };
}

function createGroup() {
  modal(
    "New bookshelf",
    field("name", "Bookshelf name", ""),
    async ({ name }) => {
      name = name.trim();
      if (
        !name ||
        ["All books", ...groupNames()].some(
          (item) => item.toLowerCase() === name.toLowerCase(),
        )
      ) {
        showFormError("Enter a unique bookshelf name.");
        return false;
      }
      groups.push({ name });
      await saveLibrary();
    },
    "Create",
  );
}

async function action(key, arg, element) {
  const i = Number(arg);
  const b = i === -1 ? solo : books[i];
  const picked = () => books.filter((book) => selected.has(book.id));
  switch (key) {
    case "close":
      cancelPanel();
      return;
    case "resetDefaults":
      return;
    case "home":
    case "library":
    case "book":
    case "queue":
      if (key === "library" && view === "home" && activeId) {
        await openSaved(activeId);
        return;
      }
      reviewing = null;
      view = key;
      editing = null;
      if (key === "library" || key === "book") {
        render();
        await refreshExisting();
        if (view !== key) return;
      }
      break;
    case "sources": {
      const libraryBooks = books;
      view = "sources";
      editing = null;
      reviewing = null;
      unassignedDocuments = [];
      render();
      const documents = await invoke("list_documents", {
        root: originalFolder,
      });
      if (view !== "sources" || libraryBooks !== books) return;
      const assigned = new Set(
        books.flatMap((book) => book.companions || []).map(pathKey),
      );
      unassignedDocuments = documents.filter(
        (file) => !assigned.has(pathKey(file)),
      );
      if (unassignedDocuments.length) $("#sources").innerHTML = sourceRows();
      return;
    }
    case "edit":
      editing = b;
      editorTakeover = false;
      editorCompactPane = "overview";
      view = "book";
      break;
    case "toggleDescription": {
      const book = current();
      if (!book) return;
      const k = bookKey(book);
      expandedDescriptionKey = expandedDescriptionKey === k ? "" : k;
      const dossier = $("#bookDossier");
      if (dossier) {
        dossier.innerHTML = renderBookDossier(book);
        if (typeof syncDescriptionOverflow === "function")
          syncDescriptionOverflow();
      } else {
        render();
      }
      return;
    }
    case "toggleEditorTakeover":
      editorTakeover = !editorTakeover;
      if (editorTakeover) editorCompactPane = "editor";
      render();
      return;
    case "editorPane":
      editorCompactPane = arg === "editor" ? "editor" : "overview";
      if (editorCompactPane === "overview") editorTakeover = false;
      render();
      return;
    case "open":
    case "files":
    case "folder":
      await importAudio(key);
      return;
    case "resume":
    case "last":
      await openSaved(arg || prefs.lastId || recent[0]?.id);
      return;
    case "manage":
      manageLibrary(arg);
      return;
    case "forget":
      confirmForget(arg);
      return;
    case "rescan":
      await rescanLibrary();
      return;
    case "audiobookshelfScan":
      openAudiobookshelfScan();
      return;
    case "audiobookshelfFolders":
      await openAudiobookshelfFolders(b);
      return;
    case "save":
      await saveLibrary();
      notify("Library saved.");
      return;
    case "retry":
      readErrors.delete(b);
      invalidateArtwork(b);
      scheduleCoverRead(b);
      await scheduleRead(b, true);
      return;
    case "history":
      modal(
        "Conversion history",
        historyPanel(b) + button("historyEdit:" + b.id, "Open book", "book"),
      );
      return;
    case "historyEdit":
      panel.close();
      return action("edit", arg);
    case "existingOutput": {
      const path = existingOutput(b);
      if (path)
        modal(
          "Output already exists",
          "<p>Bulk conversion skips this book because this file already exists.</p><p class=\"location\">" +
            escapeText(path) + "</p>",
        );
      return;
    }
    case "cover":
      await scheduleCoverRead(b);
      openCoverPicker(b);
      return;
    case "lookup":
      await scheduleRead(b, true);
      openOnlineLookup(b);
      return;
    case "chapters":
      await scheduleRead(b, true);
      editChapters(b);
      return;
    case "options":
      await Promise.all([scheduleRead(b, true), scheduleCoverRead(b)]);
      settingsForm("book", b);
      return;
    case "settings":
      settingsForm("app");
      return;
    case "toggleTheme": {
      const nextTheme = effectiveTheme() === "dark" ? "Light" : "Dark";
      applyTheme(nextTheme);
      await updatePreferences({ ...prefs, theme: nextTheme });
      render();
      return;
    }
    case "defaults":
      settingsForm(
        "defaults",
        null,
        groups.find((item) => item.name === group),
      );
      return;
    case "format":
      current().over.format = arg;
      if (editing) await saveLibrary();
      await refreshExisting();
      render();
      return;
    case "groups":
      modal(
        "Bookshelves",
        groups
          .map(
            (item, index) =>
              '<div class="summary"><b>' +
              escapeText(item.name) +
              "</b>" +
              button("configure:" + index, "Defaults") +
              button("delete:" + index, "Delete") +
              "</div>",
          )
          .join("") + button("new", "New bookshelf", "plus"),
      );
      return;
    case "configure":
      settingsForm("group", null, groups[i]);
      return;
    case "delete":
      modal(
        "Delete bookshelf?",
        "<p>Books move to Unassigned and keep their individual edits.</p>",
        async () => {
          const [deleted] = groups.splice(i, 1);
          for (const book of books)
            if (book.group === deleted.name) book.group = "Unassigned";
          if (group === deleted.name) group = "All books";
          await saveLibrary();
          await refreshExisting();
        },
        "Delete bookshelf",
      );
      return;
    case "new":
      createGroup();
      return;
    case "group": {
      const fromLibrary = view === "library";
      view = "library";
      group = arg;
      page = 0;
      render();
      if (!fromLibrary) {
        await refreshExisting();
        refresh();
      }
      return;
    }
    case "libraryFilter":
      filter = arg;
      page = 0;
      selected.clear();
      render();
      $(".library-filters [aria-pressed=true]")?.focus();
      return;
    case "toggle":
      grid = !grid;
      page = 0;
      break;
    case "previous":
      page--;
      break;
    case "next":
      page++;
      break;
    case "pickpage":
      for (const input of document.querySelectorAll("[data-pick]"))
        selected.add(Number(input.dataset.pick));
      refresh();
      return;
    case "clear":
      selected.clear();
      refresh();
      return;
    case "move":
      modal(
        "Move " + count(picked().length, "book"),
        select("group", "Bookshelf", groupNames(), "Unassigned"),
        async (data) => {
          for (const book of picked()) book.group = data.group;
          selected.clear();
          await saveLibrary();
          await refreshExisting();
        },
        "Move",
      );
      return;
    case "on":
    case "off":
      for (const book of picked()) book.on = key === "on";
      selected.clear();
      refresh();
      await saveLibrary();
      return;
    case "hide":
    case "unhide":
      for (const book of picked()) book.hidden = key === "hide";
      selected.clear();
      refresh();
      await saveLibrary();
      return;
    case "more":
      sourceLimit += 40;
      $("#sources").innerHTML = sourceRows();
      return;
    case "review":
    case "checked":
    case "singleReview":
      await review(
        key === "singleReview"
          ? [current()]
          : key === "review"
            ? filteredBooks()
            : picked(),
        key,
      );
      return;
    case "startQueue":
      await startQueue();
      return;
    case "cancelCurrent":
      await cancelCurrent();
      return;
    case "cancelJob":
      await cancelJob(arg);
      return;
    case "clearMarker":
      await clearBookMarker(b);
      return;
    case "removeJob":
      await removeJob(arg);
      return;
    case "openFolder":
      await invoke("open_folder", { path: arg });
      return;
    case "openBookOutput":
      await invoke("open_output_folder", { output: arg });
      return;
    case "searchGoogle":
      await invoke("search_google", { query: arg });
      return;
    case "openOutputFolder": {
      const job = jobs.find(
        (entry) => entry.id === arg && entry.status === "Done",
      );
      if (job)
        await invoke("open_output_folder", { output: job.output || job.path });
      return;
    }
    case "clearJobs":
      clearFinished();
      return;
    case "toggleGrouping":
      openGroupingMenu = openGroupingMenu === arg ? "" : arg;
      refresh();
      return;
    case "regroup": {
      const [bookIndex, mode] = arg.split(":");
      await regroupFolder(Number(bookIndex), mode);
      return;
    }
    default:
      return;
  }
  render();
  window.scrollTo(0, 0);
}

document.addEventListener("click", (event) => {
  const element = event.target.closest("[data-do]");
  if (openGroupingMenu && !event.target.closest(".grouping-wrap, .collection-tag")) {
    openGroupingMenu = "";
    refresh();
  }
  if (!element) return;
  const [key, ...args] = element.dataset.do.split(":");
  action(key, args.join(":"), element).catch((error) => {
    if (panel.open) showFormError(errorMessage(error));
    else notify(errorMessage(error));
  });
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && openGroupingMenu) {
    openGroupingMenu = "";
    refresh();
  }
});

document.addEventListener("input", ({ target }) => {
  if (target.id === "search") {
    query = target.value;
    page = 0;
    refresh();
  }
  if (target.id === "sourceSearch") {
    sourceQuery = target.value;
    sourceLimit = 40;
    $("#sources").innerHTML = sourceRows();
  }
});

document.addEventListener("change", ({ target }) => {
  if (target.id === "finalDestination") {
    changeFinalPath(target).catch((error) => notify(errorMessage(error)));
    return;
  }
  if (target.id === "group") {
    group = target.value;
    page = 0;
    render();
    $("#group")?.focus();
  }
  if (target.id === "conversionCriteria") {
    const previous = library.conversionCriteria;
    const currentLibrary = library;
    library.conversionCriteria = normalizeConversionCriteria(target.value);
    target.disabled = true;
    page = 0;
    selected.clear();
    refresh();
    saveLibrary().catch((error) => {
      currentLibrary.conversionCriteria = previous;
      if (library === currentLibrary) render();
      notify(errorMessage(error));
    }).finally(() => { target.disabled = false; });
    return;
  }
  if (target.id === "librarySort" || target.id === "libraryPageSize") {
    const key = target.id;
    const choices = key === "librarySort" ? LIBRARY_SORTS : LIBRARY_PAGE_SIZES;
    if (!choices.includes(target.value)) return;
    const value = target.value;
    updatePreferences((currentPrefs) => ({ ...currentPrefs, [key]: value }))
      .then(() => { page = 0; refresh(); })
      .catch((error) => {
        target.value = prefs[key];
        notify(errorMessage(error));
      });
    return;
  }
  if (target.id === "filter") {
    filter = target.value;
    page = 0;
    refresh();
  }
  if (target.id === "groupByConversion") {
    target.disabled = true;
    const checked = target.checked;
    updatePreferences((currentPrefs) => ({ ...currentPrefs, groupByConversion: checked }))
      .then(() => {
        page = 0;
        refresh();
      })
      .catch((error) => {
        target.checked = prefs.groupByConversion;
        notify(errorMessage(error));
      })
      .finally(() => { target.disabled = false; });
    return;
  }
  if (target.hasAttribute("data-pick")) {
    const id = Number(target.dataset.pick);
    if (target.checked) selected.add(id);
    else selected.delete(id);
    refresh();
    document.querySelector('[data-pick="' + id + '"]')?.focus();
  }
});
