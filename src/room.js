const native = window.__TAURI__;
let projectWrites = Promise.resolve();
let preferenceWrites = Promise.resolve();
let importInProgress = false;
let projectOpening = false;
let regroupInProgress = false;
let existCheck = 0;
let reviewing = null;
let queueRunning = false;
let historySaveTimer = null;

function invoke(command, args = {}) {
  if (!native?.core?.invoke)
    throw new Error("Open the AudioForge desktop app to access local files.");
  return native.core.invoke(command, args);
}

async function chooseFolder(defaultPath) {
  if (!native?.dialog?.open)
    throw new Error("The native folder picker is unavailable.");
  return native.dialog.open({
    directory: true,
    multiple: false,
    defaultPath: defaultPath || undefined,
    title: "Choose a folder",
  });
}

async function refreshCards() {
  recent = (await invoke("list_projects")).sort((a, b) => b.time - a.time);
  if (view === "home") render();
}

function updatePreferences(preferences) {
  const write = preferenceWrites
    .catch(() => {})
    .then(async () => {
      const next = typeof preferences === "function" ? preferences(prefs) : preferences;
      await invoke("save_preferences", { preferences: next });
      prefs = next;
    });
  preferenceWrites = write;
  return write;
}

function markLast(id) {
  if (prefs.lastId === id) return Promise.resolve();
  return updatePreferences({ ...prefs, lastId: id });
}

function saveLibrary(snapshot = books) {
  if (!activeId) return Promise.resolve();
  const id = activeId;
  const card = {
    id,
    name: root,
    count: snapshot.length,
    time: Date.now(),
    folder: originalFolder,
  };
  const cachedTags = snapshot.filter((book) => dirtyLibraryMetadata.has(book))
    .map((book) => [book, book.tags]);
  const project = structuredClone({
    version: 3,
    root,
    books: snapshot,
    groups,
    library,
    source: originalFolder,
  });
  const write = projectWrites
    .catch(() => {})
    .then(async () => {
      await invoke("save_project", { id, card, project });
      for (const [book, tags] of cachedTags)
        if (book.tags === tags) dirtyLibraryMetadata.delete(book);
      await refreshCards();
    });
  projectWrites = write;
  return write;
}

function useLibrary(id, project) {
  activeId = id;
  originalFolder = project.source;
  root = project.root;
  books = project.books;
  setAudiobookshelfIndex(project.audiobookshelf);
  existing.clear();
  checkedOutputs.clear();
  unavailableOutputs.clear();
  for (const book of books)
    book.folderSource ??= Boolean(
      book.source && pathKey(book.source) === pathKey(book.folder),
    );
  groups = project.groups;
  library = project.library;
  selected.clear();
  openGroupingMenu = "";
  sourceQuery = query = "";
  sourceLimit = 40;
  group = "All books";
  filter = NEEDS_CONVERSION;
  page = 0;
  editing = null;
  view = "library";
}

async function openSaved(id) {
  if (!id || projectOpening) return;
  projectOpening = true;
  try {
    await projectWrites.catch(() => {});
    const project = await invoke("load_project", { id });
    if (
      !project ||
      !Array.isArray(project.books) ||
      !Array.isArray(project.groups) ||
      !project.library
    ) {
      throw new Error("This saved library could not be opened.");
    }
    if (project.version === 1) {
      // Older snapshots had no tag provenance. Retain titles that differ from their original source name.
      for (const book of project.books) {
        const path = book.source || book.folder;
        const original = path === book.folder ? basename(path) : stem(path);
        book.editedTitle = book.title !== original;
        book.folderSource = path === book.folder;
      }
    }
    let refreshed = project.version < 3;
    for (const book of project.books) {
      if (!book.key) {
        book.key = crypto.randomUUID();
        refreshed = true;
      }
      book.metadataCached ??= Array.isArray(book.tags?.audioFiles);
    }
    loading = "Scanning " + project.root + ".";
    render();
    let message = "";
    try {
      const found = await invoke("scan_library", {
        root: project.source,
        flat: prefs.flat,
        nested: prefs.nested,
        overrides: folderGroupingOverrides(project.library),
      });
      // Opening is non-destructive. The explicit Refresh library action still
      // lets users review removals, including drives that are only partly online.
      const plan = planLibraryRefresh(project.books, found, { preserveMissing: true });
      project.books = plan.next;
      // Retry previously unavailable/no-art sources on a successful scan,
      // while preserving actual cached images.
      for (const book of project.books)
        if (coverSources.get(book) === null) coverSources.delete(book);
      refreshed ||= Boolean(plan.added || plan.changed);
      if (plan.missing.length || plan.lostTracks.length)
        message = "Missing books or audio files were kept. Use Refresh library to review removals.";
    } catch {
      message = "Source folder unavailable. Showing the saved library.";
    }
    refreshed = (await backfillFolderDates(project.books)) || refreshed;
    project.audiobookshelf = await invoke("load_audiobookshelf_index", { id });
    useLibrary(id, project);
    loading = "";
    render();
    window.scrollTo(0, 0);
    await markLast(id);
    if (refreshed) await saveLibrary();
    await refreshExisting();
    refresh();
    if (message) notify(message);
  } finally {
    if (loading) {
      loading = "";
      render();
    }
    projectOpening = false;
  }
}

async function backfillFolderDates(entries) {
  const missing = entries.filter((book) => !Object.hasOwn(book, "folderModifiedAt"));
  if (!missing.length) return false;
  const folders = [...new Set(missing.map((book) => book.folder).filter(Boolean))];
  try {
    const dates = await invoke("folder_modified_dates", { folders });
    const byFolder = new Map(folders.map((folder, index) => [folder, dates[index]]));
    for (const book of missing) book.folderModifiedAt = byFolder.get(book.folder) ?? null;
    return true;
  } catch {
    // The saved library must remain usable without its source drive.
    return false;
  }
}

function manageLibrary(id) {
  const card = recent.find((item) => item.id === id);
  if (!card) return;
  modal(
    "Manage library",
    field("name", "Library name", card.name) +
      button("forget:" + id, "Remove from saved libraries"),
    async ({ name }) => {
      const trimmed = name.trim();
      if (!trimmed) {
        showFormError("Enter a library name.");
        return false;
      }
      await projectWrites.catch(() => {});
      const project = await invoke("load_project", { id });
      await invoke("save_project", {
        id,
        card: { ...card, name: trimmed },
        project: { ...project, root: trimmed },
      });
      if (activeId === id) root = trimmed;
      await refreshCards();
    },
  );
}

function confirmForget(id) {
  modal(
    "Remove saved library?",
    "<p>This removes the saved library and its edits. Your source audio stays in its original folder.</p>",
    async () => {
      await projectWrites.catch(() => {});
      await invoke("delete_project", { id });
      if (activeId === id) {
        activeId = originalFolder = root = "";
        books = groups = [];
        setAudiobookshelfIndex();
        library = {};
        editing = null;
        selected.clear();
        view = "home";
      }
      await refreshCards();
      if (prefs.lastId === id) await markLast(recent[0]?.id || "");
    },
    "Remove library",
  );
}

async function importAudio(mode) {
  if (importInProgress) return;
  importInProgress = true;
  try {
    if (mode === "files") {
      if (!native?.dialog?.open)
        throw new Error("The native file picker is unavailable.");
      const picked = await native.dialog.open({
        directory: false,
        multiple: true,
        title: "Choose audiobook source files",
        filters: [{ name: "Audio files", extensions: AUDIO_EXTENSIONS }],
      });
      if (!picked?.length) return;
      const files = (Array.isArray(picked) ? picked : [picked]).sort(chapterCollator.compare);
      const folder = parentPath(files[0]);
      const title = files.length === 1 ? stem(files[0]) : basename(folder);
      useSolo(newBook({ title, files, folder }, -1));
    } else {
      const folder = await chooseFolder(
        mode === "open" ? originalFolder : solo?.folder,
      );
      if (!folder) return;
      loading = "Scanning " + basename(folder) + "…";
      render();
      if (mode === "open") {
        const card = recent.find(
          (item) => pathKey(item.folder) === pathKey(folder),
        );
        if (card) {
          await openSaved(card.id);
          return;
        }
        const found = await invoke("scan_library", {
          root: folder,
          flat: prefs.flat,
          nested: prefs.nested,
          overrides: {},
        });
        if (!found.length)
          throw new Error(
            "No supported audio files were found in this library.",
          );
        useLibrary(crypto.randomUUID(), {
          root: basename(folder),
          source: folder,
          books: found.map(newBook),
          groups: [],
          library: {},
        });
        loading = "";
        window.scrollTo(0, 0);
        render();
        await saveLibrary();
        await markLast(activeId);
      } else {
        const files = await invoke("scan_book", { root: folder });
        if (!files.length)
          throw new Error(
            "No supported audio files were found in this folder.",
          );
        const hasDiscFolders = files.some((file) =>
          /[\\/]/.test(relativePath(file, folder)),
        );
        useSolo(
          newBook(
            {
              folderSource: true,
              title: basename(folder),
              files,
              folder,
              chapter:
                hasDiscFolders && files.length > 1 ? "Disc folders" : undefined,
            },
            -1,
          ),
        );
      }
    }
    await refreshExisting();
    window.scrollTo(0, 0);
  } finally {
    loading = "";
    importInProgress = false;
    render();
  }
}

function useSolo(book) {
  solo = book;
  editing = null;
  editorTakeover = false;
  editorCompactPane = "overview";
  view = "book";
}

async function findExisting(paths, strict = false) {
  const unique = [...new Set(paths.filter(Boolean))];
  const batches = [];
  for (let i = 0; i < unique.length; i += 250) {
    batches.push(
      invoke("existing_outputs", { paths: unique.slice(i, i + 250), strict }),
    );
  }
  const found = await Promise.all(batches);
  return {
    files: new Set(found.flatMap((batch) => batch.files.map(pathKey))),
    occupied: new Set(found.flatMap((batch) => batch.occupied.map(pathKey))),
    unavailable: new Set(found.flatMap((batch) => (batch.unavailable || []).map(pathKey))),
  };
}

function updateExisting(paths, files, unavailable = new Set()) {
  for (const path of paths) {
    const key = pathKey(path);
    checkedOutputs.add(key);
    if (unavailable.has(key)) unavailableOutputs.add(key);
    else unavailableOutputs.delete(key);
    if (files.has(key)) existing.add(key);
    else existing.delete(key);
  }
}

async function refreshBookOutputs(book) {
  const paths = outputCandidates(book);
  const { files, unavailable } = await findExisting(paths);
  if (books[book.id] !== book && solo !== book) return;
  const checked = new Set(paths);
  updateExisting(outputCandidates(book).filter((path) => checked.has(path)), files, unavailable);
}

async function refreshExisting() {
  const check = ++existCheck;
  const libraryBooks = books;
  const paths = [...libraryBooks, ...(solo ? [solo] : [])].flatMap(
    (book) => outputCandidates(book),
  );
  const { files, unavailable } = await findExisting(paths);
  if (check !== existCheck || libraryBooks !== books) return;
  updateExisting(paths, files, unavailable);
  if (view === "library")
    scanOutputMetadata(libraryBooks, check).catch((error) => notify(errorMessage(error)));
}

async function scanOutputMetadata(libraryBooks, check) {
  // Index all titles/authors, including books without configured output folders.
  // Keep visible and interactive reads ahead of the background index, and
  // persist completed metadata in the existing saved library snapshot.
  const pending = libraryBooks.filter((book) => !book.metadataCached);
  const id = activeId;
  if (pending.length) indexingLibrary = libraryBooks;
  try {
    for (const book of pending) {
      if (check !== existCheck || view !== "library" || books !== libraryBooks) break;
      if (!book.metadataCached) await scheduleRead(book);
    }
  } finally {
    if (check === existCheck && indexingLibrary === libraryBooks) indexingLibrary = null;
    if (activeId === id && books === libraryBooks && libraryBooks.some((book) => dirtyLibraryMetadata.has(book)))
      await saveLibrary();
  }
}

const isPending = (job) =>
  ["Queued", "Converting", "Cancelling"].includes(job.status);

async function syncEngineConfig(p = prefs) {
  try {
    await invoke("configure_engine", {
      maxConcurrentConvert: Number(p.maxConcurrentConvert) || 2,
      workerLimit: engineWorkerLimit(p.workerLimit),
      ffmpegDir: p.ffmpegDir || "",
    });
  } catch {
    // Non-fatal in browser-only preview.
  }
}

async function clearBookMarker(book) {
  if (!book) return;
  const removed = await invoke("clear_conversion_marker", {
    files: book.files,
    folder: book.folderSource ? book.folder : null,
  });
  if (!removed) {
    notify("No matching LAABS marker was found.");
    return;
  }
  book.history = null;
  if (panel.open) panel.close();
  if (activeId && book.id !== -1) await saveLibrary();
  render();
  notify("Cleared LAABS conversion badge.");
}

function knownSourceKeys(list = []) {
  const knownBooks = [...books, ...(solo ? [solo] : []), ...list];
  const paths = knownBooks.flatMap((book) => book.files || []);
  for (const job of jobs)
    if (isPending(job)) paths.push(...(job.request?.files || []));
  return new Set(paths.filter(Boolean).map(pathKey));
}

async function review(
  list,
  mode,
  destination = "",
  copyChoices = new Map(),
  initialState,
  replaceExisting = false,
) {
  const session = { list, mode, view, projectId: activeId };
  const bulk = mode !== "singleReview";
  reviewing = session;
  if (!(await prepareReview(session))) return;
  const targeted = list.map((book) => {
    const s = settings(book);
    const resolvedMode = engineMode(s.mode);
    const selection = chapterSelection(book);
    const path = output(book, destination, selection.files);
    const candidates = bulk ? outputCandidates(book, selection.files) : [];
    return { book, path, s, resolvedMode, selection, candidates };
  });
  const checkedPaths = targeted.filter(({ book }) => !bulk || !audiobookshelfFolders(book).length)
    .flatMap(({ path, resolvedMode, candidates }) =>
      resolvedMode === "update-in-place" ? candidates : [...candidates, path],
    );
  const found = await findExisting(checkedPaths, !bulk);
  if (
    reviewing !== session ||
    session.view !== view ||
    session.projectId !== activeId
  )
    return;
  updateExisting(checkedPaths.filter(Boolean), found.files, found.unavailable);
  refresh();
  const taken = new Set(jobs.filter(isPending).map((job) => pathKey(job.path)));
  const sources = knownSourceKeys(list);
  const ready = [];
  const skipped = new Map();
  let hasExistingCollision = false;
  for (const { book, path, s, resolvedMode, selection, candidates } of targeted) {
    const key = pathKey(path);
    const passThroughProblem =
      resolvedMode === "pass-through" ? passThroughIssue(selection.files) : "";
    let reason = "";
    if (book.hidden) reason = "Hidden book";
    else if (!book.on) reason = "Excluded book";
    else if (mode === "review" && groupOf(book)?.disabled)
      reason = "Excluded bookshelf";
    else if (bulk && audiobookshelfFolders(book).length)
      reason = "On Audiobookshelf";
    else if (candidates.some((candidate) => found.files.has(pathKey(candidate))))
      reason = "Output already exists";
    else if (bulk && historyBlocksConversion(book.history, library.conversionCriteria, resolvedMode === "update-in-place"))
      reason = "Previously converted with LAABS";
    else if (bulk && [...candidates, path].filter(Boolean).some((candidate) => found.unavailable.has(pathKey(candidate))))
      reason = "Output destination could not be checked";
    else if (readErrors.has(book)) reason = "Source unavailable or unreadable";
    else if (!selection.files.length) reason = "At least one source file is required";
    else if (resolvedMode === "update-in-place" && book.files.length !== 1)
      reason = "Update in place requires a single file";
    else if (
      resolvedMode === "update-in-place" &&
      !/\.(m4b|m4a|mp3)$/i.test(book.files[0] || "")
    )
      reason = "Update in place supports M4B, M4A, or MP3 source files";
    else if (passThroughProblem) reason = passThroughProblem;
    else if (!path) reason = "Output folder needed";
    else if (jobs.some((job) => job.key === bookKey(book) && isPending(job)))
      reason = "Already in the queue";
    else if (taken.has(key)) reason = "Duplicate output path";
    else if (resolvedMode !== "update-in-place" && sources.has(key))
      reason = "Output matches a known source file";
    else if (resolvedMode !== "update-in-place" && found.occupied.has(key)) {
      if (bulk || !found.files.has(key))
        reason = found.files.has(key) ? "Output already exists" : "Output path is occupied";
      else {
        hasExistingCollision = true;
        if (!replaceExisting) reason = "Output already exists";
      }
    }
    if (reason) {
      if (!skipped.has(reason)) skipped.set(reason, []);
      skipped.get(reason).push(book.title);
      continue;
    }
    taken.add(key);
    const included = new Set(selection.files);
    ready.push({
      id: crypto.randomUUID(),
      key: bookKey(book),
      projectId: activeId,
      source: book.source || book.folder,
      title: book.title,
      path,
      status: "Queued",
      progress: 0,
      error: "",
      request: {
        files: selection.files,
        excludedFiles: book.files.filter((file) => !included.has(file)),
        output: path,
        title: resolvedMode === "update-in-place" ? book.title : namingTokens(book, s).title,
        author: s.author,
        genre: s.genre,
        clearGenre: book.over?.genre === "",
        narrator: book.narrator ?? book.tags?.narrator ?? "",
        year: book.year ?? book.tags?.year ?? "",
        seriesTitle: book.seriesTitle ?? book.tags?.seriesTitle ?? "",
        seriesPart: book.seriesPart ?? book.tags?.seriesPart ?? "",
        description: book.description ?? book.tags?.description ?? "",
        publisher: book.publisher ?? book.tags?.publisher ?? "",
        asin: book.asin ?? book.tags?.asin ?? "",
        isbn: book.isbn ?? book.tags?.isbn ?? "",
        bookTags: parseBookTags(book.bookTags),
        writeAbsMetadata: Boolean(s.writeAbsMetadata),
        clearKeywordTags: Boolean(s.clearKeywordTags),
        coverPath: book.coverPath || null,
        companions:
          resolvedMode === "update-in-place" ? [] : [...(book.companions || [])],
        quality: s.quality,
        audioProfile: buildAudioProfile(s),
        fastMode: Boolean(s.fastMode),
        mode: resolvedMode,
        strategy: engineStrategy(s.strategy),
        workerLimit: engineWorkerLimit(s.workerLimit),
        overwriteExisting:
          !bulk && resolvedMode !== "update-in-place" && Boolean(replaceExisting),
        sourceFolder: book.folderSource ? book.folder : null,
        chapterPlan: resolvedMode === "update-in-place" ? null : selection.chapterPlan,
        embeddedTitles: selection.embeddedTitles,
      },
    });
  }
  const picker = {
    app: false,
    destination,
    inherited: mode === "singleReview" ? settings(list[0]).destination : "",
    label: "Output folder for this conversion",
    emptyLabel:
      mode === "singleReview" ? undefined : "Use each book’s destination",
  };
  const hasOutputJobs = targeted.some(
    (item) => item.resolvedMode !== "update-in-place",
  );
  const hasInPlaceJobs = ready.some(
    (job) => job.request.mode === "update-in-place",
  );
  for (const b of list)
    if (!copyChoices.has(bookKey(b)))
      copyChoices.set(bookKey(b), b.copyFiles !== false);
  modal(
    "Review conversion",
    `<h2>${ready.length} ready · ${targeted.length - ready.length} skipped</h2>` +
      (hasOutputJobs ? folderPicker(picker) : "") +
      (!bulk && hasOutputJobs
        ? outputRootLink(list[0], destination || picker.inherited)
        : "") +
      (!bulk && (hasExistingCollision || replaceExisting)
        ? check(
            "replaceExisting",
            "Replace existing output files (never overwrites source audio)",
            replaceExisting,
          )
        : "") +
      (hasInPlaceJobs
        ? check(
            "confirmUpdateInPlace",
            "I understand this updates the original source file in place.",
            false,
          )
        : "") +
      [...skipped]
        .map(
          ([reason, titles]) =>
            "<details><summary>" +
            escapeText(reason) +
            " · " +
            titles.length +
            "</summary><ul>" +
            titles
              .map((title) => "<li>" + escapeText(title) + "</li>")
              .join("") +
            "</ul></details>",
        )
        .join("") +
      (ready.length
        ? `<details open><summary>Planned outputs</summary>${ready.map((job, i) => job.request.mode === "update-in-place" ? "<p><span class=\"badge engine\">Update in place</span> " + escapeText(job.path) + "</p>" : "<p>" + escapeText(job.path) + "</p>" + (job.request.companions.length ? check("copy-" + i, "Copy " + count(job.request.companions.length, "companion file"), copyChoices.get(job.key)) : "")).join("")}</details>`
        : "") +
      (targeted.length ? "" : "<p>No books match the current selection.</p>"),
    ready.length
      ? (data) => {
          if (
            reviewing !== session ||
            (hasOutputJobs && data.destination !== destination)
          )
            throw new Error("Wait for the destination check to finish.");
          if (
            hasInPlaceJobs &&
            !data.confirmUpdateInPlace
          ) {
            showFormError("Confirm the in-place update before queueing it.");
            return false;
          }
          ready.forEach((job, i) => {
            if (!data["copy-" + i]) job.request.companions = [];
          });
          jobs.push(...ready);
          selected.clear();
          reviewing = null;
          view = "queue";
          autoStartQueue();
        }
      : null,
    "Queue " + count(ready.length, "book"),
  );
  const form = panel.querySelector("form");
  bindFolderPicker(form, picker);
  // Rechecking a destination rebuilds the dialog. Keep the original cancel baseline.
  form.dataset.initial = initialState ?? formState(form);
  const recheck = async () => {
    const submit = form.querySelector("[type=submit]");
    if (submit) submit.disabled = true;
    ready.forEach((job, i) => {
      const choice = form.elements["copy-" + i];
      if (choice) copyChoices.set(job.key, choice.checked);
    });
    try {
      await review(
        list,
        mode,
        form.elements.destination.value,
        copyChoices,
        form.dataset.initial,
        Boolean(form.elements.replaceExisting?.checked),
      );
    } catch (error) {
      if (panel.contains(form)) showFormError(errorMessage(error));
    }
  };
  form.elements.destination?.addEventListener("change", recheck);
  form.elements.replaceExisting?.addEventListener("change", recheck);
}

function queueGroups() {
  const groups = { Running: [], Queued: [], Finished: [] };
  for (const job of jobs) {
    if (job.status === "Queued") groups.Queued.push(job);
    else if (isPending(job)) groups.Running.push(job);
    else groups.Finished.push(job);
  }
  return groups;
}

function queueCounts() {
  return Object.entries(queueGroups())
    .map(([label, entries]) => `<li><span>${label}</span> <span>${entries.length}</span></li>`)
    .join("");
}

function queueView() {
  const groups = queueGroups();
  return `<header><h1>Conversion queue</h1></header>
    ${queueSection("Running", groups.Running, "No running jobs.")}
    ${queueSection("Queued", groups.Queued, "No queued jobs.",
      !queueRunning && groups.Queued.some(isWaitingForDispatch)
        ? button("startQueue", "Start conversion", "next", "primary") : "")}
    ${queueSection("Finished", groups.Finished, "No finished jobs.",
      groups.Finished.length ? button("clearJobs", "Clear finished") : "")}`;
}

function queueSection(label, entries, empty, action = "") {
  return `<section class="queue-section" aria-label="${label}">
    <div class="line queue-section-heading"><h2>${label}</h2>${action}</div>
    ${entries.length ? entries.map(queueJobRow).join("") : `<p class="queue-empty">${empty}</p>`}
  </section>`;
}

function queueJobRow(job) {
  const running = job.status === "Converting" || job.status === "Cancelling";
  const status = job.status === "Queued" && job.removing ? "Cancelling" : job.status;
  return `<article class="queue-job" data-job="${job.id}">
    <div class="line"><h3>${escapeText(job.title)}</h3><span class="badge" data-state="${status}">${status}</span></div>
    ${queueEngineBadges(job)}
    <p class="location">${escapeText(job.output || job.path)}</p>
    ${queueJobStats(job)}
    ${running ? `<div class="line"><progress max="100" value="${job.progress}" aria-label="Conversion progress"></progress><span class="progress-value">${Math.round(job.progress)}%</span>${job.status === "Converting" ? button("cancelJob:" + job.id, "Cancel") : ""}</div>` : ""}
    ${status === "Queued" ? button("removeJob:" + job.id, job.dispatched ? "Cancel" : "Remove") : ""}
    ${job.status === "Done" ? button("openOutputFolder:" + job.id, "Open output folder", "folder") : ""}
    ${job.error ? '<p class="form-error">' + escapeText(job.error) + "</p>" : ""}
  </article>`;
}

function queueJobStats({ status, elapsedMs, outputStats }) {
  const facts = [];
  if (Number.isFinite(elapsedMs)) {
    const duration = elapsedMs < 1000 ? `${elapsedMs} ms` : formatElapsedTime(elapsedMs / 1000);
    facts.push(["Run time", duration]);
  }
  if (status === "Done") {
    const { sizeBytes, bitrateBps, sampleRateHz } = outputStats ?? {};
    facts.push(
      ["Output size", sizeBytes != null ? formatAudioFileSize(sizeBytes) : "Unavailable"],
      ["Bitrate", bitrateBps > 0 ? `${audioNumber.format(bitrateBps / 1000)} kbps` : "Unavailable"],
      ["Sample rate", sampleRateHz > 0 ? `${audioNumber.format(sampleRateHz)} Hz` : "Unavailable"],
    );
  }
  if (!facts.length) return "";
  return `<dl class="queue-job-stats">${facts.map(([label, value]) =>
    `<div><dt>${label}</dt><dd>${escapeText(value)}</dd></div>`,
  ).join("")}</dl>`;
}

function queueEngineBadges(job) {
  const mode =
    job.request?.mode === "pass-through"
      ? "Pass-through"
      : job.request?.mode === "update-in-place"
        ? "Update in place"
        : "Convert";
  const strategy =
    mode === "Convert"
      ? { auto: "Auto", turbo: "Turbo", balanced: "Balanced" }[
          job.request?.strategy || "auto"
        ]
      : "";
  return `<div class="engine-badges"><span class="badge engine">${escapeText(mode)}</span>${strategy ? `<span class="badge engine">${escapeText(strategy)}</span>` : ""}</div>`;
}

function renderQueue() {
  if (view === "queue") {
    render();
    return;
  }
  const counts = document.querySelector(".queue-counts");
  if (counts) counts.innerHTML = queueCounts();
  if (view === "library") refresh();
  else if (view === "sources") refreshBookshelfCounts();
}

function scheduleHistorySave() {
  if (!activeId || historySaveTimer) return;
  historySaveTimer = setTimeout(() => {
    historySaveTimer = null;
    saveLibrary().catch((error) => notify(errorMessage(error)));
  }, 100);
}

async function refreshCompletedBookHistory(job) {
  const book =
    books.find((entry) => bookKey(entry) === job.key) ||
    (solo && bookKey(solo) === job.key ? solo : null);
  if (!book) return;
  if (book.id !== -1 && job.projectId !== activeId) return;
  if (job.request.mode === "update-in-place") {
    inspected.delete(book);
    book.metadataCached = false;
    readErrors.delete(book);
    invalidateArtwork(book);
  }
  try {
    const extras = await invoke("book_extras", {
      files: book.files,
      folder: book.folderSource ? book.folder : null,
    });
    if (
      (book.id === -1 && solo !== book) ||
      (book.id !== -1 &&
        (job.projectId !== activeId || !books.includes(book)))
    )
      return;
    // Read the marker through the normal extra scan rather than fabricating
    // history from the job. This is constant work per completed book.
    book.history = extras.history || null;
    if (book.id !== -1) scheduleHistorySave();
    if (view === "library") refresh();
    else if (view === "book" && current() === book) render();
  } catch {
    // The output itself is still shown as complete; a future library refresh
    // can read the marker when the source drive becomes available.
  }
}

let absScanPending = false;
let absScanInFlight = false;

async function triggerAudiobookshelfScan() {
  if (
    absScanInFlight ||
    !prefs.absAutoScan ||
    !prefs.absServerUrl ||
    !prefs.absApiToken ||
    !prefs.absLibraryId
  )
    return;
  absScanInFlight = true;
  try {
    await invoke("scan_audiobookshelf_library", {
      serverUrl: prefs.absServerUrl,
      apiToken: prefs.absApiToken,
      libraryId: prefs.absLibraryId,
    });
    notify(
      prefs.absLibraryName
        ? `Audiobookshelf scan started (${prefs.absLibraryName}).`
        : "Audiobookshelf library scan started.",
    );
  } catch (error) {
    notify("Audiobookshelf scan failed: " + errorMessage(error));
  } finally {
    absScanInFlight = false;
  }
}

function onJobUpdate(update) {
  const job = jobs.find((entry) => entry.id === update.jobId);
  if (!job) return;
  const statusChanged = job.status !== update.status;
  job.status = update.status;
  if (Number.isFinite(update.percent)) {
    job.progress =
      update.status === "Done"
        ? 100
        : Math.max(job.progress, Math.min(100, update.percent));
  }
  if (update.error) job.error = update.error;
  if (Number.isFinite(update.elapsedMs)) job.elapsedMs = update.elapsedMs;
  if (update.status === "Done") {
    job.output = update.output || job.path;
    job.outputStats = update.outputStats;
    if (job.request.mode !== "update-in-place") {
      const key = pathKey(job.output);
      existing.add(key);
      checkedOutputs.add(key);
      unavailableOutputs.delete(key);
    }
    absScanPending = true;
    void refreshCompletedBookHistory(job);
  }
  if (statusChanged) {
    if (absScanPending && !jobs.some(isPending)) {
      absScanPending = false;
      void triggerAudiobookshelfScan();
    }
    renderQueue();
    const book = view === "book" ? current() : null;
    if (job.status === "Done" && book && job.key === bookKey(book))
      render();
    return;
  }
  const row = document.querySelector('[data-job="' + job.id + '"]');
  if (row) {
    const bar = row.querySelector("progress");
    const label = row.querySelector(".progress-value");
    if (bar) bar.value = job.progress;
    if (label) label.textContent = Math.round(job.progress) + "%";
  }
}

const isWaitingForDispatch = (job) => job.status === "Queued" && !job.dispatched;

function autoStartQueue() {
  if (prefs.autoStartQueue)
    startQueue().catch((error) => notify(errorMessage(error)));
}

async function startQueue() {
  if (queueRunning || !jobs.some(isWaitingForDispatch)) return;
  queueRunning = true;
  try {
    await syncEngineConfig();
    do {
      const pending = jobs.filter(isWaitingForDispatch);
      if (!pending.length) return;
      for (const job of pending) job.dispatched = true;
      try {
        await invoke("enqueue_jobs", {
          jobs: pending.map((job) => ({
            jobId: job.id,
            request: job.request,
          })),
        });
      } catch (error) {
        for (const job of pending) job.dispatched = false;
        throw error;
      }
    } while (prefs.autoStartQueue);
  } finally {
    queueRunning = false;
    renderQueue();
  }
}

async function cancelJob(id) {
  const job = jobs.find((entry) => entry.id === id);
  if (!job) return;
  const previous = job.status;
  if (job.status === "Converting") {
    job.status = "Cancelling";
    renderQueue();
  }
  try {
    const cancelled = await invoke("cancel_job", { jobId: id });
    if (!cancelled && job.status === "Cancelling") {
      job.status = previous;
      renderQueue();
      notify("This conversion is no longer active.");
    }
  } catch (error) {
    if (job.status === "Cancelling") {
      job.status = previous;
      renderQueue();
    }
    throw error;
  }
}

async function cancelCurrent() {
  const active = jobs.find((entry) => entry.status === "Converting");
  if (active) await cancelJob(active.id);
}

async function removeJob(id) {
  const index = jobs.findIndex(
    (job) => job.id === id && job.status === "Queued" && !job.removing,
  );
  if (index < 0) return;
  const job = jobs[index];
  if (!job.dispatched) {
    jobs.splice(index, 1);
    renderQueue();
    return;
  }
  job.removing = true;
  renderQueue();
  try {
    const cancelled = await invoke("cancel_job", { jobId: id });
    if (!cancelled && job.status === "Queued")
      notify("This queued conversion is no longer active.");
  } finally {
    job.removing = false;
    if (job.status === "Queued") renderQueue();
  }
}

function clearFinished() {
  for (let i = jobs.length - 1; i >= 0; i--)
    if (!isPending(jobs[i])) jobs.splice(i, 1);
  renderQueue();
}

async function checkMediaToolsWarning() {
  try {
    const tools = await invoke("check_media_tools");
    const missing = [
      !tools.ffmpegOk && "FFmpeg",
      !tools.ffprobeOk && "FFprobe",
      !tools.hasAac && "AAC encoder",
      !tools.hasMp3 && "MP3 encoder",
    ].filter(Boolean);
    mediaToolsWarning = missing.length
      ? "Media tools need attention: " + missing.join(", ") + "."
      : "";
  } catch {
    mediaToolsWarning =
      "Media tools could not be checked. Confirm FFmpeg and FFprobe in Settings.";
  }
  render();
}

async function boot() {
  render();
  if (!native?.event?.listen || !native?.core?.invoke) {
    notify("Open the AudioForge desktop app to access local files.");
    return;
  }
  const [preferences, cards, jobUpdates, close] = await Promise.allSettled([
    invoke("load_preferences"),
    invoke("list_projects"),
    native.event.listen("conversion-job-update", ({ payload }) =>
      onJobUpdate(payload),
    ),
    native.event.listen("conversion-active", () =>
      notify(
        "A book is converting. Cancel active conversions or wait for them to finish before closing AudioForge.",
      ),
    ),
  ]);
  if (preferences.status === "fulfilled") {
    prefs = { ...DEFAULTS, ...preferences.value };
  }
  applyTheme(prefs.theme);
  await syncEngineConfig(prefs);
  void checkMediaToolsWarning();
  if (cards.status === "fulfilled")
    recent = cards.value.sort((a, b) => b.time - a.time);
  if (prefs.resume && recent.length) {
    const id =
      recent.find((card) => card.id === prefs.lastId)?.id || recent[0].id;
    await openSaved(id);
  } else {
    render();
  }
  const failures = [preferences, cards, jobUpdates, close].filter(
    (item) => item.status === "rejected",
  );
  if (failures.length)
    notify(
      "AudioForge could not load some settings: " +
        failures.map((item) => errorMessage(item.reason)).join(" · "),
    );
}

boot().catch((error) => notify(errorMessage(error)));

async function rescanLibrary() {
  if (!activeId || importInProgress || projectOpening) return;
  const id = activeId;
  const previous = books;
  modal("Checking source folder", "<p>" + escapeText(originalFolder) + "</p>");
  const form = panel.querySelector("form");
  const currentScan = () =>
    panel.open && panel.contains(form) && activeId === id && books === previous;
  let found;
  try {
    found = await invoke("scan_library", {
      root: originalFolder,
      flat: prefs.flat,
      nested: prefs.nested,
      overrides: folderGroupingOverrides(library),
    });
  } catch (error) {
    if (currentScan()) throw error;
    return;
  }
  if (!currentScan()) return;
  if (!found.length)
    throw new Error("No audio found. The saved library was kept.");
  const { next, added, changed, missing, lostTracks } = planLibraryRefresh(
    previous,
    found,
  );

  async function applyRefresh() {
    if (activeId !== id || books !== previous)
      throw new Error("The active library changed. Please refresh again.");
    // A new folder can shift every array index. Preserve selections by book key.
    const picked = new Set(
      previous.filter((book) => selected.has(book.id)).map(bookKey),
    );
    await saveLibrary(next);
    books = next;
    selected = new Set(
      next.filter((book) => picked.has(bookKey(book))).map((book) => book.id),
    );
    await refreshExisting();
  }

  const summary = added + " new · " + changed + " updated";
  if (missing.length || lostTracks.length) {
    const details = (label, items) =>
      items.length
        ? "<details open><summary>" +
          label +
          "</summary><ul>" +
          items.map((item) => "<li>" + escapeText(item) + "</li>").join("") +
          "</ul></details>"
        : "";
    modal(
      "Review library changes",
      "<p>" +
        summary +
        "</p>" +
        details(
          "Remove missing books and their saved edits",
          missing.map((book) => book.title),
        ) +
        details("Remove missing audio files from these books", lostTracks) +
        "<p>Cancel to keep your saved library unchanged. No files will be deleted.</p>",
      applyRefresh,
      "Apply changes",
    );
    return;
  }

  if (added || changed) {
    form.dataset.saving = "true";
    const close = form.querySelector("button");
    close.disabled = true;
    try {
      await applyRefresh();
    } finally {
      delete form.dataset.saving;
      close.disabled = false;
    }
  } else {
    // Retry offline sources and refresh visible metadata even if paths match.
    for (const book of books) {
      inspected.delete(book);
      book.metadataCached = false;
      readErrors.delete(book);
      invalidateArtwork(book);
    }
    await refreshExisting();
    if (!currentScan()) return;
  }
  panel.close();
  render();
  notify(
    added || changed
      ? "Library refreshed · " + summary
      : "Library is up to date.",
  );
}

async function regroupFolder(bookId, mode) {
  if (!activeId || importInProgress || projectOpening || regroupInProgress) return;
  if (mode !== "one" && mode !== "separate") return;
  const book = books[bookId];
  if (!book) return;
  const folderPath = mode === "separate" ? book.source || book.folder : book.parentFolder;
  if (!folderPath) return;

  const isBusyFolder = (entries) =>
    entries
      .filter((entry) => bookBelongsToFolder(entry, folderPath))
      .some((entry) => {
        const state = status(entry);
        return state === "Queued" || state === "Converting";
      });

  if (isBusyFolder(books)) {
    notify("Wait for active or queued conversions in this folder to finish before regrouping.");
    return;
  }

  const id = activeId;
  const previous = books;
  regroupInProgress = true;
  openGroupingMenu = "";
  refresh();
  try {
    const found = await invoke("regroup_folder", { folder: folderPath, mode });
    if (activeId !== id || books !== previous) return;
    if (isBusyFolder(books)) {
      notify("A book in this folder was queued while regrouping. Try again after it finishes.");
      return;
    }
    if (!Array.isArray(found) || !found.length) {
      throw new Error("No supported audio files were found in this folder.");
    }

    const replacements = found.map((item) => newBook(item, 0));
    const { next, nextSelected } = spliceRegroupedBooks(
      previous,
      folderPath,
      replacements,
      selected,
      bookKey,
    );

    const prevOverrides = library.folderGrouping;
    library.folderGrouping = {
      ...folderGroupingOverrides(library),
      [normalizeFolderGroupingKey(folderPath)]: mode,
    };

    try {
      await saveLibrary(next);
    } catch (error) {
      library.folderGrouping = prevOverrides;
      throw error;
    }

    books = next;
    selected = nextSelected;
    await refreshExisting();
    render();
    const folderLabel = basename(folderPath);
    notify(
      mode === "separate"
        ? `Split "${folderLabel}" into ${count(replacements.length, "separate book")}.`
        : `Merged "${folderLabel}" into one book.`,
    );
  } finally {
    regroupInProgress = false;
  }
}

function planLibraryRefresh(previous, found, { preserveMissing = false } = {}) {
  const bySource = new Map(
    previous.map((b) => [pathKey(b.source || b.folder), b]),
  );
  const byFile = new Map(
    previous
      .filter((b) => !b.source && b.files.length === 1)
      .map((b) => [pathKey(b.files[0]), b]),
  );
  const kept = new Set();
  const lostTracks = [];
  let changed = 0;
  let added = 0;
  const next = found.map((item, index) => {
    const fresh = newBook(item, index);
    const old =
      bySource.get(pathKey(item.source)) || byFile.get(pathKey(item.source));
    if (!old || kept.has(old)) {
      added++;
      return fresh;
    }
    kept.add(old);
    const inputs = new Map(item.files.map((file) => [pathKey(file), file]));
    const ordered = [];
    for (const file of old.files) {
      const key = pathKey(file);
      if (inputs.has(key)) {
        ordered.push(inputs.get(key));
        inputs.delete(key);
      } else {
        lostTracks.push(old.title + " - " + relativePath(file, old.folder));
      }
    }
    const filesChanged = ordered.length !== old.files.length || inputs.size > 0;
    if (preserveMissing && ordered.length !== old.files.length)
      return { ...old, id: index };
    const folderChanged = old.folderModifiedAt !== (item.folderModifiedAt ?? null);
    const groupingChanged =
      JSON.stringify(old.grouping ?? null) !== JSON.stringify(item.grouping ?? null) ||
      (old.parentFolder ?? null) !== (item.parentFolder ?? null) ||
      (old.parentFolderName ?? null) !== (item.parentFolderName ?? null) ||
      (old.parentCount ?? null) !== (item.parentCount ?? null);
    if (
      filesChanged ||
      JSON.stringify(old.history ?? null) !==
        JSON.stringify(item.history ?? null) ||
      JSON.stringify(old.companions) !== JSON.stringify(item.companions) ||
      folderChanged ||
      groupingChanged
    )
      changed++;
    const customOrder = old.customOrder;
    return {
      ...old,
      id: index,
      key: bookKey(old),
      source: item.source,
      folderSource: old.folderSource ?? fresh.folderSource,
      companions: item.companions,
      history: item.history,
      folder: item.folder,
      folderModifiedAt: item.folderModifiedAt ?? null,
      grouping: item.grouping ?? null,
      parentFolder: item.parentFolder ?? null,
      parentFolderName: item.parentFolderName ?? null,
      parentCount: item.parentCount ?? null,
      metadataCached: !filesChanged && !folderChanged && old.metadataCached,
      files: customOrder ? [...ordered, ...inputs.values()] : item.files,
      detected: filesChanged ? fresh.detected : old.detected ?? fresh.detected,
      chapter: old.chapterSourceChosen || old.chapter !== old.detected
        ? old.chapter : filesChanged ? fresh.chapter : old.chapter ?? fresh.chapter,
    };
  });
  const missing = previous.filter((b) => !kept.has(b));
  if (preserveMissing) {
    next.push(...missing.map((book, offset) => ({ ...book, id: next.length + offset })));
    // A changed grouping rule can move existing files into a different book.
    // Do not add duplicate sources while retaining the old books for review.
    const previousKeys = new Set(previous.map(bookKey));
    const retainedFiles = new Set(next.filter((book) => previousKeys.has(bookKey(book))).flatMap((book) => book.files.map(pathKey)));
    const safe = next.filter((book) => {
      if (previousKeys.has(bookKey(book)) || !book.files.some((file) => retainedFiles.has(pathKey(file)))) return true;
      added--;
      return false;
    });
    return { next: safe.map((book, id) => ({ ...book, id })), added, changed, missing, lostTracks };
  }
  return { next, added, changed, missing, lostTracks };
}
