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
    structuredClone,
    FormData: class { *[Symbol.iterator]() {} },
    window: {},
    document: { addEventListener: noop, querySelector: () => dialog },
  });
  const load = (file) => vm.runInContext(
    readFileSync(join(__dirname, "../src", file), "utf8"), context, { filename: file },
  );
  load("naming.js");
  load("conversion-criteria.js");
  load("folder-grouping.js");
  load("app.js");
  load("chapters.js");
  load("folders.js");
  load("audiobookshelf.js");
  vm.runInContext("render = notify = () => {}", context);
  load("room.js");
  return context;
}

test("review and queue use the previewed metadata path and the edited chapter layout", async () => {
  const context = appContext();
  const json = await vm.runInContext(`
    (async () => {
      prepareReview = async () => true;
      let dispatched;
      const enqueued = new Promise((resolve) => { dispatched = resolve; });
      invoke = async (command, args) => {
        if (command === "enqueue_jobs") dispatched(args.jobs);
        return { files: [], occupied: [] };
      };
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
      const book = newBook({ title: "Sample [Unabridged]: A Subtitle", files, folder: "D:/Sources" }, -1);
      book.tags = { author: "Edited author" };
      book.chapterEdits = {
        sort: "manual",
        removed: [files[2]],
        rows: [{ title: "Part One", files: [files[1], files[0]] }],
      };
      await review([book], "singleReview");
      submit({ destination: "" });
      return JSON.stringify({ path: output(book), reviewHtml, job: jobs[0],
        dispatched: await enqueued });
    })()
  `, context);
  const { path, reviewHtml, job, dispatched } = JSON.parse(json);
  assert.equal(path, "D:/samplebooks/Edited author/Edited author-Sample.m4b");
  assert.ok(reviewHtml.includes(path));
  assert.ok(reviewHtml.includes('data-do="openFolder:D:/samplebooks"'));
  assert.equal(job.request.output, path);
  assert.equal(job.request.title, "Sample");
  assert.equal(job.title, "Sample [Unabridged]: A Subtitle");
  assert.deepEqual(job.request.files, ["D:/Sources/2.mp3", "D:/Sources/10.mp3"]);
  assert.deepEqual(job.request.excludedFiles, ["D:/Sources/Credits.mp3"]);
  assert.deepEqual(job.request.chapterPlan, [{ title: "Part One", fileIndices: [0, 1] }]);
  assert.deepEqual(dispatched, [{ jobId: job.id, request: job.request }]);
});

test("book editor exposes source, Google search, and confirmed output locations", () => {
  const context = appContext();
  const { pending, converted, besideSource, detected } = JSON.parse(vm.runInContext(`
    (() => {
      cover = chapterOverview = () => "";
      globalThis.showDetails = globalThis.historyPanel = globalThis.companionList = () => "";
      const folder = "D:/Source & Audio";
      const book = newBook({ title: "A Book: Part 2", files: [folder + "/01.mp3"], folder }, -1);
      solo = book;
      prefs.destination = "D:/Output";
      book.over.author = "One & Two";
      const pending = editor();
      existing.add(pathKey(output(book)));
      const detected = editor();
      book.history = { outputPath: "D:/Original Output/A Book.m4b" };
      const converted = editor();
      book.over.destination = SOURCE_FOLDER;
      return JSON.stringify({ pending, converted, besideSource: finalPathPicker(book), detected });
    })()
  `, context));
  assert.match(pending, /data-do="openFolder:D:\/Source &amp; Audio"/);
  assert.match(pending, /data-do="searchGoogle:One &amp; Two A Book: Part 2"/);
  assert.match(pending, /data-do="openFolder:D:\/Output"/);
  assert.doesNotMatch(pending, /openBookOutput/);
  assert.match(detected, /data-do="openBookOutput:D:\/Output\/One &amp; Two\/A Book/);
  assert.match(converted, /data-do="openBookOutput:D:\/Original Output\/A Book\.m4b"/);
  assert.match(besideSource, /data-do="openFolder:D:\/Source &amp; Audio"/);
});

test("library displays artwork while audio metadata is still pending", async () => {
  const context = appContext();
  vm.runInContext(
    readFileSync(join(__dirname, "../src/details.js"), "utf8"),
    context,
  );
  const result = await vm.runInContext(`
    (async () => {
      const book = newBook({ title: "Book", files: ["C:/Books/01.mp3"] }, 0);
      book.companions = [];
      books = [book];
      view = "library";
      const node = { dataset: { bookCover: "0" }, getAttribute: () => null };
      document.querySelectorAll = () => [node];
      document.querySelector = () => node;
      paint = () => {};
      const calls = [];
      invoke = (command) => {
        calls.push(command);
        if (command === "read_book_cover")
          return Promise.resolve({ image: "data:image/png;base64,YQ==", source: "embedded" });
        return new Promise(() => {});
      };
      const placeholder = cover(book);
      loadDisplayedBooks();
      await scheduleCoverRead(book);
      return JSON.stringify({
        calls, placeholder, artwork: node.outerHTML, inspected: inspected.has(book),
      });
    })()
  `, context);
  const { calls, placeholder, artwork, inspected } = JSON.parse(result);
  assert.deepEqual(calls, ["read_book_cover", "inspect_book"]);
  assert.match(placeholder, /art-pending/);
  assert.match(artwork, /<img .*src="data:image\/png;base64,YQ=="/);
  assert.equal(inspected, false);
});

test("library views show full audiobook duration and the editor counts source formats", () => {
  const context = appContext();
  const result = vm.runInContext(`
    (() => {
      cover = chapterOverview = () => "";
      globalThis.readErrors = new WeakMap();
      globalThis.bookFileLabel = globalThis.showDetails =
        globalThis.historyPanel = globalThis.companionList = () => "";
      const folder = "C:/input";
      const files = ["01.MP3", "02.mp3", "03.flac"].map((file) => folder + "/" + file);
      const book = newBook({ title: "Multipart book", folder, files }, 0);
      book.tags = { audioFiles: files.map((file, i) => ({
        file: file.toLowerCase(), duration: [3600, 1500, 100][i],
      })) };
      books = [book];
      editing = book;
      const cards = bookCollection(books);
      grid = false;
      const list = bookCollection(books);
      const mixed = editor();
      book.chapterEdits = { removed: [files[2]] };
      const edited = editor();
      const shortened = bookCollection(books);
      book.chapterEdits = {};
      book.tags.audioFiles[2].duration = null;
      const unavailable = bookCollection(books);

      editing = newBook({ title: "Embedded book", folder, files: [folder + "/book.m4b"] }, 1);
      editing.tags = { duration: 7200, chapterCount: 10 };
      const single = editor();
      const embedded = bookCollection([editing]);
      return { cards, list, mixed, edited, shortened, unavailable, single, embedded };
    })()
  `, context);
  assert.match(result.cards, /shelf-byline[\s\S]*datetime="PT5200S"[^>]*>1:26:40<\/time>/);
  assert.match(result.list, /<span>Duration<\/span>[\s\S]*datetime="PT5200S"[^>]*>1:26:40<\/time>/);
  assert.match(result.mixed, /data-source-summary[^>]*>2 MP3 files, 1 FLAC file<\/span>/);
  assert.match(result.edited, /data-source-summary[^>]*>2 MP3 files<\/span>/);
  assert.match(result.shortened, /datetime="PT5100S"[^>]*>1:25:00<\/time>/);
  assert.match(result.unavailable, /Audiobook duration unavailable/);
  assert.match(result.single, /data-source-summary[^>]*>1 M4B file<\/span>/);
  assert.match(result.embedded, /datetime="PT7200S"[^>]*>2:00:00<\/time>/);
});

test("queue dispatches books added while an automatic submission is in flight", async () => {
  const context = appContext();
  const batches = [];
  context.recordBatch = (batch) => batches.push(Array.from(batch, (job) => job.jobId));
  await vm.runInContext(`
    (async () => {
      let started, finish;
      const firstStarted = new Promise((resolve) => { started = resolve; });
      const firstSubmission = new Promise((resolve) => { finish = resolve; });
      invoke = async (command, args) => {
        if (command !== "enqueue_jobs") return;
        recordBatch(args.jobs);
        if (args.jobs[0].jobId === "first") {
          started();
          await firstSubmission;
        }
      };
      jobs.push({ id: "first", status: "Queued", request: {} });
      const dispatch = startQueue();
      await firstStarted;
      jobs.push({ id: "second", status: "Queued", request: {} });
      autoStartQueue();
      finish();
      await dispatch;
    })()
  `, context);
  assert.deepEqual(batches, [["first"], ["second"]]);
});

test("the queue displays run time and measured output stats after completion", () => {
  const context = appContext();
  const { running, finished, partial, failed, cancelled } = vm.runInContext(`
    (() => {
      const job = {
        id: "book",
        title: "Book",
        path: "C:/output/book.m4b",
        status: "Converting",
        progress: 50,
        request: {},
      };
      jobs.push(
        job,
        { ...job, id: "partial" },
        { ...job, id: "failed" },
        { ...job, id: "cancelled", status: "Queued" },
      );
      const running = queueJobRow(job);
      onJobUpdate({
        jobId: job.id,
        status: "Done",
        percent: 100,
        output: job.path,
        elapsedMs: 65000,
        outputStats: { sizeBytes: 67108864, bitrateBps: 64000, sampleRateHz: 22050 },
      });
      onJobUpdate({
        jobId: "partial",
        status: "Done",
        output: job.path,
        elapsedMs: 200,
        outputStats: { sizeBytes: 1024, bitrateBps: null, sampleRateHz: null },
      });
      onJobUpdate({ jobId: "failed", status: "Failed", elapsedMs: 250 });
      onJobUpdate({ jobId: "cancelled", status: "Cancelled" });
      return {
        running,
        finished: queueJobRow(job),
        partial: queueJobRow(jobs[1]),
        failed: queueJobRow(jobs[2]),
        cancelled: queueJobRow(jobs[3]),
      };
    })()
  `, context);
  assert.doesNotMatch(running, /queue-job-stats/);
  assert.match(finished, /Run time<\/dt><dd>0:01:05/);
  assert.match(finished, /Output size<\/dt><dd>64 MiB/);
  assert.match(finished, /Bitrate<\/dt><dd>64 kbps/);
  assert.ok(finished.includes(`Sample rate</dt><dd>${new Intl.NumberFormat().format(22050)} Hz`));
  assert.match(partial, /Output size<\/dt><dd>1 KiB/);
  assert.match(partial, /Bitrate<\/dt><dd>Unavailable/);
  assert.match(partial, /Sample rate<\/dt><dd>Unavailable/);
  assert.match(failed, /Run time<\/dt><dd>250 ms/);
  assert.doesNotMatch(failed, /Output size/);
  assert.doesNotMatch(cancelled, /queue-job-stats/);
});

test("Needs conversion finds books to retry across shelves and bulk review skips hidden and converted books", async () => {
  const context = appContext();
  const result = await vm.runInContext(`
    (async () => {
      prepareReview = async () => true;
      refresh = () => {};
      globalThis.readErrors = new WeakMap();
      globalThis.folderPicker = () => "";
      globalThis.bindFolderPicker = () => {};
      globalThis.bookFileLabel = () => "";
      scanOutputMetadata = async () => {};
      refreshCards = async () => {};
      cover = () => "";
      let reviewHtml, submit;
      modal = (_, html, save) => { reviewHtml = html; submit = save; };
      prefs.autoStartQueue = false;
      groups = [
        { name: "Fiction", destination: "D:/fiction", pattern: "{author}/{title}" },
        { name: "History", destination: "E:/history", pattern: "{title}/{title}", format: "MP3" },
      ];
      books = ["Novel", "Biography", "Essay", "Memoir", "Collection"].map((title, id) => {
        const book = newBook({ title, files: ["C:/input/" + title + ".mp3"], folder: "C:/input" }, id);
        book.group = id === 0 ? "Fiction" : "History";
        book.tags = { author: "Author" };
        return book;
      });
      activeId = "test-library";
      books[3].history = {};
      library.conversionCriteria = CONVERSION_CRITERIA[1];
      books[0].over = { destination: "D:/custom", pattern: "Custom - {title}" };
      jobs.push({ id: "cancelled", key: bookKey(books[2]), status: "Cancelled", request: {} });
      const disk = ["D:/fiction/Author/Novel.m4b", "E:/history/Biography/Biography.mp3"];
      const dispatched = [];
      let project;
      invoke = async (command, args) => {
        if (command === "configure_engine") return;
        if (command === "save_project") { project = args.project; return; }
        if (command === "enqueue_jobs") {
          dispatched.push(...args.jobs.map((job) => job.request.title));
          return;
        }
        const { paths } = args;
        const files = paths.filter((path) => disk.includes(path));
        return { files, occupied: files };
      };
      await refreshExisting();
      selected.add(4);
      await action("hide");
      useLibrary(activeId, project);
      await refreshExisting();
      const needsConversion = filteredBooks().map((book) => book.title);
      filter = "Ready";
      const ready = filteredBooks().map((book) => book.title);
      filter = "Cancelled";
      const cancelled = filteredBooks().map((book) => book.title);
      filter = "All statuses";
      const allBooks = results();
      filter = "Exists";
      const matches = filteredBooks().map((book) => book.title);
      await review(books, "review", "F:/alternate");
      submit({ destination: "F:/alternate" });
      const wasWaiting = queueView().includes("Start conversion");
      await startQueue();
      filter = "Hidden";
      const hidden = filteredBooks().map((book) => book.title);
      selected.add(4);
      await action("unhide");
      useLibrary(activeId, project);
      await refreshExisting();
      const restored = filteredBooks().map((book) => book.title);
      group = "Fiction";
      const fiction = filteredBooks().map((book) => book.title);
      return JSON.stringify({ allBooks, matches, reviewHtml, wasWaiting, dispatched,
        needsConversion, ready, cancelled, hidden, restored, fiction });
    })()
  `, context);
  const { allBooks, matches, reviewHtml, wasWaiting, dispatched,
    needsConversion, ready, cancelled, hidden, restored, fiction } = JSON.parse(result);
  assert.match(allBooks, /LAABS/);
  assert.doesNotMatch(allBooks, /Collection/);
  assert.equal((allBooks.match(/>Output exists</g) || []).length, 2);
  assert.deepEqual(matches, ["Novel", "Biography"]);
  assert.deepEqual(needsConversion, ["Essay"]);
  assert.deepEqual(ready, ["Essay"]);
  assert.deepEqual(cancelled, ["Essay"]);
  assert.deepEqual(hidden, ["Collection"]);
  assert.deepEqual(restored, ["Essay", "Collection"]);
  assert.deepEqual(fiction, []);
  assert.match(reviewHtml, /1 ready.*4 skipped/);
  assert.match(reviewHtml, /Output already exists/);
  assert.match(reviewHtml, /Hidden book/);
  assert.ok(wasWaiting);
  assert.deepEqual(dispatched, ["Essay"]);
});

test("Audiobookshelf matches use folder templates, preserve offline results, and skip bulk conversion", async () => {
  const context = appContext();
  const result = JSON.parse(await vm.runInContext(`
    (async () => {
      globalThis.readErrors = new WeakMap();
      globalThis.inspected = new WeakSet();
      globalThis.folderPicker = () => "";
      globalThis.bindFolderPicker = () => {};
      prepareReview = async () => true;
      refresh = () => {};
      const template = "{author}/{title}";
      const roots = ["Z:/Books", "Y:/Backups"].map((path) => ({ path, templates: [template] }));
      const titles = ["A Book [Unabridged]", "Duplicate", "Duplicate", "Old Book", "Missing Author"];
      const catalog = titles.map((title, id) => {
        const source = "C:/Source/Book" + id + ".mp3";
        const book = newBook({ source, title, files: [source], folder: "C:/Source" }, id);
        book.tags = { author: id === 4 ? "" : "Author" };
        return book;
      });
      const oldMatches = roots.map(({ path }) => ({
        root: audiobookshelfRootKey(path), source: audiobookshelfSource(catalog[3]),
        template, relative: "Author/Old Book", path: path + "/Author/Old Book",
      }));
      useLibrary("test", { root: "Test", groups: [], library: {}, books: catalog,
        audiobookshelf: { roots, matches: oldMatches } });
      let requested, opened, reviewHtml;
      modal = (_, html) => { reviewHtml = html; };
      invoke = async (command, args) => {
        if (command === "match_audiobookshelf_folders") {
          if (args.root.startsWith("Y:")) throw new Error("Offline");
          requested = args.paths;
          return { "Author/A Book [Unabridged]": "Z:/Books/Author/A Book [Unabridged]",
            "Author/Duplicate": "Z:/Books/Author/Duplicate" };
        }
        if (command === "match_audiobookshelf_subfolders") return {};
        if (command === "open_folder") opened = args.path;
        else if (command === "existing_outputs") return { files: [], occupied: [] };
      };
      const targeted = new Set(catalog.filter((book) => book.id !== 2).map(audiobookshelfSource));
      const scan = await scanAudiobookshelf(roots, targeted, catalog, () => true, () => {});
      const index = updatedAudiobookshelfIndex(roots, audiobookshelfIndex, scan);
      setAudiobookshelfIndex(JSON.parse(JSON.stringify(index)));
      const needed = catalog.map(needsConversion);
      await action("audiobookshelfFolders", "0");
      await review(catalog.slice(0, 2), "checked", "X:/Output");
      const bulk = reviewHtml;
      await review([catalog[0]], "singleReview", "X:/Output");
      const manual = reviewHtml;
      catalog[0].title = "Corrected title";
      const editedNeedsConversion = needsConversion(catalog[0]);
      setAudiobookshelfIndex(updatedAudiobookshelfIndex(roots.slice(0, 1), index));
      return JSON.stringify({ needed, requested, opened, bulk, manual, editedNeedsConversion,
        offline: scan.unreachable.length, ambiguous: scan.ambiguous.length,
        savedPaths: index.matches.map(({ path }) => path), removedRoot: needsConversion(catalog[3]) });
    })()
  `, context));
  assert.deepEqual(result.needed, [false, true, true, false, true]);
  assert.deepEqual(result.requested, ["Author/A Book", "Author/A Book [Unabridged]", "Author/Duplicate", "Author/Old Book"]);
  assert.deepEqual(result.savedPaths, ["Y:/Backups/Author/Old Book", "Z:/Books/Author/A Book [Unabridged]"]);
  assert.equal(result.opened, "Z:/Books/Author/A Book [Unabridged]");
  assert.equal(result.ambiguous, 1);
  assert.equal(result.offline, 1);
  assert.match(result.bulk, /On Audiobookshelf/);
  assert.match(result.manual, /1 ready/);
  assert.doesNotMatch(result.manual, /On Audiobookshelf/);
  assert.equal(result.editedNeedsConversion, true);
  assert.equal(result.removedRoot, true);
});

test("changing the destination makes previously converted books eligible without clearing their LAABS history", async () => {
  const context = appContext();
  const result = JSON.parse(await vm.runInContext(`
    (async () => {
      prepareReview = async () => true;
      refresh = () => {};
      refreshCards = async () => {};
      globalThis.readErrors = new WeakMap();
      globalThis.folderPicker = () => "";
      globalThis.bindFolderPicker = () => {};
      globalThis.bookFileLabel = () => "";
      cover = () => "";
      prefs.autoStartQueue = false;
      activeId = "nonfiction";
      library = { destination: "D:/test" };
      groups = [{ name: "Science" }];
      group = "Science";
      books = Array.from({ length: 7 }, (_, id) => {
        const book = newBook({ title: "Science " + id, files: ["C:/sources/" + id + ".mp3"], folder: "C:/sources" }, id);
        book.group = "Science";
        book.tags = { author: "Author" };
        book.history = { output: "D:/test/Author/Science " + id + ".m4b" };
        return book;
      });
      audiobookshelfFolders = (book) => book.id === 2 ? ["Z:/ABS/matching folder"] : [];
      let saved, html, submit;
      modal = (_, content, action) => { html = content; submit = action; };
      invoke = async (command, args) => {
        if (command === "save_project") { saved = args.project; return; }
        if (command !== "existing_outputs") return;
        const files = args.paths.filter((path) => path.startsWith("D:/test") || /Science [01]\\.m4b$/.test(path));
        const unavailable = args.paths.filter((path) => path.startsWith("Z:/ABS") && /Science 6\\.m4b$/.test(path));
        return { files, occupied: files, unavailable };
      };
      await refreshExisting();
      const initial = filteredBooks().map((book) => book.id);
      library.destination = "Z:/ABS";
      await refreshExisting();
      const pending = filteredBooks().map((book) => book.id);
      const badges = bookCollection(books);
      const unknown = libraryConversionBucket(books[6]);
      library.conversionCriteria = CONVERSION_CRITERIA[1];
      await saveLibrary();
      const historyMode = filteredBooks().map((book) => book.id);
      await review(books, "review");
      const legacyReview = html;
      useLibrary(activeId, saved);
      const restored = library.conversionCriteria;
      library.conversionCriteria = CONVERSION_CRITERIA[0];
      await refreshExisting();
      await review(books, "review");
      const destinationReview = html;
      submit({ destination: "" });
      return JSON.stringify({ initial, pending, badges, unknown, historyMode, restored, legacyReview, destinationReview,
        historyRetained: books.every((book) => book.history.output.startsWith("D:/test")),
        queued: jobs.map((job) => job.title) });
    })()
  `, context));
  assert.deepEqual(result.initial, []);
  assert.deepEqual(result.pending, [3, 4, 5]);
  assert.match(result.badges, /LAABS/);
  assert.match(result.badges, /Output missing/);
  assert.match(result.badges, /Output unavailable/);
  assert.equal(result.unknown, "unknown");
  assert.deepEqual(result.historyMode, []);
  assert.equal(result.restored, "Never converted and missing from destination");
  assert.match(result.legacyReview, /0 ready/);
  assert.match(result.destinationReview, /3 ready.*4 skipped/);
  assert.match(result.destinationReview, /Output destination could not be checked/);
  assert.deepEqual(result.queued, ["Science 3", "Science 4", "Science 5"]);
  assert.ok(result.historyRetained);
});

test("Audiobookshelf falls back to author subfolders and retains recursive matches after reload", async () => {
  const context = appContext();
  const result = JSON.parse(await vm.runInContext(`
    (async () => {
      globalThis.readErrors = new WeakMap();
      globalThis.inspected = new WeakSet();
      const catalog = ["Direct", "Nested", "Duplicate", "Duplicate", "Missing"].map((title, id) => {
        const source = "C:/Source/" + id + ".mp3";
        const book = newBook({ source, title, files: [source], folder: "C:/Source" }, id);
        book.tags = { author: id === 4 ? "" : "Author" };
        return book;
      });
      const roots = [{ path: "Z:/Books", templates: ["{author}/{title}", "{author}/{series}/{author} - {title}"] }];
      useLibrary("test", { root: "Test", groups: [], library: {}, books: catalog });
      let fallback;
      invoke = async (command, args) => {
        if (command === "match_audiobookshelf_folders") return { "Author/Direct": "Z:/Books/Author/Direct" };
        if (command === "match_audiobookshelf_subfolders") {
          fallback = args.paths;
          return {
            "Author/Author - Nested": ["Z:/Books/Author/Series 1/Volume 2/Author - Nested"],
            "Author/Duplicate": ["Z:/Books/Author/Series 2/Duplicate"],
          };
        }
      };
      const targeted = new Set(catalog.filter((book) => book.id !== 3).map(audiobookshelfSource));
      const scan = await scanAudiobookshelf(roots, targeted, catalog, () => true, () => {});
      const index = updatedAudiobookshelfIndex(roots, audiobookshelfIndex, scan);
      setAudiobookshelfIndex(JSON.parse(JSON.stringify(index)));
      const folders = catalog.map(audiobookshelfFolders);
      catalog[1].over.author = "Another Author";
      return JSON.stringify({ fallback, folders, ambiguous: scan.ambiguous.length,
        corrected: audiobookshelfFolders(catalog[1]), saved: index.matches });
    })()
  `, context));
  assert.deepEqual(result.fallback, ["Author/Nested", "Author/Author - Nested", "Author/Duplicate", "Author/Author - Duplicate"]);
  assert.deepEqual(result.folders, [["Z:/Books/Author/Direct"], ["Z:/Books/Author/Series 1/Volume 2/Author - Nested"], [], [], []]);
  assert.equal(result.saved.find((match) => match.recursive).template, "{author}/{series}/{author} - {title}");
  assert.equal(result.ambiguous, 1);
  assert.deepEqual(result.corrected, []);
});

test("Excluded books stay out of Needs conversion and get their own paginated section in All visible", () => {
  const context = appContext();
  const result = JSON.parse(vm.runInContext(`
    (() => {
      activeId = "test-library";
      globalThis.readErrors = new WeakMap();
      globalThis.bookFileLabel = () => "";
      cover = () => "";
      books = ["Converted book", ...Array.from({ length: 19 }, (_, i) => "Pending " + i),
        "Excluded book", "Hidden book"].map((title, id) => newBook({ title,
          files: ["C:/input/" + title + ".mp3"], folder: "C:/input" }, id));
      books[0].history = {};
      library.conversionCriteria = CONVERSION_CRITERIA[1];
      books[20].on = false;
      books[21].hidden = true;
      const needed = filteredBooks().map((book) => book.title);
      filter = "All statuses";
      prefs.libraryPageSize = 20;
      const first = results();
      page = 1;
      const second = results();
      filter = "Excluded";
      const excluded = filteredBooks().map((book) => book.title);
      books[20].on = true;
      filter = NEEDS_CONVERSION;
      const restored = filteredBooks().map((book) => book.title);
      return JSON.stringify({ needed, first, second, excluded, restored });
    })()
  `, context));
  assert.equal(result.needed.length, 19);
  assert.doesNotMatch(result.first, /Excluded book|Hidden book/);
  assert.match(result.second, /<h2>Excluded<\/h2>[\s\S]*Excluded book/);
  assert.doesNotMatch(result.second, /<h2>Converted<\/h2>|<h2>Needs conversion<\/h2>/);
  assert.deepEqual(result.excluded, ["Excluded book"]);
  assert.ok(result.restored.includes("Excluded book"));
});

test("All visible groups conversion results in separate grid and list sections by default", () => {
  const context = appContext();
  const result = vm.runInContext(`
    (() => {
      activeId = "test-library";
      filter = "All statuses";
      globalThis.readErrors = new WeakMap();
      globalThis.bookFileLabel = () => "";
      cover = () => "";
      books = ["First converted", ...Array.from({ length: 19 }, (_, i) => "Pending " + i),
        "Second converted"].map((title, id) => newBook({ title,
          files: ["C:/input/" + title + ".mp3"], folder: "C:/input" }, id));
      books[0].history = {};
      books[20].history = {};
      library.conversionCriteria = CONVERSION_CRITERIA[1];
      const firstPage = libraryView();
      page = 1;
      const secondPage = results();
      grid = false;
      const list = results();
      prefs.groupByConversion = false;
      const ungrouped = results();
      return JSON.stringify({ firstPage, secondPage, list, ungrouped });
    })()
  `, context);
  const { firstPage, secondPage, list, ungrouped } = JSON.parse(result);
  assert.match(firstPage, /id="groupByConversion" checked/);
  assert.match(firstPage, /<h2>Needs conversion<\/h2>[\s\S]*Pending 18[\s\S]*<\/section><section[^>]*><h2>Converted<\/h2>[\s\S]*First converted/);
  assert.doesNotMatch(firstPage, /Second converted/);
  assert.match(secondPage, /<h2>Converted<\/h2>[\s\S]*Second converted/);
  assert.doesNotMatch(secondPage, /<h2>Needs conversion<\/h2>/);
  assert.equal((list.match(/class="table"/g) || []).length, 2);
  assert.doesNotMatch(ungrouped, /class="conversion-bucket"/);
  assert.ok(ungrouped.indexOf("First converted") < ungrouped.indexOf("Pending 0"));
});

test("library sorts the full cached collection before pagination and keeps unknown values last", () => {
  const context = appContext();
  const result = JSON.parse(vm.runInContext(`
    (() => {
      activeId = "test-library";
      filter = "All statuses";
      prefs.groupByConversion = false;
      globalThis.readErrors = new WeakMap();
      globalThis.bookFileLabel = () => "";
      cover = () => "";
      invoke = () => { throw new Error("View must not read the filesystem"); };
      books = [
        ["Book 10", "Zoe", 100], ["Book 2", "Ada", 300], ["Book 1", "", null],
        ...Array.from({ length: 12 }, (_, index) => ["Other " + index, "Mary", 200]),
      ].map(([title, author, folderModifiedAt], id) => {
        const book = newBook({ title, folder: "C:/books/" + title,
          files: ["C:/books/" + title + "/01.mp3"], folderModifiedAt }, id);
        book.tags = { author };
        return book;
      });
      const orders = LIBRARY_SORTS.map((sort) => {
        prefs.librarySort = sort;
        return sortedLibraryBooks(books).map((book) => book.title);
      });
      prefs.librarySort = "Title (A-Z)";
      prefs.libraryPageSize = "10";
      const first = results();
      page = 1;
      const second = results();
      grid = false;
      const list = results();
      return JSON.stringify({ orders, first, second, list, ids: books.map((book) => book.id) });
    })()
  `, context));
  assert.deepEqual(result.orders[0].slice(0, 3), ["Book 1", "Book 2", "Book 10"]);
  assert.deepEqual(result.orders[1].slice(-3), ["Book 10", "Book 2", "Book 1"]);
  assert.equal(result.orders[2][0], "Book 2");
  assert.equal(result.orders[3][0], "Book 10");
  assert.equal(result.orders[2].at(-1), "Book 1");
  assert.equal(result.orders[3].at(-1), "Book 1");
  assert.equal(result.orders[4][0], "Book 2");
  assert.equal(result.orders[5][0], "Book 10");
  assert.equal(result.orders[4].at(-1), "Book 1");
  assert.equal(result.orders[5].at(-1), "Book 1");
  assert.match(result.first, /1-10 of 15/);
  assert.match(result.second, /11-15 of 15/);
  assert.match(result.list, /11-15 of 15/);
  assert.deepEqual(result.ids, Array.from({ length: 15 }, (_, id) => id));
});

test("saved folder dates backfill once and metadata indexing reuses cached books", async () => {
  const context = appContext();
  const result = JSON.parse(await vm.runInContext(`
    (async () => {
      activeId = "test-library";
      view = "library";
      books = ["One", "Two", "Three"].map((title, id) => newBook({ title,
        source: "C:/books/" + title, folder: id < 2 ? "C:/books/A" : "C:/books/B",
        files: ["C:/books/" + title + ".mp3"] }, id));
      for (const book of books) delete book.folderModifiedAt;
      const requests = [];
      invoke = async (command, args) => { requests.push([command, args]); return [300, 100]; };
      const migrated = await backfillFolderDates(books);
      const again = await backfillFolderDates(books);
      const fresh = planLibraryRefresh(books, books.map((book) => ({ ...book, folderModifiedAt: 400 })));
      books[0].metadataCached = true;
      books[0].tags = { author: "Cached" };
      const reads = [];
      globalThis.scheduleRead = async (book) => { reads.push(book.id); book.metadataCached = true; dirtyLibraryMetadata.add(book); };
      let saves = 0;
      saveLibrary = async () => { saves++; for (const book of books) dirtyLibraryMetadata.delete(book); };
      await scanOutputMetadata(books, existCheck);
      await scanOutputMetadata(books, existCheck);
      return JSON.stringify({ migrated, again, requests, dates: books.map((b) => b.folderModifiedAt),
        refreshed: fresh.next.map((b) => b.folderModifiedAt), changed: fresh.changed, reads, saves });
    })()
  `, context));
  assert.equal(result.migrated, true);
  assert.equal(result.again, false);
  assert.deepEqual(result.requests, [["folder_modified_dates", { folders: ["C:/books/A", "C:/books/B"] }]]);
  assert.deepEqual(result.dates, [300, 300, 100]);
  assert.deepEqual(result.refreshed, [400, 400, 400]);
  assert.equal(result.changed, 3);
  assert.deepEqual(result.reads, [1, 2]);
  assert.equal(result.saves, 1);
});

test("opening saved libraries rescans, preserves edits and covers, and keeps offline books", async () => {
  const context = appContext();
  vm.runInContext(readFileSync(join(__dirname, "../src/details.js"), "utf8"), context);
  const result = JSON.parse(await vm.runInContext(`
    (async () => {
      window.scrollTo = () => {};
      const row = (title) => ({ title, source: "C:/books/" + title,
        folder: "C:/books/" + title, files: ["C:/books/" + title + "/01.mp3"],
        folderModifiedAt: 100, companions: [], history: null });
      const original = newBook(row("Existing"), 0);
      Object.assign(original, { title: "Edited title", editedTitle: true, hidden: true,
        metadataCached: true, tags: { audioFiles: [], author: "Cached author" },
        coverPath: "C:/covers/edited.jpg" });
      const missing = newBook(row("Missing"), 1);
      let saved = { version: 3, source: "C:/books", root: "Books",
        books: [original, missing], groups: [], library: {} };
      thumbnails.set(original, "original-image");
      coverSources.set(original, "embedded");
      customArt.set(original, "custom-image");
      let scans = 0;
      let saves = 0;
      let unavailable = false;
      let notice = "";
      notify = (value) => { notice = value; };
      invoke = async (command) => {
        if (command === "load_project") return structuredClone(saved);
        if (command === "load_audiobookshelf_index") return null;
        if (command === "scan_library") {
          scans++;
          if (unavailable) throw new Error("Offline");
          return [row("New"), row("Existing")];
        }
        throw new Error("Unexpected command: " + command);
      };
      markLast = refreshExisting = async () => {};
      refresh = () => {};
      saveLibrary = async () => { saves++; saved.books = structuredClone(books); };
      await openSaved("library-id");
      const existingBook = books.find((book) => book.key === original.key);
      const first = { titles: books.map((book) => book.title), ids: books.map((book) => book.id),
        image: thumbnails.get(existingBook), custom: customArt.get(existingBook),
        source: coverSources.get(existingBook), metadata: existingBook.metadataCached,
        hidden: existingBook.hidden, notice, freshCover: thumbnails.has(books[0]) };
      view = "home";
      await action("library");
      unavailable = true;
      view = "home";
      await openSaved("library-id");
      return JSON.stringify({ first, scans, saves, offline: books.map((book) => book.title), notice });
    })()
  `, context));
  assert.deepEqual(result.first.titles, ["New", "Edited title", "Missing"]);
  assert.deepEqual(result.first.ids, [0, 1, 2]);
  assert.equal(result.first.image, "original-image");
  assert.equal(result.first.custom, "custom-image");
  assert.equal(result.first.source, "embedded");
  assert.equal(result.first.metadata, true);
  assert.equal(result.first.hidden, true);
  assert.equal(result.first.freshCover, false);
  assert.match(result.first.notice, /review removals/);
  assert.equal(result.scans, 3);
  assert.equal(result.saves, 1);
  assert.deepEqual(result.offline, result.first.titles);
  assert.match(result.notice, /unavailable/);
});

test("title cleanup saves app, library and bookshelf defaults and recognizes legacy outputs", async () => {
  const context = appContext();
  const result = await vm.runInContext(`
    (async () => {
      const controls = { value: "", checked: false, addEventListener() {} };
      const form = {
        dataset: {}, elements: new Proxy({}, { get: () => controls }),
        querySelectorAll: () => [], querySelector: () => null,
      };
      panel.querySelector = (selector) => ({ form, "[name=source]": controls })[selector];
      folderPicker = () => "";
      bindFolderPicker = applyTheme = () => {};
      readFolders = () => [];
      bindNamingField = () => () => {};
      syncEngineConfig = checkMediaToolsWarning = refreshExisting = async () => {};
      updatePreferences = async (next) => { prefs = next; };
      saveLibrary = async () => {};
      let html, save;
      modal = (_, body, submit) => { html = body; save = submit; };

      activeId = "library";
      const book = newBook({ title: "A/B [Unabridged]: Subtitle", files: ["D:/Book.mp3"] }, 0);
      Object.assign(prefs, { destination: "D:/Output", pattern: "{title}" });
      const currentPath = output(book);
      const oldPath = "D:/Output/A_B [Unabridged]_ Subtitle.m4b";
      existing.add(pathKey(oldPath));
      const detected = existingOutput(book, true);
      settingsForm("app");
      const appHtml = html;
      settingsForm("defaults");
      const libraryHtml = html;
      const enabled = Object.fromEntries(titleCleanupKeys.map((key) => [key, "on"]));
      settingsForm("app");
      await save({ ...enabled, destination: "D:/Output", pattern: "{title}", removeTitleSubtitle: "" });
      const appPath = output(book);
      settingsForm("defaults");
      const inheritedHtml = html;
      await save({ ...enabled, removeAbridgedLabels: "" });
      const libraryPath = output(book);
      settingsForm("defaults");
      const librarySavedHtml = html;
      const shelf = { name: "Science" };
      groups = [shelf];
      book.group = shelf.name;
      settingsForm("defaults", null, shelf);
      const shelfInheritedHtml = html;
      await save({ ...enabled, removeTitleSubtitle: "" });
      const shelfPath = output(book);
      const shelfOverrides = Object.fromEntries(titleCleanupKeys.filter(key => Object.hasOwn(shelf, key)).map(key => [key, shelf[key]]));
      book.group = "Unassigned";
      const otherShelfPath = output(book);
      book.group = shelf.name;
      settingsForm("group", null, shelf);
      const shelfSavedHtml = html;
      await save({ ...enabled, removeAbridgedLabels: "" });
      const resetShelfPath = output(book);
      const clearedShelfOverrides = titleCleanupKeys.every(key => !Object.hasOwn(shelf, key));
      return { currentPath, detected, appHtml, libraryHtml, inheritedHtml,
        librarySavedHtml, appPath, libraryPath, shelfInheritedHtml, shelfSavedHtml,
        shelfPath, shelfOverrides, otherShelfPath, resetShelfPath, clearedShelfOverrides };
    })()
  `, context);
  assert.equal(result.currentPath, "D:/Output/AB.m4b");
  assert.equal(result.detected, "D:/Output/A_B [Unabridged]_ Subtitle.m4b");
  for (const html of [result.appHtml, result.libraryHtml]) {
    assert.match(html, /<legend>Title cleanup<\/legend>/);
    for (const name of ["removeInvalidTitleCharacters", "removeAbridgedLabels", "removeTitleSubtitle", "limitTitleLength"])
      assert.ok(html.includes(`name="${name}" checked`));
  }
  assert.doesNotMatch(result.inheritedHtml, /name="removeTitleSubtitle" checked/);
  assert.equal(result.appPath, "D:/Output/AB Subtitle.m4b");
  assert.match(result.librarySavedHtml, /name="removeTitleSubtitle" checked/);
  assert.doesNotMatch(result.librarySavedHtml, /name="removeAbridgedLabels" checked/);
  assert.equal(result.libraryPath, "D:/Output/AB [Unabridged].m4b");
  assert.match(result.shelfInheritedHtml, /<legend>Title cleanup<\/legend>/);
  assert.doesNotMatch(result.shelfInheritedHtml, /name="removeAbridgedLabels" checked/);
  assert.match(result.shelfInheritedHtml, /name="removeTitleSubtitle" checked/);
  assert.match(result.shelfSavedHtml, /name="removeAbridgedLabels" checked/);
  assert.doesNotMatch(result.shelfSavedHtml, /name="removeTitleSubtitle" checked/);
  assert.deepEqual({ ...result.shelfOverrides }, { removeAbridgedLabels: true, removeTitleSubtitle: false });
  assert.equal(result.shelfPath, "D:/Output/AB Subtitle.m4b");
  assert.equal(result.otherShelfPath, result.libraryPath);
  assert.equal(result.resetShelfPath, result.libraryPath);
  assert.equal(result.clearedShelfOverrides, true);
});

test("Book Details prefills inherited text and saves edited metadata and naming", async () => {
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
      let heading, html, save;
      modal = (title, body, submit) => { heading = title; html = body; save = submit; };
      const book = newBook({ title: "Sample", files: ["D:/Sample.mp3"] }, -1);
      book.tags = { author: "Source Author", genre: "Fiction; Horror" };
      Object.assign(prefs, { destination: "D:/Output", pattern: "{author}/{title}" });
      settingsForm("book", book);
      const initialHtml = html;
      const data = {
        title: "Sample", narrator: "", year: "", author: "Source Author",
        genre: "Fiction; Horror", pattern: "{author}/{title}",
      };
      await save(data);
      const stillInherited = Object.keys(book.over).length === 0;
      const description = "First line\\nSecond <line>";
      await save({ ...data, author: "Edited Author", genre: "Horror; Suspense",
        pattern: "{author} - {title}", description });
      const edited = settings(book).genre;
      const path = output(book);
      settingsForm("book", book);
      const editedHtml = html;
      let emptyTemplateError;
      try {
        await save({ ...data, pattern: "" });
      } catch (error) {
        emptyTemplateError = error.message;
      }
      await save({ ...data, author: "", genre: "" });
      settingsForm("book", book);
      return JSON.stringify({ heading, initialHtml, stillInherited, edited, path, editedHtml,
        emptyTemplateError, clearedPath: output(book), clearedHtml: html });
    })()
  `, context);
  const { heading, initialHtml, stillInherited, edited, path, editedHtml,
    emptyTemplateError, clearedPath, clearedHtml } = JSON.parse(result);
  assert.equal(heading, "Book Details");
  assert.match(initialHtml, /name="author" value="Source Author"/);
  assert.match(initialHtml, /name="genre" value="Fiction; Horror"/);
  assert.match(initialHtml, /name="pattern" value="\{author\}\/\{title\}"/);
  assert.match(initialHtml, /title="Available tokens"><svg/);
  assert.ok(stillInherited);
  assert.equal(edited, "Horror; Suspense");
  assert.equal(path, "D:/Output/Edited Author - Sample.m4b");
  assert.match(editedHtml, /name="pattern" value="\{author\} - \{title\}"/);
  assert.match(editedHtml, /<textarea[^>]*>\nFirst line\nSecond &lt;line&gt;<\/textarea>/);
  assert.equal(emptyTemplateError, "Enter a naming template.");
  assert.equal(clearedPath, "D:/Output/Sample.m4b");
  assert.match(clearedHtml, /name="author" value=""/);
  assert.match(clearedHtml, /name="genre" value=""/);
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

test("regroupFolder splits a multi-file folder into tagged cards and reverts back to one book", async () => {
  const context = appContext();
  const result = JSON.parse(await vm.runInContext(`
    (async () => {
      const folder = "L:\\\\Fiction\\\\Best Mysteries 2026";
      const merged = newBook({
        title: "Best Mysteries 2026",
        source: folder,
        folder,
        files: [folder + "\\\\A.m4b", folder + "\\\\B.m4b"],
        grouping: { kind: "flat", splitCount: 2, overridden: false },
      }, 0);
      merged.group = "Thrillers";
      useLibrary("lib-1", { root: "Fiction", source: "L:\\\\Fiction", books: [merged], groups: [{ name: "Thrillers" }], library: {} });
      globalThis.readErrors = new WeakMap();
      globalThis.cover = () => "";
      globalThis.bookFileLabel = () => "";
      refresh = () => {};
      refreshExisting = async () => {};
      let saves = 0;
      saveLibrary = async () => { saves++; };
      let notice = "";
      notify = (msg) => { notice = msg; };

      const beforeHtml = bookCollection(books);
      invoke = async (command, args) => {
        if (command === "regroup_folder" && args.mode === "separate") {
          return [
            { title: "A", source: folder + "\\\\A.m4b", folder, files: [folder + "\\\\A.m4b"], parentFolder: folder, parentFolderName: "Best Mysteries 2026", parentCount: 2 },
            { title: "B", source: folder + "\\\\B.m4b", folder, files: [folder + "\\\\B.m4b"], parentFolder: folder, parentFolderName: "Best Mysteries 2026", parentCount: 2 },
          ];
        }
        if (command === "regroup_folder" && args.mode === "one") {
          return [
            { title: "Best Mysteries 2026", source: folder, folder, files: [folder + "\\\\A.m4b", folder + "\\\\B.m4b"], grouping: { kind: "flat", splitCount: 2, overridden: true } },
          ];
        }
        throw new Error("Unexpected command: " + command);
      };

      await regroupFolder(0, "separate");
      const splitTitles = books.map((b) => b.title);
      const splitGroups = books.map((b) => b.group);
      const splitHtml = bookCollection(books);
      const splitOverride = library.folderGrouping[normalizeFolderGroupingKey(folder)];

      // Active job blocks reverting
      jobs.push({ key: bookKey(books[0]), status: "Converting" });
      await regroupFolder(0, "one");
      const blockedCount = books.length;
      const blockedNotice = notice;
      jobs.length = 0;

      // Once idle, reverting collapses back to one book
      await regroupFolder(1, "one");
      const mergedTitles = books.map((b) => b.title);
      const mergedOverride = library.folderGrouping[normalizeFolderGroupingKey(folder)];

      return JSON.stringify({
        beforeHasChip: beforeHtml.includes("grouping-trigger") && beforeHtml.includes("2 files"),
        splitTitles,
        splitGroups,
        splitHasPill: splitHtml.includes("collection-pill") && splitHtml.includes("Best Mysteries 2026"),
        splitOverride,
        blockedCount,
        blockedNotice,
        mergedTitles,
        mergedOverride,
        saves,
      });
    })()
  `, context));

  assert.equal(result.beforeHasChip, true);
  assert.deepEqual(result.splitTitles, ["A", "B"]);
  assert.deepEqual(result.splitGroups, ["Thrillers", "Thrillers"]);
  assert.equal(result.splitHasPill, true);
  assert.equal(result.splitOverride, "separate");
  assert.equal(result.blockedCount, 2);
  assert.match(result.blockedNotice, /Wait for active or queued conversions/);
  assert.deepEqual(result.mergedTitles, ["Best Mysteries 2026"]);
  assert.equal(result.mergedOverride, "one");
  assert.equal(result.saves, 2);
});
