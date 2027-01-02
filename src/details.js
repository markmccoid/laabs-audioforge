// Keep decoded artwork out of project snapshots, with bounded caches that
// survive reopening a library (which creates new JS book objects).
function artworkCache(keyFor, limit) {
  const entries = new Map();
  return {
    has: (book) => entries.has(keyFor(book)),
    get(book) {
      const key = keyFor(book);
      if (!entries.has(key)) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(book, value) {
      const key = keyFor(book);
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > limit) entries.delete(entries.keys().next().value);
    },
    delete: (book) => entries.delete(keyFor(book)),
  };
}
const originalArtworkKey = (book) => JSON.stringify([
  pathKey(book.source || book.folder || ""),
  book.files.map(pathKey),
  [...removedChapterFiles(book)].sort(),
]);
const thumbnails = artworkCache(originalArtworkKey, 256);
const coverSources = artworkCache(originalArtworkKey, 2048);
const coverDims = artworkCache(originalArtworkKey, 2048);
const coverReads = new WeakMap();
let activeCoverReads = 0;
const inspections = new WeakMap();
const readErrors = new WeakMap();
const inspected = new WeakSet();
const readQueue = [];
let activeReads = 0;
let refreshTimer;

function scheduleRead(book, priority = false) {
  if (readErrors.has(book) || inspected.has(book))
    return Promise.resolve();
  if (!priority && book.metadataCached && book.tags && Array.isArray(book.companions))
    return Promise.resolve();
  if (inspections.has(book)) {
    if (priority) {
      const index = readQueue.findIndex((entry) => entry.book === book);
      if (index > 0) readQueue.unshift(...readQueue.splice(index, 1));
    }
    return inspections.get(book);
  }
  const pending = new Promise((resolve) => {
    const entry = { book, resolve };
    if (priority) readQueue.unshift(entry);
    else readQueue.push(entry);
  });
  inspections.set(book, pending);
  runReads();
  return pending;
}

function runReads() {
  while (activeReads < 3 && readQueue.length) {
    const { book, resolve } = readQueue.shift();
    activeReads++;
    inspectSource(book)
      .catch((error) => readErrors.set(book, errorMessage(error)))
      .finally(() => {
        activeReads--;
        inspections.delete(book);
        resolve();
        runReads();
        if (book === current() && view === "book") render();
        else if (view === "library" && books[book.id] === book) {
          // Throttle rendering so long scans show progress while other books load.
          if (!refreshTimer)
            refreshTimer = setTimeout(() => {
              refreshTimer = null;
              if (view === "library") refresh();
            }, 160);
        }
      });
  }
}

function loadDisplayedBooks() {
  runCoverReads();
  for (const node of document.querySelectorAll("[data-book-cover]")) {
    const book = displayedCoverBook(node);
    if (book) scheduleRead(book, view === "book");
  }
}

function displayedCoverBook(node) {
  return view === "book" ? current() : books[Number(node.dataset.bookCover)];
}

function runCoverReads() {
  if (activeCoverReads >= 4) return;
  // DOM order starts with the top of the current page. Recheck it when
  // a slot frees up so changing pages doesn't queue artwork we no longer need.
  for (const node of document.querySelectorAll("[data-book-cover]")) {
    const book = displayedCoverBook(node);
    if (book) scheduleCoverRead(book);
    if (activeCoverReads >= 4) break;
  }
}

function scheduleCoverRead(book) {
  if (coverReads.has(book)) return coverReads.get(book);
  const needsOriginal =
    coverSources.get(book) !== null && !thumbnails.has(book);
  const path = book.coverPath;
  const needsCustom = path && !customArt.has(book);
  if (!needsOriginal && !needsCustom) return;
  activeCoverReads++;
  const pending = readBookCover(book, path, needsOriginal, needsCustom, () => {
    return coverReads.get(book) === pending;
  }).finally(() => {
    if (coverReads.get(book) === pending) coverReads.delete(book);
    activeCoverReads--;
    runCoverReads();
  });
  coverReads.set(book, pending);
  return pending;
}

async function readBookCover(book, path, needsOriginal, needsCustom, isCurrent) {
  if (needsCustom) {
    const result = await readArtwork("preview_cover", { path });
    if (!isCurrent()) return;
    const image = typeof result === "string" ? result : result?.image ?? null;
    const dims =
      result && typeof result === "object" && result.width && result.height
        ? { width: result.width, height: result.height }
        : null;
    if (book.coverPath === path) {
      customArt.set(book, image);
      customArtDims.set(book, dims);
      updateDisplayedCover(book);
    }
  }
  if (!needsOriginal) return;
  const removed = removedChapterFiles(book);
  const files = book.files.filter((file) => !removed.has(pathKey(file)));
  const artwork = await readArtwork("read_book_cover", { files });
  if (!isCurrent()) return;
  coverSources.set(book, artwork?.source ?? null);
  coverDims.set(
    book,
    artwork?.width && artwork?.height
      ? { width: artwork.width, height: artwork.height }
      : null,
  );
  if (artwork) thumbnails.set(book, artwork.image);
  if (view === "book" && current() === book && book.tags && artwork) render();
  else updateDisplayedCover(book);
}

async function readArtwork(command, args) {
  try {
    return await invoke(command, args);
  } catch {
    return null;
  }
}

function invalidateArtwork(book) {
  coverReads.delete(book);
  coverSources.delete(book);
  coverDims.delete(book);
  thumbnails.delete(book);
  customArt.delete(book);
  customArtDims.delete(book);
}

function coverDimensions(book) {
  return book.coverPath ? customArtDims.get(book) : coverDims.get(book);
}

function formatCoverDimensions(dims) {
  if (!dims?.width || !dims?.height) return "";
  const text = `${dims.width} × ${dims.height} px`;
  const lowRes = Math.min(dims.width, dims.height) < 1000;
  return `<span class="cover-dims">${escapeText(text)}${lowRes ? ' <span class="cover-low-res" title="Covers under 1000 px may look blurry in audiobook players">Low res</span>' : ""}</span>`;
}

function updateDisplayedCover(book) {
  const node = document.querySelector(`[data-book-cover="${book.id}"]`);
  if (!node || displayedCoverBook(node) !== book) return;
  // Leave a displayed custom image in place when the original finishes loading.
  const image = customArt.get(book) || thumbnails.get(book);
  if (image && node.getAttribute("src") === image) return;
  node.outerHTML = cover(book);
  paint();
}

async function inspectSource(book) {
  if (!Array.isArray(book.companions)) {
    Object.assign(
      book,
      await invoke("book_extras", {
        files: book.files,
        folder: book.folderSource ? book.folder : null,
      }),
    );
  }
  const removed = removedChapterFiles(book);
  const files = book.files.filter((file) => !removed.has(pathKey(file)));
  const tags = await invoke("inspect_book", { files });
  if (!book.editedTitle)
    book.title = tags.title || book.originalTitle || book.title;
  book.tags = tags;
  book.metadataCached = true;
  dirtyLibraryMetadata.add(book);
  if (book.files.length === 1) {
    const detected = tags.chapterCount ? "Embedded" : "One per file";
    if (!book.chapterSourceChosen && book.chapter === book.detected)
      book.chapter = detected;
    book.detected = detected;
  }
  inspected.add(book);
  await refreshBookOutputs(book).catch(() => {});
}

function showDetails(book) {
  const tags = book.tags;
  const seriesTitle = book.seriesTitle ?? tags?.seriesTitle ?? "";
  const seriesPart = book.seriesPart ?? tags?.seriesPart ?? "";
  const publisher = book.publisher ?? tags?.publisher ?? "";
  const asin = book.asin ?? tags?.asin ?? "";
  const isbn = book.isbn ?? tags?.isbn ?? "";
  const description = book.description ?? tags?.description ?? "";
  const bookTags = String(book.bookTags ?? "").trim();
  const identifiers = [
    asin ? `ASIN ${asin}` : "",
    isbn ? `ISBN ${isbn}` : "",
  ].filter(Boolean);
  const metadata = [
    seriesTitle || seriesPart
      ? '<p class="book-metadata"><small>SERIES</small>' +
        escapeText(
          [seriesTitle, seriesPart ? `#${seriesPart}` : ""].filter(Boolean).join(" "),
        ) +
        "</p>"
      : "",
    bookTags
      ? '<p class="book-metadata"><small>TAGS</small>' +
        escapeText(bookTags) +
        "</p>"
      : "",
    publisher || identifiers.length
      ? '<p class="book-metadata"><small>EDITION</small>' +
        escapeText([publisher, ...identifiers].filter(Boolean).join(" · ")) +
        "</p>"
      : "",
    description
      ? '<p class="book-description">' + escapeText(description) + "</p>"
      : "",
  ].join("");
  if (readErrors.has(book))
    return (
      '<p class="form-error">' +
      escapeText(readErrors.get(book)) +
      "</p>" +
      button("retry:" + book.id, "Retry") +
      metadata
    );
  if (!tags) return metadata + "<p>Reading audio tags…</p>";
  const duration = Math.round(tags.duration / 60);
  const facts = [
    duration ? Math.floor(duration / 60) + "h " + (duration % 60) + "m" : "",
    book.year ?? tags.year,
    tags.chapterCount ? count(tags.chapterCount, "embedded chapter") : "",
    book.coverPath
      ? "Custom cover"
      : coverSources.get(book) === "embedded"
        ? "Embedded artwork"
        : coverSources.get(book) === "folder"
          ? "Folder artwork"
          : "",
  ];
  return (
    "<p>" +
    escapeText(facts.filter(Boolean).join(" · ")) +
    "</p>" +
    ((book.narrator ?? tags.narrator)
      ? "<p>Read by " + escapeText(book.narrator ?? tags.narrator) + "</p>"
      : "") +
    metadata
  );
}

function companionList(book) {
  if (!book.companions?.length) return "";
  return (
    '<section class="documents"><h3>Companion files</h3>' +
    book.companions
      .map(
        (file) =>
          '<div class="track"><small>' +
          escapeText(file.split(".").pop().toUpperCase()) +
          '</small><span title="' +
          escapeText(file) +
          '">' +
          escapeText(relativePath(file, book.folder)) +
          "</span></div>",
      )
      .join("") +
    "</section>"
  );
}

function historyPanel(book) {
  const history = book.history;
  if (!history) return "";
  return (
    '<section class="history"><h3>Converted with LAABS</h3><p>' +
    escapeText(
      [
        new Date(history.convertedAt).toLocaleDateString(),
        history.format?.toUpperCase(),
        history.title,
        history.author,
      ]
        .filter(Boolean)
        .join(" · "),
    ) +
    "</p><p>Bulk conversion skips this book. Review it individually to convert it again.</p>" +
    button("clearMarker:" + book.id, "Clear LAABS badge") +
    "</section>"
  );
}

// Prepare only eligible sources before taking a queue snapshot. Closing the
// dialog stops scheduling more probes and leaves ongoing reads useful.
async function prepareReview(session) {
  const pending = session.list.filter(
    (b) =>
      !b.hidden &&
      b.on &&
      !(session.mode === "review" && groupOf(b)?.disabled) &&
      !(b.history && session.mode !== "singleReview") &&
      !(session.mode !== "singleReview" && audiobookshelfFolders(b).length) &&
      !inspected.has(b),
  );
  if (!pending.length) return true;
  modal("Reading book details", '<p id="readCount"></p>');
  const counter = panel.querySelector("#readCount");
  let done = 0;
  counter.textContent = "Checking " + count(pending.length, "book") + "…";
  const active = () =>
    reviewing === session && panel.open && counter.isConnected;
  const worker = async () => {
    while (active() && pending.length) {
      const book = pending.shift();
      await scheduleRead(book, true);
      done++;
      counter.textContent = done + " checked · " + pending.length + " waiting";
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (!active()) return false;
  panel.close();
  return true;
}

const customArt = artworkCache((book) => pathKey(book.coverPath || ""), 256);
const customArtDims = artworkCache((book) => pathKey(book.coverPath || ""), 256);

function bookFileLabel(book) {
  const files = book.companions || [];
  const total = files.length;
  const detail = files.map(basename).join("\n") || "No companion files";
  return `<span class="book-files" title="${escapeText(detail)}" aria-label="${count(total, "companion file")}">${icon("book")} ${total}</span>`;
}

function bookArtFields(book) {
  const src = customArt.get(book) || thumbnails.get(book);
  return (
    `<section class="cover-field">
    <img alt="Output cover" ${src ? 'src="' + src + '"' : "hidden"}>
    <div><small>OUTPUT COVER</small>
    <input type="hidden" name="coverPath" value="${escapeText(book.coverPath)}">
    <p class="cover-name"></p>
    <div class="actions"><button type="button" class="replace-art">Choose image…</button><button type="button" class="restore-art">Restore original</button></div>
    </div></section>`
  );
}

function bindBookArt(form, book) {
  const input = form.elements.coverPath;
  const image = form.querySelector(".cover-field img");
  const choose = form.querySelector(".replace-art");
  const restore = form.querySelector(".restore-art");
  function preview(path, src, dims = null) {
    input.value = path;
    restore.hidden = !path;
    image.hidden = !src;
    if (src) image.src = src;
    else image.removeAttribute("src");
    const label = form.querySelector(".cover-name");
    const baseText = path
      ? basename(path)
      : coverSources.get(book)
        ? "Original artwork"
        : "No original artwork";
    label.innerHTML =
      escapeText(baseText) + (dims ? " " + formatCoverDimensions(dims) : "");
    label.title = path;
    form.dataset.coverDims = dims ? JSON.stringify(dims) : "";
  }
  preview(
    input.value,
    customArt.get(book) || thumbnails.get(book),
    coverDimensions(book),
  );
  restore.onclick = () => {
    showFormError("");
    preview("", thumbnails.get(book), coverDims.get(book));
  };
  choose.onclick = () =>
    openCoverPicker(book, {
      path: input.value,
      image: image.hidden ? "" : image.src,
      dims: form.dataset.coverDims ? JSON.parse(form.dataset.coverDims) : null,
      query: [
        form.elements.title.value,
        form.elements.author.value.trim(),
      ]
        .filter(Boolean)
        .join(" "),
      apply: preview,
    });
}

function applyBookArt(form, book, data) {
  if (book.companions?.length) book.copyFiles = Boolean(data.copyFiles);
  if ((book.coverPath || "") === data.coverPath) return;
  book.coverPath = data.coverPath;
  if (book.coverPath) {
    customArt.set(book, form.querySelector(".cover-field img").src);
    customArtDims.set(
      book,
      form.dataset.coverDims ? JSON.parse(form.dataset.coverDims) : null,
    );
  } else {
    customArt.delete(book);
    customArtDims.delete(book);
  }
  if (inspected.has(book)) readErrors.delete(book);
}
