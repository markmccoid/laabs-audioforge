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

test("chapterOverview renders a Chapter Editor launcher button reporting embedded chapter state", () => {
  const ctx = appContext();
  const res = JSON.parse(
    vm.runInContext(
      `(() => {
        const embeddedBook = newBook({ title: "Embedded", files: ["C:/Books/book.m4b"], folder: "C:/Books" }, 0);
        embeddedBook.chapter = "Embedded";
        embeddedBook.tags = { chapterCount: 31 };

        const noEmbeddedBook = newBook({ title: "MP3s", files: ["C:/Books/01.mp3", "C:/Books/02.mp3"], folder: "C:/Books" }, 1);
        noEmbeddedBook.chapter = "One per file";
        noEmbeddedBook.tags = { chapterCount: 0 };

        const overrideBook = newBook({ title: "Disc Rip", files: ["C:/Books/D1/01.m4a", "C:/Books/D1/02.m4a"], folder: "C:/Books", chapter: "Disc folders" }, 2);
        overrideBook.chapter = "Disc folders";
        overrideBook.tags = { chapterCount: 22 };

        const pendingBook = newBook({ title: "Pending", files: ["C:/Books/01.mp3"], folder: "C:/Books" }, 3);

        return JSON.stringify({
          embedded: chapterOverview(embeddedBook, Array.from({ length: 31 }, (_, i) => "Ch " + (i + 1))),
          none: chapterOverview(noEmbeddedBook, ["01", "02"]),
          available: chapterOverview(overrideBook, ["D1 · 01", "D1 · 02"]),
          pending: chapterOverview(pendingBook, ["01"]),
        });
      })()`,
      ctx,
    ),
  );

  for (const html of Object.values(res)) {
    assert.match(html, /class="chapter-launcher"/);
    assert.match(html, /data-do="chapters:\d+"/);
    assert.match(html, /Open Chapter Editor/);
    assert.doesNotMatch(html, /chapter-preview/);
    assert.doesNotMatch(html, /chapter-more/);
  }
  assert.match(res.embedded, /data-embedded="true"/);
  assert.match(res.embedded, /Embedded chapters · 31 chapters/);
  assert.match(res.none, /data-embedded="false"/);
  assert.match(res.none, /No embedded chapters · 2 chapters/);
  assert.match(res.available, /data-embedded="available"/);
  assert.match(res.available, /Embedded chapters available \(22\) · 2 chapters/);
  assert.match(res.available, /per file with disc names/);
  assert.match(res.pending, /data-embedded="pending"/);
  assert.match(res.pending, /Checking embedded chapters/);
});

test("showDetails renders framed description box and catalog definition list", () => {
  const ctx = appContext();
  vm.runInContext(
    readFileSync(join(__dirname, "../src/details.js"), "utf8"),
    ctx,
    { filename: "details.js" },
  );
  const res = JSON.parse(
    vm.runInContext(
      `(() => {
        const fullBook = newBook({ title: "The Way of Kings", files: ["C:/Books/01.mp3"], folder: "C:/Books" }, 0);
        fullBook.tags = {
          publisher: "Macmillan Audio",
          year: "2010",
          asin: "B003ZWFO7E",
          isbn: "9781427208415",
          genre: "Epic Fantasy",
          description: "Roshar is a world of stone and storms.",
        };
        fullBook.bookTags = "Epic Fantasy, Roshar, Unabridged";
        const fullHtml = showDetails(fullBook);

        const emptyBook = newBook({ title: "Minimal", files: ["C:/Books/01.mp3"], folder: "C:/Books" }, 1);
        emptyBook.tags = {};
        const emptyHtml = showDetails(emptyBook);

        syncDescriptionOverflow();
        return JSON.stringify({ fullHtml, emptyHtml });
      })()`,
      ctx,
    ),
  );

  assert.match(res.fullHtml, /class="description-box"/);
  assert.match(res.fullHtml, />DESCRIPTION</);
  assert.match(res.fullHtml, /data-do="toggleDescription"/);
  assert.match(res.fullHtml, /Roshar is a world of stone and storms\./);
  assert.match(res.fullHtml, /<dl class="catalog-dl">/);
  assert.match(res.fullHtml, /Edition &amp; Publisher<\/dt><dd>Macmillan Audio · 2010<\/dd>/);
  assert.match(res.fullHtml, /Identifiers<\/dt><dd>ASIN B003ZWFO7E · ISBN 9781427208415<\/dd>/);
  assert.match(res.fullHtml, /Genre<\/dt><dd>Epic Fantasy<\/dd>/);
  assert.match(res.fullHtml, /<span class="tag-chip">Epic Fantasy<\/span>/);
  assert.match(res.fullHtml, /<span class="tag-chip">Roshar<\/span>/);

  assert.match(res.emptyHtml, /class="description-box"/);
  assert.match(res.emptyHtml, />DESCRIPTION</);
  assert.match(res.emptyHtml, /class="description-empty"/);
  assert.doesNotMatch(res.emptyHtml, /data-do="toggleDescription"/);
  assert.doesNotMatch(res.emptyHtml, /<dl class="catalog-dl">/);
});

test("toggleEditorTakeover and editorPane update studio layout attributes and reset on book switch", async () => {
  const ctx = appContext();
  const res = JSON.parse(
    await vm.runInContext(
      `(async () => {
        cover = chapterOverview = () => "";
        globalThis.showDetails = globalThis.historyPanel = globalThis.companionList = () => "";
        render = () => {};
        const first = newBook({ title: "First Book", files: ["C:/Books/01.mp3"], folder: "C:/Books" }, 0);
        const second = newBook({ title: "Second Book", files: ["C:/Books/02.mp3"], folder: "C:/Books" }, 1);
        books = [first, second];
        await action("edit", "0");
        const initial = editor();

        await action("toggleEditorTakeover");
        const expanded = editor();

        await action("editorPane", "overview");
        const backToOverview = editor();

        await action("editorPane", "editor");
        const compactEditor = editor();

        await action("toggleEditorTakeover");
        const takeoverAgain = editor();

        await action("edit", "1");
        const switched = editor();

        return JSON.stringify({
          initial,
          expanded,
          backToOverview,
          compactEditor,
          takeoverAgain,
          switched,
        });
      })()`,
      ctx,
    ),
  );

  assert.match(res.initial, /class="studio" data-takeover="false" data-compact-pane="overview"/);
  assert.match(res.expanded, /class="studio" data-takeover="true" data-compact-pane="editor"/);
  assert.match(res.backToOverview, /class="studio" data-takeover="false" data-compact-pane="overview"/);
  assert.match(res.compactEditor, /class="studio" data-takeover="false" data-compact-pane="editor"/);
  assert.match(res.takeoverAgain, /class="studio" data-takeover="true" data-compact-pane="editor"/);
  assert.match(res.switched, /class="studio" data-takeover="false" data-compact-pane="overview"/);
  assert.match(res.switched, /<h1>Second Book<\/h1>/);
});
