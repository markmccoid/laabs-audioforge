const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function appContext() {
  const noop = () => {};
  const dialog = { addEventListener: noop, querySelector: () => ({ dataset: {}, elements: {} }) };
  const context = vm.createContext({
    crypto,
    FormData: class { *[Symbol.iterator]() {} },
    window: {},
    document: { addEventListener: noop, querySelector: () => dialog },
  });
  const load = (file) => vm.runInContext(
    readFileSync(join(__dirname, "../src", file), "utf8"), context, { filename: file },
  );
  load("naming.js");
  load("app.js");
  load("chapters.js");
  vm.runInContext("render = notify = () => {}", context);
  load("room.js");
  return context;
}

test("review and queue use the previewed metadata path and the edited chapter layout", async () => {
  const context = appContext();
  const json = await vm.runInContext(`
    (async () => {
      prepareReview = async () => true;
      findExisting = async () => new Set();
      refresh = () => {};
      globalThis.readErrors = new WeakMap();
      globalThis.folderPicker = () => "";
      globalThis.bindFolderPicker = () => {};
      let submit;
      let reviewHtml;
      modal = (_, html, save) => { reviewHtml = html; submit = save; };
      Object.assign(prefs, {
        destination: "D:/samplebooks",
        pattern: "{author}/{author}-{title}",
      });
      const files = ["D:/Sources/10.mp3", "D:/Sources/2.mp3", "D:/Sources/Credits.mp3"];
      const book = newBook({ title: "Sample", files, folder: "D:/Sources" }, -1);
      book.tags = { author: "Edited author" };
      book.chapterEdits = {
        sort: "manual",
        removed: [files[2]],
        rows: [{ title: "Part One", files: [files[1], files[0]] }],
      };
      await review([book], "singleReview");
      submit({ destination: "" });
      return JSON.stringify({ path: output(book), reviewHtml, job: jobs[0] });
    })()
  `, context);
  const { path, reviewHtml, job } = JSON.parse(json);
  assert.equal(path, "D:/samplebooks/Edited author/Edited author-Sample.m4b");
  assert.ok(reviewHtml.includes(path));
  assert.equal(job.request.output, path);
  assert.deepEqual(job.request.files, ["D:/Sources/2.mp3", "D:/Sources/10.mp3"]);
  assert.deepEqual(job.request.excludedFiles, ["D:/Sources/Credits.mp3"]);
  assert.deepEqual(job.request.chapterPlan, [{ title: "Part One", fileIndices: [0, 1] }]);
});

test("book settings prefill the inherited genre and save edits or a cleared genre", async () => {
  const context = appContext();
  const result = await vm.runInContext(`
    (async () => {
      const controls = { value: "", checked: false, addEventListener() {} };
      const form = {
        dataset: {}, elements: new Proxy({}, { get: () => controls }),
        querySelectorAll: () => [], querySelector: () => null,
      };
      panel.querySelector = (selector) => ({ form, "[name=source]": controls })[selector];
      globalThis.bookArtFields = globalThis.folderPicker = () => "";
      globalThis.bindFolderPicker = globalThis.bindBookArt = globalThis.applyBookArt = () => {};
      bindNamingField = () => () => {};
      refreshExisting = async () => {};
      let html, save;
      modal = (_, body, submit) => { html = body; save = submit; };
      const book = newBook({ title: "Sample", files: ["D:/Sample.mp3"] }, -1);
      book.tags = { genre: "Fiction; Horror" };
      settingsForm("book", book);
      const prefilled = html.includes('name="genre" value="Fiction; Horror"');
      const saveGenre = (genre) => save({ title: "Sample", narrator: "", year: "", genre });
      await saveGenre("Fiction; Horror");
      const stillInherited = !Object.hasOwn(book.over, "genre");
      await saveGenre("Horror; Suspense");
      const edited = settings(book).genre;
      await saveGenre("");
      const cleared = settings(book).genre;
      settingsForm("book", book);
      const reopensBlank = html.includes('name="genre" value=""');
      return [prefilled, stillInherited, edited, cleared, reopensBlank];
    })()
  `, context);
  assert.deepEqual(Array.from(result), [true, true, "Horror; Suspense", "", true]);
});

test("reverting an embedded title remains possible after an in-place rename", () => {
  const context = appContext();
  const json = vm.runInContext(`
    (() => {
      const [file] = ["D:/Sources/Book.mp3"];
      const chapter = { startSeconds: 0, endSeconds: 7, title: "Renamed" };
      const book = {
        chapter: "Embedded",
        files: [file],
        tags: { chapterCount: 1, audioFiles: [{ file, chapters: [chapter] }] },
        chapterEdits: {
          embedded: [{ ...chapter, file, chapterIndex: 0, original: "Opening", title: "" }],
        },
      };
      return JSON.stringify(chapterSelection(book).embeddedTitles);
    })()
  `, context);
  assert.deepEqual(JSON.parse(json), [{
    fileIndex: 0, chapterIndex: 0, startSeconds: 0, endSeconds: 7, title: "Opening",
  }]);
});

test("chapter editor shows shared file details once and identifies each file in a group", () => {
  const context = appContext();
  const json = vm.runInContext(`
    (() => {
      modal = () => {};
      globalThis.readErrors = new WeakMap();
      const control = { value: "", addEventListener() {}, setAttribute() {}, querySelector: () => control };
      const summary = {};
      const shared = {};
      const list = { addEventListener() {} };
      const selectors = {
        ".chapter-list": list,
        ".chapter-context-menu": { matches: () => false },
        "[data-chapter-status]": summary,
        "[data-chapter-shared-file]": shared,
      };
      const form = {
        dataset: {}, elements: { chapterDraft: {} },
        addEventListener() {}, querySelector: (selector) => selectors[selector] || control,
      };
      panel.querySelector = () => form;
      const file = "D:/Sources/Disc 1/Track & One.m4b";
      const second = "D:/Sources/Disc 2/Track Two.mp3";
      const chapters = [
        { startSeconds: 0, endSeconds: 60, title: "Opening" },
        { startSeconds: 60, endSeconds: 120, title: "Closing" },
      ];
      const audioFiles = [
        { file, chapters, duration: 120, sizeBytes: 1048576, codec: "aac", sampleRateHz: 24000, channels: 1 },
        { file: second, chapters: [], duration: 45, codec: "mp3", bitrateBps: 96000, channels: 2 },
      ];
      const book = { files: [file], folder: "D:/Sources", chapter: "Embedded",
        tags: { chapterCount: 2, audioFiles } };
      const render = (book) => {
        editChapters(book);
        return { status: summary.textContent, header: shared.innerHTML, rows: list.innerHTML };
      };
      return JSON.stringify([
        render(book),
        render({ ...book, files: [file, second] }),
        render({ ...book, files: [file, second], chapter: "One per file",
          chapterEdits: { rows: [{ files: [file, second], title: "Grouped" }] } }),
      ]);
    })()
  `, context);
  const [single, embedded, grouped] = JSON.parse(json);
  assert.match(single.status, /2 chapters.*1 file/);
  assert.match(single.header, /Disc 1\/Track &amp; One\.m4b<\/span>\s*<span class="chapter-file-facts">/);
  assert.match(single.header, /0:02:00.*1 MiB.*AAC.*24 kHz.*Mono/);
  assert.doesNotMatch(single.rows, /Track &amp; One/);
  assert.match(single.rows, /0:01:00 [-–] 0:02:00/);
  assert.match(single.rows, /data-chapter-action="revert"[^>]*title="Revert chapter name"[^>]*aria-label="Revert chapter 1 name"[^>]*><svg/);
  assert.equal(embedded.header, "");
  assert.match(embedded.rows, /Track &amp; One\.m4b/);
  assert.match(embedded.rows, /Track Two\.mp3.*\n.*0:00:45.*MP3.*96 kbps.*Stereo/);
  assert.equal(grouped.header, "");
  assert.match(grouped.rows, /Track &amp; One\.m4b.*\n.*0:02:00.*AAC/);
  assert.match(grouped.rows, /Track Two\.mp3.*\n.*0:00:45.*MP3/);
  assert.match(grouped.rows, /data-chapter-action="remove"[^>]*title="Remove file from conversion"[^>]*aria-label="Remove Track Two\.mp3 from conversion"[^>]*><svg/);
  assert.deepEqual(new Set([...grouped.rows.matchAll(/data-audio-fact="([^"]+)"/g)].map(([, kind]) => kind)),
    new Set(["duration", "size", "codec", "bitrate", "sample-rate", "channels"]));
});

test("manual chapter dragging inserts at the pointer and cancels outside the list", () => {
  const context = appContext();
  context.requestAnimationFrame = () => 1;
  context.cancelAnimationFrame = () => {};
  const handlers = new Map();
  const markers = new Map();
  const rows = [20, 80, 140].map((top, index) => ({
    dataset: { chapterRow: String(index) },
    getBoundingClientRect: () => ({ top, bottom: top + 52 }),
    setAttribute: (_, value) => markers.set(index, value),
    removeAttribute: () => markers.delete(index),
  }));
  let captured;
  const list = {
    addEventListener: (name, handler) => handlers.set(name, handler),
    getBoundingClientRect: () => ({ left: 0, right: 300, top: 20, bottom: 192 }),
    querySelectorAll: () => rows,
    setPointerCapture: (pointerId) => { captured = pointerId; },
    classList: { add() {}, remove() {} },
  };
  const scrollArea = { getBoundingClientRect: () => ({ top: 0, bottom: 210 }) };
  const moves = [];
  vm.runInContext("bindChapterDrag", context)(list, scrollArea, (...move) => moves.push(move));
  const point = (type, y, x = 30) => handlers.get(type)({
    type, pointerId: 1, clientX: x, clientY: y,
  });
  const start = (index, y) => handlers.get("pointerdown")({
    pointerId: 1, clientX: 30, clientY: y, button: 0, isPrimary: true,
    target: { closest: () => ({ closest: () => rows[index] }) },
    preventDefault() {},
  });

  start(0, 30);
  assert.equal(captured, 1);
  point("pointermove", 151);
  assert.equal(markers.get(2), "after");
  point("pointerup", 151);
  assert.equal(markers.size, 0);
  start(2, 151);
  point("pointermove", 35);
  assert.equal(markers.get(0), "before");
  point("pointerup", 35);
  start(1, 91);
  point("pointermove", 35);
  point("pointerup", 35, 350);
  start(1, 91);
  point("pointermove", 35);
  point("lostpointercapture", 35);
  assert.equal(markers.size, 0);
  assert.deepEqual(moves, [[0, 2], [2, 0]]);
});
