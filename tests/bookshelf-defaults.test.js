const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function appContext() {
  const noop = () => {};
  const context = vm.createContext({
    window: {},
    document: { addEventListener: noop, querySelector: () => ({ addEventListener: noop }) },
  });
  for (const file of ["naming.js", "conversion-criteria.js", "folder-grouping.js", "app.js", "folders.js", "audiobookshelf.js"])
    vm.runInContext(readFileSync(join(__dirname, "../src", file), "utf8"), context, { filename: file });
  return context;
}

test("bookshelf banner resolves app, library and shelf defaults without book overrides", () => {
  const context = appContext();
  const [science, all, updated] = vm.runInContext(`
    prefs = { ...DEFAULTS, genre: "Nonfiction", destination: "D:/app", quality: "Custom manual", manualBitrate: "64", manualSampleRate: "44100", manualChannel: "Stereo" };
    library = { destination: "D:/ABS/Nonfiction" };
    groups = [{ name: "Science", genre: "Science & Nature", destination: "D:/ABS/Science" }];
    originalFolder = "D:/Source";
    group = "Science";
    const science = bookshelfDefaultsBanner();
    group = "All books";
    const all = bookshelfDefaultsBanner();
    group = "Science";
    groups[0].destination = "D:/New";
    [science, all, bookshelfDefaultsBanner()];
  `, context);
  assert.match(science, /Science &amp; Nature/);
  assert.match(science, /M4B 64 kbps 44100 Hz stereo/);
  assert.match(science, /D:\/Source.*bookshelf-path-arrow.*D:\/ABS\/Science/s);
  assert.match(science, /data-do="defaults"/);
  assert.match(all, /Nonfiction/);
  assert.match(all, /D:\/ABS\/Nonfiction/);
  assert.doesNotMatch(all, /Science/);
  assert.match(updated, /D:\/New/);
});

test("audio summaries describe presets, adaptive limits and non-encoding modes", () => {
  const context = appContext();
  const summaries = vm.runInContext(`[
    audioDefaultsSummary({ ...DEFAULTS, quality: QUALITIES[3] }),
    audioDefaultsSummary({ ...DEFAULTS, quality: QUALITIES[4], format: "MP3" }),
    audioDefaultsSummary({ ...DEFAULTS, quality: QUALITIES[2], maxBitrate: "96", maxSampleRate: "44100" }),
    audioDefaultsSummary({ ...DEFAULTS, mode: "Pass-through" }),
    audioDefaultsSummary({ ...DEFAULTS, mode: "Update in place" }),
  ]`, context);
  assert.deepEqual(Array.from(summaries), [
    "M4B 64 kbps 22050 Hz mono",
    "MP3 96 kbps 44100 Hz stereo",
    "M4B · Adaptive (High) · max 96 kbps · max 44100 Hz",
    "M4B · Pass-through",
    "Update in place · original audio",
  ]);
});

test("banner correctly identifies missing and source-relative output directories", () => {
  const context = appContext();
  const [missing, beside, inPlace] = vm.runInContext(`
    library = {};
    const missing = bookshelfDefaultsBanner();
    library.destination = SOURCE_FOLDER;
    const beside = bookshelfDefaultsBanner();
    library.mode = "Update in place";
    [missing, beside, bookshelfDefaultsBanner()];
  `, context);
  assert.match(missing, /Not configured/);
  assert.match(missing, /Use book metadata/);
  assert.match(beside, /Beside each source book/);
  assert.match(inPlace, /Original source files/);
});

test("bookshelf counts include only eligible books with confirmed missing outputs, independent of history, criteria and filters", () => {
  const context = appContext();
  const [before, after, sidebar, zero] = vm.runInContext(`
    activeId = "library";
    view = "library";
    library = { destination: "D:/ABS", conversionCriteria: CONVERSION_CRITERIA[1] };
    groups = [{ name: "Science" }, { name: "History" }, { name: "Disabled", disabled: true }, { name: "Empty" }];
    const book = (id, title, group, extra = {}) => ({
      id, title, group, on: true, over: {}, author: "Author",
      files: ["D:/Source/" + title + ".mp3"], source: "D:/Source/" + title, ...extra,
    });
    books = [
      book(0, "Previously converted", "Science", { history: { author: "Author" } }),
      book(1, "Missing", "Science"),
      book(2, "Existing", "Science"),
      book(3, "Unchecked", "Science"),
      book(4, "Unavailable", "Science"),
      book(5, "Hidden", "Science", { hidden: true }),
      book(6, "Excluded", "Science", { on: false }),
      book(7, "Already on ABS", "Science"),
      book(8, "Other", "History"),
      book(9, "Not assigned", "Unassigned"),
      book(10, "Disabled shelf", "Disabled"),
      book(11, "Unconfigured", "Science", { over: { mode: "Update in place" } }),
    ];
    setAudiobookshelfIndex({ matches: [{ source: audiobookshelfSource(books[7]), path: "D:/ABS/Author/Already on ABS", relative: "Author/Already on ABS", template: "{author}/{title}" }] });
    for (const b of books.filter(b => b.id !== 3))
      for (const path of outputCandidates(b)) checkedOutputs.add(pathKey(path));
    existing.add(pathKey(output(books[2])));
    unavailableOutputs.add(pathKey(output(books[4])));
    group = "Science";
    filter = "Hidden";
    query = "nothing matches";
    const before = bookshelfMissingCounts();
    globalThis.queueCounts = () => "";
    const sidebar = navigation(before);
    existing.add(pathKey(output(books[0])));
    existing.add(pathKey(output(books[1])));
    const after = bookshelfMissingCounts();
    [Object.fromEntries(before), Object.fromEntries(after), sidebar, missingCountLabel(after, "Science")];
  `, context);
  assert.deepEqual({ ...before }, { Science: 2, "All books": 4, History: 1, Unassigned: 1 });
  assert.deepEqual({ ...after }, { "All books": 2, History: 1, Unassigned: 1 });
  assert.match(sidebar, /Science<span[^>]*> \(2\)<\/span>/);
  assert.match(sidebar, /Empty<span[^>]*><\/span>/);
  assert.equal(zero, "");
});
