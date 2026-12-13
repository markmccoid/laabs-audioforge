// Keep decoded artwork out of project snapshots. Visible books get priority.
const thumbnails = new Map();
const inspections = new WeakMap();
const readErrors = new WeakMap();
const inspected = new WeakSet();
const readQueue = [];
let activeReads = 0;
let refreshTimer;

function scheduleRead(book, priority = false) {
  if (
    readErrors.has(book) ||
    (inspected.has(book) && (!book.tags?.coverSource || thumbnails.has(book)))
  )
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
  const { cover, ...tags } = await invoke("inspect_book", { files });
  if (cover) {
    if (thumbnails.size >= 80)
      thumbnails.delete(thumbnails.keys().next().value);
    thumbnails.set(book, cover);
  }
  if (!book.editedTitle)
    book.title = tags.title || book.originalTitle || book.title;
  book.tags = tags;
  if (book.files.length === 1) {
    const detected = tags.chapterCount ? "Embedded" : "One per file";
    if (!book.chapterSourceChosen && book.chapter === book.detected)
      book.chapter = detected;
    book.detected = detected;
  }
  inspected.add(book);
  if (book.coverPath && !customArt.has(book)) {
    const image = await invoke("preview_cover", { path: book.coverPath });
    customArt.set(book, image);
  }
  const destination = output(book);
  if (destination && books[book.id] === book) {
    const key = pathKey(destination);
    try {
      const found = await findExisting([destination]);
      if (output(book) === destination) {
        if (found.has(key)) existing.add(key);
        else existing.delete(key);
      }
    } catch {
      // Review rechecks destinations and reports inaccessible drives.
    }
  }
}

function showDetails(book) {
  const tags = book.tags;
  const metadata = [
    book.seriesTitle || book.seriesPart
      ? "<p class=\"book-metadata\"><small>SERIES</small>" +
        escapeText(
          [book.seriesTitle, book.seriesPart].filter(Boolean).join(" · "),
        ) +
        "</p>"
      : "",
    book.description
      ? "<p class=\"book-description\">" + escapeText(book.description) + "</p>"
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
      : tags.coverSource === "embedded"
        ? "Embedded artwork"
        : tags.coverSource === "folder"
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
    "</p><small>RECORDED OUTPUT</small><p>" +
    escapeText(history.outputPath) +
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
      b.on &&
      !(session.mode === "review" && groupOf(b)?.disabled) &&
      !(b.history && session.mode !== "singleReview") &&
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
      await scheduleRead(book);
      done++;
      counter.textContent = done + " checked · " + pending.length + " waiting";
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (!active()) return false;
  panel.close();
  return true;
}

const customArt = new WeakMap();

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
    </div></section>` +
    (book.companions?.length
      ? check(
          "copyFiles",
          "Copy " +
            count(book.companions.length, "companion file") +
            " with this book",
          book.copyFiles !== false,
        )
      : "")
  );
}

function bindBookArt(form, book) {
  const input = form.elements.coverPath;
  const image = form.querySelector(".cover-field img");
  const choose = form.querySelector(".replace-art");
  const restore = form.querySelector(".restore-art");
  function preview(path, src) {
    input.value = path;
    restore.hidden = !path;
    image.hidden = !src;
    if (src) image.src = src;
    else image.removeAttribute("src");
    const label = form.querySelector(".cover-name");
    label.textContent = path
      ? basename(path)
      : book.tags?.coverSource
        ? "Original artwork"
        : "No original artwork";
    label.title = path;
  }
  preview(input.value, customArt.get(book) || thumbnails.get(book));
  restore.onclick = () => {
    showFormError("");
    preview("", thumbnails.get(book));
  };
  choose.onclick = () =>
    openCoverPicker(book, {
      path: input.value,
      image: image.hidden ? "" : image.src,
      query: [
        form.elements.title.value,
        form.elements.author.value || settings(book).author,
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
  if (book.coverPath)
    customArt.set(book, form.querySelector(".cover-field img").src);
  else customArt.delete(book);
  if (inspected.has(book)) readErrors.delete(book);
}
