const chapterCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const chapterSorts = {
  source: "Source order",
  filename: "Filename",
  createdAt: "Date created",
  modifiedAt: "Date modified",
  manual: "Manual order",
};

function chapterSource(book) {
  if (book.chapter === "Embedded" && book.tags && !book.tags.chapterCount)
    return "One per file";
  return book.chapter;
}

function fileChapterTitle(book, file, source) {
  if (source !== "Disc folders") return stem(file);
  const folders = relativePath(file, book.folder).split(/[\\/]/).slice(0, -1);
  return [...folders, stem(file)].join(" · ");
}

function removedChapterFiles(book) {
  return new Set((book.chapterEdits?.removed || []).map(pathKey));
}

function chapterRows(book, edits = book.chapterEdits || {}) {
  const files = new Map(book.files.map((file) => [pathKey(file), file]));
  for (const file of edits.removed || []) files.delete(pathKey(file));
  const rows = [];
  for (const saved of edits.rows || []) {
    const members = [];
    for (const previous of saved.files) {
      const key = pathKey(previous);
      if (files.has(key)) members.push(files.get(key));
      files.delete(key);
    }
    if (members.length) rows.push({ files: members, title: saved.title || "" });
  }
  for (const file of files.values()) rows.push({ files: [file], title: "" });
  return rows;
}

function sortChapterRows(book, rows, sort, descending) {
  if (sort === "manual") return rows;
  const order = new Map(book.files.map((file, index) => [pathKey(file), index]));
  const details = new Map(
    (book.tags?.audioFiles || []).map((entry) => [pathKey(entry.file), entry]),
  );
  const first = (row) => Math.min(...row.files.map((file) => order.get(pathKey(file))));
  const byName = (left, right) =>
    chapterCollator.compare(basename(left.files[0]), basename(right.files[0])) ||
    first(left) - first(right);
  const date = (row) => Math.min(...row.files.map((file) =>
    details.get(pathKey(file))?.[sort] ?? Infinity,
  ));
  const direction = descending ? -1 : 1;
  return [...rows].sort((left, right) => {
    if (sort === "source") return direction * (first(left) - first(right));
    if (sort === "filename") return direction * byName(left, right);
    const a = date(left), b = date(right);
    if (a === b) return a === Infinity ? first(left) - first(right) : direction * byName(left, right);
    if (a === Infinity || b === Infinity) return a === Infinity ? 1 : -1;
    return direction * (a - b);
  });
}

function embeddedRows(book, files, edits) {
  const details = new Map(
    (book.tags?.audioFiles || []).map((entry) => [pathKey(entry.file), entry.chapters]),
  );
  const titles = new Map((edits.embedded || []).map((row) => [
    JSON.stringify([pathKey(row.file), row.chapterIndex, row.startSeconds, row.endSeconds]),
    row,
  ]));
  return files.flatMap((file, fileIndex) =>
    (details.get(pathKey(file)) || []).map((chapter, chapterIndex) => {
      const saved = titles.get(JSON.stringify([
        pathKey(file), chapterIndex, chapter.startSeconds, chapter.endSeconds,
      ]));
      return {
        file, fileIndex, chapterIndex, ...chapter,
        sourceTitle: chapter.title,
        original: saved?.original ?? chapter.title,
        title: saved?.title || "",
      };
    }),
  );
}

function chapterSelection(book) {
  const edits = book.chapterEdits || {};
  const source = chapterSource(book);
  const rows = sortChapterRows(book, chapterRows(book, edits), edits.sort || "source", edits.descending);
  const files = rows.flatMap((row) => row.files);
  if (source === "Embedded") {
    const embedded = embeddedRows(book, files, edits);
    const namesByFile = new Map();
    for (const row of embedded) {
      if (!namesByFile.has(row.fileIndex)) namesByFile.set(row.fileIndex, []);
      namesByFile.get(row.fileIndex).push(row.title || row.original);
    }
    return {
      files,
      chapterPlan: null,
      embeddedTitles: embedded
        .filter((row) => (row.title || row.original) !== row.sourceTitle)
        .map(({ fileIndex, chapterIndex, startSeconds, endSeconds, title, original }) =>
          ({ fileIndex, chapterIndex, startSeconds, endSeconds, title: title || original }),
        ),
      names: files.flatMap((file, index) => namesByFile.get(index) || [stem(file)]),
    };
  }
  let index = 0;
  const chapterPlan = rows.map((row) => ({
    title: row.title || fileChapterTitle(book, row.files[0], source),
    fileIndices: row.files.map(() => index++),
  }));
  return { files, chapterPlan, embeddedTitles: [], names: chapterPlan.map((row) => row.title) };
}

function chapterFileInfo(file, folder, details = {}) {
  const { duration, sizeBytes, codec, bitrateBps, sampleRateHz, channels } = details;
  const facts = [
    ["duration", "Duration", duration > 0 && formatElapsedTime(duration)],
    ["size", "File size", sizeBytes != null && formatAudioFileSize(sizeBytes)],
    ["codec", "Audio codec", codec?.toUpperCase()],
    ["bitrate", "Bitrate", bitrateBps > 0 && Math.round(bitrateBps / 1000) + " kbps"],
    ["sample-rate", "Sample rate", sampleRateHz > 0 && audioNumber.format(sampleRateHz / 1000) + " kHz"],
    ["channels", "Channels", channels === 1 ? "Mono" : channels === 2 ? "Stereo" : channels > 2 && count(channels, "channel")],
  ].filter(([, , value]) => value).map(([kind, label, value]) =>
    `<span data-audio-fact="${kind}" title="${label}">${escapeText(value)}</span>`,
  ).join("");
  return `<span class="chapter-file-info">
    <span class="chapter-filename" title="${escapeText(file)}">${escapeText(relativePath(file, folder))}</span>
    ${facts ? `<span class="chapter-file-facts">${facts}</span>` : ""}
  </span>`;
}

function chapterOverview(book, names) {
  const source = chapterSource(book);
  const embeddedCount = Number(book.tags?.chapterCount) || 0;
  const hasTags = Boolean(book.tags);
  const total = names.length;
  let state, pill, headline, subtitle;
  if (source === "Embedded") {
    state = "true";
    pill = "Embedded";
    headline = embeddedCount
      ? `Embedded chapters · ${count(embeddedCount, "chapter")}`
      : total
        ? `Embedded chapters · ${count(total, "chapter")}`
        : "Embedded chapters";
    subtitle = "Using chapter markers from source audio";
  } else if (embeddedCount > 0) {
    state = "available";
    pill = "Override active";
    headline = `Embedded chapters available (${embeddedCount}) · ${count(total, "chapter")}`;
    subtitle = `Currently using ${displayChapter(source).toLowerCase()}`;
  } else if (hasTags) {
    state = "false";
    pill = "No embedded";
    headline = `No embedded chapters · ${count(total, "chapter")}`;
    subtitle = `Using ${displayChapter(source).toLowerCase()}`;
  } else {
    state = "pending";
    pill = "Checking";
    headline = `Checking embedded chapters… · ${count(total, "chapter")}`;
    subtitle = `Currently ${displayChapter(source).toLowerCase()}`;
  }
  return `<button type="button" class="chapter-launcher" data-do="chapters:${book.id}" data-embedded="${state}" aria-haspopup="dialog">
    <span class="chapter-launcher-main">
      <span class="chapter-launcher-icon" aria-hidden="true">${icon("list")}</span>
      <span class="chapter-launcher-copy">
        <span class="chapter-launcher-title-row">
          <strong>${escapeText(headline)}</strong>
          <span class="chapter-status-pill">${escapeText(pill)}</span>
        </span>
        <small>${escapeText(subtitle)}</small>
      </span>
    </span>
    <span class="chapter-launcher-cta">Open Chapter Editor ${icon("next")}</span>
  </button>`;
}

function bindChapterDrag(list, scrollArea, move) {
  let drag;
  let frame;
  let marker;

  function showDrop(row, side) {
    marker?.removeAttribute("data-chapter-drop");
    marker = row;
    marker?.setAttribute("data-chapter-drop", side);
  }

  function findDrop() {
    const bounds = list.getBoundingClientRect();
    const viewport = scrollArea.getBoundingClientRect();
    const { x, y, from, rows } = drag;
    if (
      x < bounds.left || x > bounds.right ||
      y < Math.max(bounds.top, viewport.top) || y > Math.min(bounds.bottom, viewport.bottom)
    ) {
      showDrop(null);
      return from;
    }
    // Locate the target row even when the pointer lands in a gap.
    let start = 0;
    let end = rows.length;
    while (start < end) {
      const middle = (start + end) >> 1;
      const row = rows[middle].getBoundingClientRect();
      if (y <= row.bottom) end = middle;
      else start = middle + 1;
    }
    const target = rows[start];
    const inGap = !target || y < target.getBoundingClientRect().top;
    const to = inGap && start > from ? start - 1 : start;
    if (to === from) showDrop(null);
    else if (!target) showDrop(rows.at(-1), "after");
    else showDrop(target, !inGap && to > from ? "after" : "before");
    return to;
  }

  function scroll() {
    frame = undefined;
    const { top, bottom } = scrollArea.getBoundingClientRect();
    const { left, right } = list.getBoundingClientRect();
    const { x, y } = drag;
    if (x < left || x > right || y < top || y > bottom) return;
    const inset = 48;
    const delta = Math.ceil(Math.max(0, y - bottom + inset) / 4)
      - Math.ceil(Math.max(0, top + inset - y) / 4);
    if (!delta) return;
    const before = scrollArea.scrollTop;
    scrollArea.scrollTop += delta;
    if (scrollArea.scrollTop !== before) {
      findDrop();
      frame = requestAnimationFrame(scroll);
    }
  }

  function finish(event) {
    if (drag?.pointerId !== event.pointerId) return;
    const { from } = drag;
    const dropped = event.type === "pointerup" && drag.active;
    if (dropped) {
      drag.x = event.clientX;
      drag.y = event.clientY;
    }
    const to = dropped ? findDrop() : from;
    drag = undefined;
    cancelAnimationFrame(frame);
    frame = undefined;
    list.classList.remove("chapter-dragging");
    showDrop(null);
    if (to !== from) move(from, to);
  }

  list.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest(".chapter-handle");
    if (!handle || drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const { pointerId, clientX: x, clientY: y } = event;
    drag = {
      pointerId, x, y, startY: y, active: false,
      from: Number(handle.closest("[data-chapter-row]").dataset.chapterRow),
      rows: [...list.querySelectorAll("[data-chapter-row]")],
    };
    list.setPointerCapture(pointerId);
  });
  list.addEventListener("pointermove", (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (!drag.active && Math.abs(drag.startY - drag.y) < 5) return;
    drag.active = true;
    list.classList.add("chapter-dragging");
    findDrop();
    if (frame === undefined) frame = requestAnimationFrame(scroll);
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"])
    list.addEventListener(type, finish);
}

function editChapters(book) {
  const edits = book.chapterEdits || {};
  let sort = edits.sort || (book.customOrder ? "manual" : "source");
  let descending = Boolean(edits.descending);
  let rows = sortChapterRows(book, chapterRows(book, edits), sort, descending);
  const previouslyRemoved = removedChapterFiles(book);
  const removed = new Set(book.files.filter((file) => previouslyRemoved.has(pathKey(file))));
  const embedded = embeddedRows(book, book.files, edits);
  const audioDetails = new Map(
    (book.tags?.audioFiles || []).map((entry) => [pathKey(entry.file), entry]),
  );
  const fileInfo = (file) => chapterFileInfo(file, book.folder, audioDetails.get(pathKey(file)));
  const modes = ["One per file"];
  if (book.detected === "Disc folders" || book.chapter === "Disc folders") modes.push("Disc folders");
  if (embedded.length) modes.push("Embedded");
  let source = modes.includes(chapterSource(book)) ? chapterSource(book) : modes[0];
  const selected = new Set();
  const fileTitles = new Map(edits.fileTitles || []);
  const control = (action, label, attributes = "") =>
    `<button type="button" data-chapter-action="${action}" ${attributes}>${label}</button>`;
  const iconControl = (action, symbol, tooltip, label, attributes = "") =>
    control(action, icon(symbol), `class="chapter-icon-button" title="${tooltip}" aria-label="${escapeText(label)}" ${attributes}`);
  const writeDraft = () => {
    form.elements.chapterDraft.value = JSON.stringify({
      source, sort, descending, rows, removed: [...removed],
      fileTitles: [...fileTitles],
      embedded: embedded.filter((row) => row.title || row.original !== row.sourceTitle).map(({
        file, chapterIndex, startSeconds, endSeconds, title, original,
      }) => ({ file, chapterIndex, startSeconds, endSeconds, title, original })),
    });
  };
  modal("Edit chapters", `<div class="chapter-editor">
    <div class="chapter-tools"><label>Chapter source<select id="chapterSource">${modes.map((mode) =>
      `<option value="${mode}" ${mode === source ? "selected" : ""}>${displayChapter(mode)}</option>`).join("")}</select></label>
    <div data-file-tools class="chapter-tools">
      <label>Order by<select id="chapterSort">${Object.entries(chapterSorts).map(([value, label]) =>
        `<option value="${value}" ${value === sort ? "selected" : ""}>${label}</option>`).join("")}</select></label>
      ${control("reverse", "Reverse order")}
      ${control("group", "Group selected", "hidden")}
    </div></div>
    <details class="chapter-bulk">
      <summary>Bulk rename tools</summary>
      <div class="chapter-bulk-tools">
        <section class="chapter-bulk-card">
          <h3>Find and replace</h3>
          <label>Find<input id="chapterFind" type="text"></label>
          <label>Replace with<input id="chapterReplace" type="text"></label>
          <label class="check"><input id="chapterCase" type="checkbox">Match case</label>
          ${control("replace", "Replace all")}
        </section>
        <section class="chapter-bulk-card">
          <h3>Number chapters</h3>
          <label>Starting number<input id="chapterFirst" inputmode="numeric" value="1"></label>
          <label>Template<input id="chapterNumberPattern" value="Chapter {n}" title="Use {n} for the number and {name} for the current name"></label>
          ${control("number", "Apply numbering")}
        </section>
        <section class="chapter-bulk-card">
          <h3>Add prefix or suffix</h3>
          <label>Prefix<input id="chapterPrefix"></label>
          <label>Suffix<input id="chapterSuffix"></label>
          ${control("affix", "Apply")}
        </section>
      </div>
    </details>
    <div class="chapter-tools"><div class="chapter-summary">
      <small data-chapter-status role="status"></small>
      <div data-chapter-shared-file hidden></div>
      </div>
      ${control("revert-all", "Revert all names")}</div>
    <div class="chapter-list"></div>
    <div class="chapter-context-menu" popover role="menu" aria-label="Chapter actions">
      ${control("group", "Group selected", 'role="menuitem"')}
    </div>
    <div data-removed-files></div>
    <input type="hidden" name="chapterDraft">
    </div>`, async ({ chapterDraft }) => {
    const { source, ...next } = JSON.parse(chapterDraft);
    const filesChanged = removed.size !== previouslyRemoved.size || [...removed].some((file) => !previouslyRemoved.has(pathKey(file)));
    if (activeId && book.id !== -1) {
      await saveLibrary(books.map((entry) => entry === book
        ? { ...book, chapter: source, chapterSourceChosen: true, chapterEdits: next, metadataCached: filesChanged ? false : book.metadataCached }
        : entry));
    }
    Object.assign(book, { chapter: source, chapterSourceChosen: true, chapterEdits: next });
    if (filesChanged) {
      inspected.delete(book);
      book.metadataCached = false;
      readErrors.delete(book);
      invalidateArtwork(book);
      await scheduleRead(book, true);
    }
    await refreshExisting();
  });
  const form = panel.querySelector("form");
  const list = form.querySelector(".chapter-list");
  const status = form.querySelector("[data-chapter-status]");
  const sharedFile = form.querySelector("[data-chapter-shared-file]");
  const fileTools = form.querySelector("[data-file-tools]");
  const contextMenu = form.querySelector(".chapter-context-menu");
  const removedFiles = form.querySelector("[data-removed-files]");
  const defaultTitle = (row) => fileChapterTitle(book, row.files[0], source);
  const updateButtons = () => {
    const find = (action) => form.querySelector(`[data-chapter-action="${action}"]`);
    const canGroup = source !== "Embedded" && selected.size >= 2;
    fileTools.querySelector('[data-chapter-action="group"]').hidden = !canGroup;
    if (!canGroup && contextMenu.matches(":popover-open")) contextMenu.hidePopover();
    find("reverse").disabled = sort === "manual";
    find("reverse").setAttribute("aria-pressed", String(descending && sort !== "manual"));
    find("replace").disabled = !form.querySelector("#chapterFind").value;
  };
  const renderRows = () => {
    const isEmbedded = source === "Embedded";
    const included = rows.flatMap((row) => row.files);
    const shown = visibleRows();
    const fallback = isEmbedded ? included.filter((file) => !embeddedByFile.has(file)) : [];
    const hasSharedFile = isEmbedded && included.length === 1 && shown.length > 1;
    sharedFile.hidden = !hasSharedFile;
    sharedFile.innerHTML = hasSharedFile ? fileInfo(included[0]) : "";
    fileTools.hidden = isEmbedded;
    removedFiles.hidden = !removed.size || isEmbedded;
    removedFiles.innerHTML = removed.size ? `<details><summary>${count(removed.size, "removed file")}</summary><ul>${[...removed].map((file, i) =>
      `<li>${escapeText(relativePath(file, book.folder))} ${control("restore", "Restore", `data-file-index="${i}"`)}</li>`,
    ).join("")}</ul></details>` : "";
    list.innerHTML = shown.map((row, i) => {
      const index = isEmbedded ? embedded.indexOf(row) : i;
      const original = isEmbedded ? row.original : defaultTitle(row);
      const name = escapeText(row.title || original);
      const label = `Chapter ${i + 1} name`;
      const manual = !isEmbedded && sort === "manual";
      return `<div class="chapter-row" data-chapter-row="${index}">
        <div class="chapter-row-head">
        ${isEmbedded ? `<small>${formatElapsedTime(row.startSeconds)} – ${formatElapsedTime(row.endSeconds)}</small>` :
          `<input data-chapter-select type="checkbox" aria-label="Select chapter ${i + 1}" ${selected.has(row) ? "checked" : ""}>
          ${manual ? '<span class="chapter-handle" title="Drag to reorder" aria-hidden="true">&#10303;</span>' : ""}`}
        <input data-chapter-title type="text" value="${name}" placeholder="${escapeText(original)}" aria-label="${label}">
        ${iconControl("revert", "undo", "Revert chapter name", `Revert chapter ${i + 1} name`)}
        ${manual ? control("up", "↑", `aria-label="Move chapter ${i + 1} up" ${i === 0 ? "disabled" : ""}`) +
          control("down", "↓", `aria-label="Move chapter ${i + 1} down" ${i === rows.length - 1 ? "disabled" : ""}`) : ""}
        ${!isEmbedded && row.files.length > 1 ? control("ungroup", "Ungroup") : ""}
        </div>
        ${isEmbedded ? (hasSharedFile ? "" : fileInfo(row.file)) :
          `<ul>${row.files.map((file, j) => `<li>${fileInfo(file)}
          ${iconControl("remove", "minusCircle", "Remove file from conversion", `Remove ${basename(file)} from conversion`,
            `data-file-index="${j}" ${included.length === 1 ? "disabled" : ""}`)}</li>`).join("")}</ul>`}
        </div>`;
    }).join("") + fallback.map((file) =>
      `<div class="chapter-row">${fileInfo(file)} <small>Uses its filename as the chapter title.</small></div>`,
    ).join("");
    status.textContent = count(shown.length + fallback.length, "chapter") + " · " + count(included.length, "file");
    if (readErrors.has(book)) status.textContent += " · Some audio details are unavailable.";
    updateButtons();
    writeDraft();
  };
  const currentRows = () => source === "Embedded" ? embedded : rows;
  const embeddedByFile = new Map();
  for (const row of embedded) {
    if (!embeddedByFile.has(row.file)) embeddedByFile.set(row.file, []);
    embeddedByFile.get(row.file).push(row);
  }
  const visibleRows = () => source === "Embedded"
    ? rows.flatMap((row) => row.files.flatMap((file) => embeddedByFile.get(file) || []))
    : rows;
  const originalTitle = (row) => source === "Embedded" ? row.original : defaultTitle(row);
  const rowIndex = (target) => Number(target.closest("[data-chapter-row]")?.dataset.chapterRow);
  const setTitle = (row, value) => {
    const original = originalTitle(row);
    row.title = value.trim() === original ? "" : value.trim();
  };
  const move = (from, to, action) => {
    if (from === to || !rows[from] || !rows[to]) return;
    const [row] = rows.splice(from, 1);
    rows.splice(to, 0, row);
    renderRows();
    const destination = list.querySelector(`[data-chapter-row="${to}"]`);
    const next = action && destination.querySelector(`[data-chapter-action="${action}"]:enabled`);
    (next || destination.querySelector("[data-chapter-title]"))?.focus({ preventScroll: !action });
  };
  form.addEventListener("input", ({ target }) => {
    if (target.matches("[data-chapter-title]")) {
      setTitle(currentRows()[rowIndex(target)], target.value);
      writeDraft();
    }
    if (target.id === "chapterFind") updateButtons();
  });
  form.addEventListener("change", ({ target }) => {
    if (target.id === "chapterSource") {
      source = target.value;
      selected.clear();
    } else if (target.id === "chapterSort") {
      sort = target.value;
      if (sort === "manual") descending = false;
      rows = sortChapterRows(book, rows, sort, descending);
    } else if (target.matches("[data-chapter-select]")) {
      const row = rows[rowIndex(target)];
      if (target.checked) selected.add(row);
      else selected.delete(row);
      updateButtons();
      return;
    } else return;
    renderRows();
  });
  form.addEventListener("click", (event) => {
    const target = event.target.closest("[data-chapter-action]");
    if (!target) return;
    const index = rowIndex(target);
    const row = currentRows()[index];
    const action = target.dataset.chapterAction;
    let focusIndex = index;
    switch (action) {
      case "up":
      case "down":
        move(index, index + (action === "up" ? -1 : 1), action);
        return;
      case "reverse":
        descending = !descending;
        rows = sortChapterRows(book, rows, sort, descending);
        break;
      case "group": {
        if (source === "Embedded" || selected.size < 2) return;
        const grouping = rows.filter((row) => selected.has(row));
        const first = rows.indexOf(grouping[0]);
        if (contextMenu.matches(":popover-open")) contextMenu.hidePopover();
        for (const row of grouping)
          if (row.files.length === 1) fileTitles.set(pathKey(row.files[0]), row.title);
        rows = rows.filter((row) => !selected.has(row));
        rows.splice(first, 0, { files: grouping.flatMap((row) => row.files), title: grouping[0].title });
        selected.clear();
        // Grouping may move nonadjacent files. Preserve the resulting playback order.
        sort = form.querySelector("#chapterSort").value = "manual";
        descending = false;
        focusIndex = first;
        break;
      }
      case "ungroup":
        selected.delete(row);
        rows.splice(index, 1, ...row.files.map((file) => ({
          files: [file], title: fileTitles.get(pathKey(file)) || "",
        })));
        rows = sortChapterRows(book, rows, sort, descending);
        break;
      case "remove":
        if (row.files.length === 1) fileTitles.set(pathKey(row.files[0]), row.title);
        removed.add(row.files.splice(Number(target.dataset.fileIndex), 1)[0]);
        if (!row.files.length) {
          selected.delete(row);
          rows.splice(index, 1);
        }
        rows = sortChapterRows(book, rows, sort, descending);
        break;
      case "restore": {
        const file = [...removed][Number(target.dataset.fileIndex)];
        removed.delete(file);
        rows = sortChapterRows(book, [...rows, {
          files: [file], title: fileTitles.get(pathKey(file)) || "",
        }], sort, descending);
        break;
      }
      case "revert":
        row.title = "";
        break;
      case "revert-all":
        for (const row of currentRows()) row.title = "";
        if (source !== "Embedded") fileTitles.clear();
        break;
      case "replace": {
        const query = form.querySelector("#chapterFind").value;
        const literal = Array.from(query, (char) => ".*+?^${}()|[]\\".includes(char) ? "\\" + char : char).join("");
        const pattern = new RegExp(literal, form.querySelector("#chapterCase").checked ? "g" : "gi");
        const replacement = form.querySelector("#chapterReplace").value;
        for (const row of visibleRows())
          setTitle(row, (row.title || originalTitle(row)).replace(pattern, () => replacement));
        break;
      }
      case "number": {
        const first = form.querySelector("#chapterFirst");
        const pattern = form.querySelector("#chapterNumberPattern").value;
        const items = visibleRows();
        const start = Number(first.value);
        if (!Number.isSafeInteger(start + items.length) || start < 1 || !pattern.trim()) {
          status.textContent = "Enter a positive whole number and a naming template.";
          return;
        }
        const width = Math.max(2, String(start + items.length - 1).length);
        items.forEach((row, i) => setTitle(row, pattern.replace(/\{(n|name)\}/g, (_, token) =>
          token === "n" ? String(start + i).padStart(width, "0") : row.title || originalTitle(row),
        )));
        break;
      }
      case "affix": {
        const prefix = form.querySelector("#chapterPrefix").value;
        const suffix = form.querySelector("#chapterSuffix").value;
        for (const row of visibleRows())
          setTitle(row, prefix + (row.title || originalTitle(row)) + suffix);
        break;
      }
    }
    renderRows();
    if (action === "revert" || action === "group")
      list.querySelector(`[data-chapter-row="${focusIndex}"] [data-chapter-title]`)?.focus();
    else if (["remove", "restore", "ungroup"].includes(action))
      (list.querySelector(`[data-chapter-row="${index}"] [data-chapter-title]`) ||
        list.querySelector("[data-chapter-title]"))?.focus();
  });
  list.addEventListener("contextmenu", (event) => {
    const row = event.target.closest("[data-chapter-row]");
    if (!row || source === "Embedded" || selected.size < 2) return;
    event.preventDefault();
    const { left, bottom } = row.getBoundingClientRect();
    if (!contextMenu.matches(":popover-open")) contextMenu.showPopover();
    contextMenu.style.left = Math.max(0, Math.min(
      event.clientX || left, window.innerWidth - contextMenu.offsetWidth,
    )) + "px";
    contextMenu.style.top = Math.max(0, Math.min(
      event.clientY || bottom, window.innerHeight - contextMenu.offsetHeight,
    )) + "px";
    contextMenu.querySelector("button").focus({ preventScroll: true });
  });
  bindChapterDrag(list, panel, move);
  renderRows();
  form.dataset.initial = formState(form);
}
