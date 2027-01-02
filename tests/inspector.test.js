const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function appContext() {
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
    crypto: { randomUUID: () => "test-uuid" },
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem: noop },
    window: { scrollTo: noop, addEventListener: noop },
    document: {
      documentElement: { dataset: {} },
      querySelector: () => element(),
      querySelectorAll: () => [],
      getElementById: () => element(),
      addEventListener: noop,
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const file of ["naming.js", "conversion-criteria.js", "folder-grouping.js", "app.js", "chapters.js", "folders.js"]) {
    vm.runInContext(
      readFileSync(join(__dirname, "../src", file), "utf8"),
      context,
      { filename: file },
    );
  }
  return context;
}

test("bookMonogram extracts clean deterministic initials", () => {
  const ctx = appContext();
  const res = JSON.parse(
    vm.runInContext(
      `JSON.stringify({
        two: bookMonogram("The Way of Kings"),
        one: bookMonogram("Dune"),
        num: bookMonogram("1984"),
        empty: bookMonogram(""),
      })`,
      ctx,
    ),
  );
  assert.deepEqual(res, { two: "WK", one: "DU", num: "19", empty: "AF" });
});

test("live inspector renders inline metadata fields and updates book overrides cleanly", () => {
  const ctx = appContext();
  const { html, updated, reverted } = JSON.parse(
    vm.runInContext(
      `(() => {
        cover = chapterOverview = () => "";
        globalThis.showDetails = globalThis.historyPanel = globalThis.companionList = () => "";
        const book = newBook({ title: "Dune", files: ["C:/Books/01.mp3"], folder: "C:/Books" }, 0);
        book.tags = {
          author: "Frank Herbert",
          narrator: "Scott Brick",
          seriesTitle: "Dune Saga",
          seriesPart: "1",
          publisher: "Macmillan Audio",
          asin: "B002V1OF70",
          isbn: "9781427201430",
          description: "Desert planet.",
          year: "2007",
        };
        solo = book;
        const html = editor();
        applyInspectorEdit(book, "title", "Dune (Unabridged)");
        applyInspectorEdit(book, "seriesPart", "1.5");
        applyInspectorEdit(book, "publisher", "New Press");
        applyInspectorEdit(book, "bookTags", "Space Opera, Desert");
        const updated = {
          title: book.title,
          editedTitle: book.editedTitle,
          seriesPart: book.seriesPart,
          publisher: book.publisher,
          bookTags: book.bookTags,
        };
        applyInspectorEdit(book, "seriesPart", "1");
        applyInspectorEdit(book, "bookTags", "");
        const reverted = {
          hasSeriesPartOverride: Object.hasOwn(book, "seriesPart"),
          hasBookTagsOverride: Object.hasOwn(book, "bookTags"),
        };
        return JSON.stringify({ html, updated, reverted });
      })()`,
      ctx,
    ),
  );
  assert.match(html, /id="inspectorForm"/);
  assert.match(html, /name="seriesTitle" value="Dune Saga"/);
  assert.match(html, /name="seriesPart" value="1"/);
  assert.match(html, /name="bookTags"/);
  assert.match(html, /name="publisher" value="Macmillan Audio"/);
  assert.match(html, /name="asin" value="B002V1OF70"/);
  assert.match(html, /name="isbn" value="9781427201430"/);
  assert.deepEqual(updated, {
    title: "Dune (Unabridged)",
    editedTitle: true,
    seriesPart: "1.5",
    publisher: "New Press",
    bookTags: "Space Opera, Desert",
  });
  assert.deepEqual(reverted, {
    hasSeriesPartOverride: false,
    hasBookTagsOverride: false,
  });
});
