const native = window.__TAURI__;
let projectWrites = Promise.resolve();
let preferenceWrites = Promise.resolve();
let importInProgress = false;
let projectOpening = false;
let existCheck = 0;
let reviewing = null;
let running = null;
let queueRunning = false;
let cancelInFlight = null;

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
      await invoke("save_preferences", { preferences });
      prefs = preferences;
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
  groups = project.groups;
  library = project.library;
  selected.clear();
  sourceQuery = query = "";
  sourceLimit = 40;
  group = "All books";
  filter = "All statuses";
  page = trackPage = 0;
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
    if (project.version < 3) {
      try {
        const scanned = await invoke("scan_library", {
          root: project.source,
          flat: prefs.flat,
          nested: prefs.nested,
        });
        const sources = new Map(
          scanned.map((row) => [pathKey(row.source), row]),
        );
        for (const book of project.books) {
          const row = sources.get(pathKey(book.source || book.folder));
          if (!row) continue;
          const files = new Set(row.files.map(pathKey));
          if (
            files.size !== book.files.length ||
            !book.files.every((file) => files.has(pathKey(file)))
          )
            continue;
          book.companions = row.companions;
          book.history = row.history;
        }
      } catch {
        notify("Source folder unavailable. Showing the saved library.");
      }
    }
    useLibrary(id, project);
    render();
    window.scrollTo(0, 0);
    await markLast(id);
    await refreshExisting();
    refresh();
  } finally {
    projectOpening = false;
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
      const collator = new Intl.Collator(undefined, {
        numeric: true,
        sensitivity: "base",
      });
      const files = (Array.isArray(picked) ? picked : [picked]).sort(
        collator.compare,
      );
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
  trackPage = 0;
  view = "book";
}

async function findExisting(paths) {
  const unique = [...new Set(paths.filter(Boolean))];
  const batches = [];
  for (let i = 0; i < unique.length; i += 250) {
    batches.push(
      invoke("existing_outputs", { paths: unique.slice(i, i + 250) }),
    );
  }
  return new Set((await Promise.all(batches)).flat().map(pathKey));
}

async function refreshExisting() {
  const check = ++existCheck;
  const found = await findExisting(
    [...books, ...(solo ? [solo] : [])].map(output),
  );
  if (check === existCheck) existing = found;
}

const isPending = (job) =>
  ["Queued", "Converting", "Cancelling"].includes(job.status);

async function review(
  list,
  mode,
  destination = "",
  copyChoices = new Map(),
  initialState,
) {
  const session = { list, mode, view, projectId: activeId };
  reviewing = session;
  if (!(await prepareReview(session))) return;
  const targeted = list.map((book) => ({
    book,
    path: output(book, destination),
  }));
  const found = await findExisting(targeted.map((item) => item.path));
  if (
    reviewing !== session ||
    session.view !== view ||
    session.projectId !== activeId
  )
    return;
  for (const { path } of targeted) {
    if (!path) continue;
    const key = pathKey(path);
    if (found.has(key)) existing.add(key);
    else existing.delete(key);
  }
  refresh();
  const taken = new Set(jobs.filter(isPending).map((job) => pathKey(job.path)));
  const ready = [];
  const skipped = new Map();
  for (const { book, path } of targeted) {
    const key = pathKey(path);
    let reason = "";
    if (!book.on) reason = "Excluded book";
    else if (mode === "review" && groupOf(book)?.disabled)
      reason = "Excluded bookshelf";
    else if (book.history && mode !== "singleReview")
      reason = "Previously converted with LAABS";
    else if (readErrors.has(book)) reason = "Source unavailable or unreadable";
    else if (!path) reason = "Output folder needed";
    else if (jobs.some((job) => job.key === bookKey(book) && isPending(job)))
      reason = "Already in the queue";
    else if (taken.has(key)) reason = "Duplicate output path";
    else if (book.files.some((file) => pathKey(file) === key))
      reason = "Output matches a source file";
    else if (found.has(key)) reason = "Output already exists";
    if (reason) {
      if (!skipped.has(reason)) skipped.set(reason, []);
      skipped.get(reason).push(book.title);
      continue;
    }
    taken.add(key);
    const { author, genre, quality } = settings(book);
    ready.push({
      id: crypto.randomUUID(),
      key: bookKey(book),
      title: book.title,
      path,
      status: "Queued",
      progress: 0,
      error: "",
      request: {
        files: [...book.files],
        output: path,
        title: book.title,
        author: author || book.author,
        genre,
        narrator: book.narrator ?? book.tags?.narrator ?? "",
        year: book.year ?? book.tags?.year ?? "",
        coverPath: book.coverPath || null,
        companions: [...(book.companions || [])],
        quality,
        chapters: chapterNames(book),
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
  for (const b of list)
    if (!copyChoices.has(bookKey(b)))
      copyChoices.set(bookKey(b), b.copyFiles !== false);
  modal(
    "Review conversion",
    `<h2>${ready.length} ready · ${targeted.length - ready.length} skipped</h2>` +
      folderPicker(picker) +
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
        ? `<details open><summary>Planned outputs</summary>${ready.map((job, i) => "<p>" + escapeText(job.path) + "</p>" + (job.request.companions.length ? check("copy-" + i, "Copy " + count(job.request.companions.length, "companion file"), copyChoices.get(job.key)) : "")).join("")}</details>`
        : "") +
      (targeted.length ? "" : "<p>No books match the current selection.</p>"),
    ready.length
      ? (data) => {
          if (reviewing !== session || data.destination !== destination)
            throw new Error("Wait for the destination check to finish.");
          ready.forEach((job, i) => {
            if (!data["copy-" + i]) job.request.companions = [];
          });
          jobs.push(...ready);
          selected.clear();
          reviewing = null;
          view = "queue";
        }
      : null,
    "Queue " + count(ready.length, "book"),
  );
  const form = panel.querySelector("form");
  bindFolderPicker(form, picker);
  // Rechecking a destination rebuilds the dialog. Keep the original cancel baseline.
  form.dataset.initial = initialState ?? formState(form);
  form.elements.destination.addEventListener("change", async () => {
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
      );
    } catch (error) {
      if (panel.contains(form)) showFormError(errorMessage(error));
    }
  });
}

function queueView() {
  const waiting = jobs.filter((job) => job.status === "Queued").length;
  const finished = jobs.some((job) => !isPending(job));
  return `<header><div><h1>Conversion queue</h1>${jobs.length ? "<p>" + count(waiting, "book") + " waiting</p>" : ""}</div>
    <div class="line">${waiting && !queueRunning ? button("startQueue", "Start conversion", "next", "primary") : ""}${finished ? button("clearJobs", "Clear finished") : ""}</div></header>
    ${
      jobs.length
        ? jobs
            .map(
              (
                job,
              ) => `<article class="queue-job" data-job="${job.id}"><div class="line"><h2>${escapeText(job.title)}</h2><span class="badge" data-state="${job.status}">${job.status}</span></div>
      <p class="location">${escapeText(job.path)}</p>
      ${job === running ? `<div class="line"><progress max="100" value="${job.progress}" aria-label="Conversion progress"></progress><span class="progress-value">${Math.round(job.progress)}%</span>${job.status === "Converting" ? button("cancelCurrent", "Cancel current") : ""}</div>` : ""}
      ${job.status === "Queued" ? button("removeJob:" + job.id, "Remove") : ""}
      ${job.error ? '<p class="form-error">' + escapeText(job.error) + "</p>" : ""}</article>`,
            )
            .join("")
        : '<div class="empty"><h2>No queued books</h2><p>Review a book or library to add conversions here.</p><div class="actions">' +
          button("library", "Open library", "library") +
          button("book", "Single book", "book") +
          "</div></div>"
    }`;
}

function renderQueue() {
  if (view === "queue") {
    render();
    return;
  }
  const queueButton = document.querySelector('nav [data-do="queue"]');
  const pending = jobs.filter(isPending).length;
  if (queueButton)
    queueButton.innerHTML =
      icon("queue") + (pending ? "Queue · " + pending : "Queue");
  if (view === "library") refresh();
}

function onProgress(value) {
  if (!running || !Number.isFinite(value)) return;
  running.progress = Math.max(running.progress, Math.min(100, value));
  const row = document.querySelector('[data-job="' + running.id + '"]');
  if (row) {
    row.querySelector("progress").value = running.progress;
    row.querySelector(".progress-value").textContent =
      Math.round(running.progress) + "%";
  }
}

async function startQueue() {
  if (queueRunning) return;
  queueRunning = true;
  try {
    while (true) {
      const job = jobs.find((item) => item.status === "Queued");
      if (!job) break;
      running = job;
      job.status = "Converting";
      renderQueue();
      try {
        await invoke("convert", { request: job.request });
        job.status = "Done";
        existing.add(pathKey(job.path));
      } catch (error) {
        const message = errorMessage(error);
        job.status = /cancelled|canceled/i.test(message)
          ? "Cancelled"
          : "Failed";
        job.error = message;
      } finally {
        if (cancelInFlight) await cancelInFlight.catch(() => {});
        running = null;
        renderQueue();
      }
    }
  } finally {
    queueRunning = false;
    renderQueue();
  }
}

async function cancelCurrent() {
  if (!running || cancelInFlight) return;
  const job = running;
  job.status = "Cancelling";
  renderQueue();
  try {
    cancelInFlight = invoke("cancel_conversion");
    await cancelInFlight;
  } catch (error) {
    if (job.status === "Cancelling") job.status = "Converting";
    renderQueue();
    throw error;
  } finally {
    cancelInFlight = null;
  }
}

function removeJob(id) {
  const index = jobs.findIndex(
    (job) => job.id === id && job.status === "Queued",
  );
  if (index >= 0) jobs.splice(index, 1);
  renderQueue();
}

function clearFinished() {
  for (let i = jobs.length - 1; i >= 0; i--)
    if (!isPending(jobs[i])) jobs.splice(i, 1);
  renderQueue();
}

async function boot() {
  render();
  if (!native?.event?.listen || !native?.core?.invoke) {
    notify("Open the AudioForge desktop app to access local files.");
    return;
  }
  const [preferences, cards, progress, close] = await Promise.allSettled([
    invoke("load_preferences"),
    invoke("list_projects"),
    native.event.listen("conversion-progress", ({ payload }) =>
      onProgress(payload),
    ),
    native.event.listen("conversion-active", () =>
      notify(
        "A book is converting. Cancel the current conversion or wait for it to finish before closing AudioForge.",
      ),
    ),
  ]);
  if (preferences.status === "fulfilled")
    prefs = { ...DEFAULTS, ...preferences.value };
  if (cards.status === "fulfilled")
    recent = cards.value.sort((a, b) => b.time - a.time);
  if (prefs.resume && recent.length) {
    const id =
      recent.find((card) => card.id === prefs.lastId)?.id || recent[0].id;
    await openSaved(id);
  } else {
    render();
  }
  const failures = [preferences, cards, progress, close].filter(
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
      readErrors.delete(book);
      thumbnails.delete(book);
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

function planLibraryRefresh(previous, found) {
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
  const next = found.map((item, index) => {
    const fresh = newBook(item, index);
    const old =
      bySource.get(pathKey(item.source)) || byFile.get(pathKey(item.source));
    if (!old || kept.has(old)) return fresh;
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
    if (
      ordered.length !== old.files.length ||
      inputs.size ||
      JSON.stringify(old.history ?? null) !==
        JSON.stringify(item.history ?? null) ||
      JSON.stringify(old.companions) !== JSON.stringify(item.companions)
    )
      changed++;
    const customOrder = old.customOrder;
    return {
      ...old,
      id: index,
      key: bookKey(old),
      source: item.source,
      companions: item.companions,
      history: item.history,
      folder: item.folder,
      files: customOrder ? [...ordered, ...inputs.values()] : item.files,
      detected: fresh.detected,
      chapter: old.chapter === old.detected ? fresh.detected : old.chapter,
    };
  });
  const missing = previous.filter((b) => !kept.has(b));
  return { next, added: next.length - kept.size, changed, missing, lostTracks };
}
