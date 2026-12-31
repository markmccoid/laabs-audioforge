const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function roomContext(invokeImpl) {
  const noop = () => {};
  const element = () => ({
    open: false,
    hidden: false,
    innerHTML: "",
    textContent: "",
    dataset: {},
    classList: { add: noop, remove: noop, toggle: noop },
    addEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const notice = element();
  const context = {
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Intl,
    URL,
    Promise,
    structuredClone,
    crypto: { randomUUID: () => "test-uuid" },
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem: noop },
    window: {
      scrollTo: noop,
      addEventListener: noop,
      __TAURI__: {
        core: { invoke: invokeImpl },
        event: { listen: () => Promise.resolve(noop) },
      },
    },
    document: {
      documentElement: { dataset: {} },
      querySelector: (sel) => (sel === "#notice" ? notice : element()),
      querySelectorAll: () => [],
      getElementById: () => element(),
      addEventListener: noop,
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of [
    "naming.js",
    "conversion-criteria.js",
    "folder-grouping.js",
    "app.js",
    "details.js",
    "chapters.js",
    "folders.js",
    "covers.js",
    "lookup.js",
    "audiobookshelf.js",
    "room.js",
  ]) {
    vm.runInContext(
      readFileSync(join(__dirname, "../src", file), "utf8"),
      context,
      { filename: file },
    );
  }
  return { context, notice };
}

test("parseBookTags splits, trims, and deduplicates case-insensitively", () => {
  const { context } = roomContext(async () => ({}));
  const tags = JSON.parse(
    vm.runInContext(
      `JSON.stringify(parseBookTags("Space Opera, classic; space opera , , Desert"))`,
      context,
    ),
  );
  assert.deepEqual(tags, ["Space Opera", "classic", "Desert"]);
});

test("triggers Audiobookshelf library scan once after a batch completes with at least one Done job", async () => {
  const scans = [];
  const { context, notice } = roomContext(async (command, args) => {
    if (command === "scan_audiobookshelf_library") {
      scans.push(args);
      return null;
    }
    if (command === "load_preferences") {
      return {
        absAutoScan: true,
        absServerUrl: "http://192.168.1.50:13378",
        absApiToken: "secret-token",
        absLibraryId: "lib_books",
        absLibraryName: "Audiobooks",
      };
    }
    if (command === "list_projects") return [];
    return {};
  });
  await new Promise((r) => setTimeout(r, 10));

  vm.runInContext(
    `
      renderQueue = () => {};
      render = () => {};
      refreshCompletedBookHistory = async () => {};
      jobs.splice(
        0,
        jobs.length,
        { id: "j1", key: "k1", path: "Z:/Book1.m4b", status: "Converting", progress: 50, request: { mode: "convert" } },
        { id: "j2", key: "k2", path: "Z:/Book2.m4b", status: "Queued", progress: 0, request: { mode: "convert" } },
      );
      // First job finishes while second is still pending -> no scan yet.
      onJobUpdate({ jobId: "j1", status: "Done", percent: 100, output: "Z:/Book1.m4b" });
    `,
    context,
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(scans.length, 0);

  // Second job fails -> batch is now complete and j1 succeeded -> scan triggers once.
  vm.runInContext(
    `onJobUpdate({ jobId: "j2", status: "Failed", error: "ffmpeg failed" });`,
    context,
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(scans)), [
    {
      serverUrl: "http://192.168.1.50:13378",
      apiToken: "secret-token",
      libraryId: "lib_books",
    },
  ]);
  assert.equal(notice.textContent, "Audiobookshelf scan started (Audiobooks).");

  // A subsequent batch where all jobs fail must NOT trigger a scan.
  vm.runInContext(
    `
      jobs.splice(
        0,
        jobs.length,
        { id: "j3", key: "k3", path: "Z:/Book3.m4b", status: "Converting", progress: 10, request: { mode: "convert" } },
      );
      onJobUpdate({ jobId: "j3", status: "Failed", error: "disk full" });
    `,
    context,
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(scans.length, 1);
});
