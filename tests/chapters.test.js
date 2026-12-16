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
  load("app.js");
  load("chapters.js");
  load("folders.js");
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
      const book = newBook({ title: "Sample", files, folder: "D:/Sources" }, -1);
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
  assert.match(result.mixed, /<h2>2 MP3 files, 1 FLAC file<\/h2>/);
  assert.match(result.edited, /<h2>2 MP3 files<\/h2>/);
  assert.match(result.shortened, /datetime="PT5100S"[^>]*>1:25:00<\/time>/);
  assert.match(result.unavailable, /Audiobook duration unavailable/);
  assert.match(result.single, /<h2>1 M4B file<\/h2>/);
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
