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
  for (const file of ["naming.js", "conversion-criteria.js", "app.js"])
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
