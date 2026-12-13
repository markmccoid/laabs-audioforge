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
