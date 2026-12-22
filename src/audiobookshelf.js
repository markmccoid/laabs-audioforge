let audiobookshelfIndex;
let audiobookshelfMatchesBySource;
const folderTemplates = new Map();

function setAudiobookshelfIndex(index) {
  audiobookshelfIndex = index ?? { version: 1, roots: [], matches: [] };
  audiobookshelfMatchesBySource = new Map();
  folderTemplates.clear();
  for (const match of audiobookshelfIndex.matches) {
    if (!audiobookshelfMatchesBySource.has(match.source))
      audiobookshelfMatchesBySource.set(match.source, []);
    audiobookshelfMatchesBySource.get(match.source).push(match);
  }
}

const audiobookshelfRootKey = (path) => pathKey(path).replace(/\\+$/, "");
const audiobookshelfSource = (book) =>
  pathKey(book.source || (book.folderSource ? book.folder : book.files[0]) || book.folder || "");

function audiobookshelfBookTokens(book) {
  const effective = settings(book);
  const displayedTitle = String(effective.title ?? book.title ?? "").trim();
  const tokens = namingTokens(book, effective);
  if (!displayedTitle && !String(book.originalTitle ?? "").trim()) tokens.title = "";
  return [tokens, { ...tokens, title: displayedTitle }];
}

function recursiveFolderTemplate(template) {
  const segments = validateNamingPattern(template).split(/[\\/]+/).filter(Boolean);
  const author = segments.findIndex((segment) => /\{\s*author\s*\}/i.test(segment));
  const title = segments.at(-1);
  if (author < 0 || author >= segments.length - 1 || !/\{\s*title\s*\}/i.test(title)) return "";
  return [...segments.slice(0, author + 1), title].join("/");
}

function audiobookshelfTemplatePaths(template, tokenVariants, recursive = false) {
  if (recursive) template = recursiveFolderTemplate(template);
  if (!template) return [];
  if (!folderTemplates.has(template)) folderTemplates.set(template, compileFolderTemplate(template));
  const resolve = folderTemplates.get(template);
  return [...new Set(tokenVariants.map(resolve).filter(Boolean))];
}

function audiobookshelfFolders(book) {
  if (!book || book.id === -1 || !activeId) return [];
  const matches = audiobookshelfMatchesBySource?.get(audiobookshelfSource(book));
  if (!matches?.length) return [];
  const tokens = audiobookshelfBookTokens(book);
  const eligible = matches.filter(({ relative, template, recursive }) =>
    audiobookshelfTemplatePaths(template, tokens, recursive).some((candidate) => pathKey(candidate) === pathKey(relative)));
  return [...new Map(eligible.map(({ path }) => [pathKey(path), path])).values()];
}

async function openAudiobookshelfFolders(book) {
  const folders = audiobookshelfFolders(book);
  if (folders.length === 1) {
    await invoke("open_folder", { path: folders[0] });
  } else if (folders.length > 1) {
    modal("On Audiobookshelf", folders.map((path) =>
      `<p>${locationButton("openFolder", path, path, "Open Audiobookshelf folder")}</p>`).join(""));
  }
}

function readAudiobookshelfRoots(form) {
  const roots = new Set();
  return Array.from(form.querySelectorAll(".audiobookshelf-root"), (row) => {
    const path = row.querySelector("input").value.trim();
    const templates = [...new Set(row.querySelector("textarea").value.split(/\r?\n/).map((value) => value.trim()).filter(Boolean))];
    if (!/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+|\/[^/])/i.test(path))
      throw new Error("Enter an absolute root path such as Z:\\Audiobooks or \\\\NAS\\Audiobooks.");
    if (roots.has(audiobookshelfRootKey(path))) throw new Error("Enter each root folder once.");
    roots.add(audiobookshelfRootKey(path));
    if (!templates.length) throw new Error(`Enter at least one folder template for ${path}.`);
    templates.forEach(compileFolderTemplate);
    return { path, templates };
  });
}

async function scanAudiobookshelf(roots, targeted, catalog, isCurrent, progress) {
  const pending = catalog.filter((book) => !book.tags && !readErrors.has(book));
  for (let start = 0; start < pending.length; start += 24) {
    progress(`Reading source metadata (${start} of ${pending.length})…`);
    await Promise.all(pending.slice(start, start + 24).map((book) => scheduleRead(book)));
    if (!isCurrent()) return;
  }
  const candidates = catalog.filter((book) => book.tags || inspected.has(book)).map((book) => ({
    source: audiobookshelfSource(book), title: book.title, tokens: audiobookshelfBookTokens(book),
  }));
  const checked = new Set(candidates.filter(({ source }) => targeted.has(source)).map(({ source }) => source));
  const hitsByPath = new Map();
  const successful = new Set();
  const unreachable = [];
  for (const { path, templates } of roots) {
    progress(`Checking ${path}…`);
    const claims = new Map();
    const recursiveClaims = new Map();
    for (const { source, title, tokens } of candidates) {
      for (const template of templates) {
        for (const [lookup, recursive] of [[claims, false], [recursiveClaims, true]]) {
          for (const relative of audiobookshelfTemplatePaths(template, tokens, recursive)) {
            const key = pathKey(relative);
            if (!lookup.has(key)) lookup.set(key, { relative, owners: new Map() });
            const { owners } = lookup.get(key);
            if (!owners.has(source)) owners.set(source, { title, templates: new Set() });
            owners.get(source).templates.add(template);
          }
        }
      }
    }
    const paths = [...claims.values()]
      .filter(({ owners }) => [...owners.keys()].some((source) => checked.has(source)))
      .map(({ relative }) => relative);
    const rootKey = audiobookshelfRootKey(path);
    const rootHits = [];
    try {
      const found = await invoke("match_audiobookshelf_folders", { root: path, paths });
      if (!isCurrent()) return;
      const exactSources = new Set();
      for (const [relative, folder] of Object.entries(found)) {
        const { owners } = claims.get(pathKey(relative));
        for (const source of owners.keys()) exactSources.add(source);
        rootHits.push({ root: rootKey, relative, path: folder, owners });
      }
      const fallbackPaths = [...recursiveClaims.values()]
        .filter(({ owners }) => [...owners.keys()].some((source) => checked.has(source) && !exactSources.has(source)))
        .map(({ relative }) => relative);
      if (fallbackPaths.length) {
        progress(`Searching author subfolders in ${path}.`);
        const nested = await invoke("match_audiobookshelf_subfolders", { root: path, paths: fallbackPaths });
        for (const [relative, folders] of Object.entries(nested)) {
          const { owners } = recursiveClaims.get(pathKey(relative));
          for (const folder of folders) {
            rootHits.push({ root: rootKey, relative, path: folder, owners, recursive: true });
            // A different template may explicitly name the discovered folder.
            const exact = claims.get(pathKey(folder).slice(rootKey.length + 1));
            if (exact) rootHits.push({ root: rootKey, relative: exact.relative, path: folder, owners: exact.owners });
          }
        }
      }
    } catch (error) {
      unreachable.push({ path, message: errorMessage(error) });
      if (!isCurrent()) return;
      continue;
    }
    if (!isCurrent()) return;
    successful.add(rootKey);
    for (const hit of rootHits) {
      const key = pathKey(hit.path);
      if (!hitsByPath.has(key)) hitsByPath.set(key, []);
      hitsByPath.get(key).push(hit);
    }
  }
  const matched = [];
  const ambiguous = [];
  for (const hits of hitsByPath.values()) {
    const claimants = new Map(hits.flatMap(({ owners }) => [...owners]));
    if (claimants.size > 1) {
      ambiguous.push({ path: hits[0].path, titles: [...claimants.values()].map(({ title }) => title) });
      continue;
    }
    for (const { owners, ...hit } of hits) {
      const [[source, owner]] = owners;
      for (const template of owner.templates)
        matched.push({ ...hit, source, template, title: owner.title });
    }
  }
  return { matched, ambiguous, checked, successful, unreachable, unread: targeted.size - checked.size };
}

function updatedAudiobookshelfIndex(roots, previous, scan) {
  const configured = new Set(roots.map(({ path }) => audiobookshelfRootKey(path)));
  const collisions = new Set(scan?.ambiguous.map(({ path }) => pathKey(path)));
  const retained = previous.matches.filter(({ root, source, path }) =>
    configured.has(root) &&
    !(scan?.successful.has(root) && scan.checked.has(source)) &&
    !collisions.has(pathKey(path)));
  const matched = scan?.matched.map(({ title, ...match }) => match) ?? [];
  return { version: 1, roots, matches: [...retained, ...matched] };
}

function openAudiobookshelfScan() {
  const dialog = $("#audiobookshelf-scan");
  const id = activeId;
  const catalog = books;
  let preview;
  let saving = false;
  let running = false;
  dialog.innerHTML = `<form class="audiobookshelf-form">
    <h2 id="audiobookshelf-title">Find on Audiobookshelf</h2>
    <p>Enter one folder template per line, such as <code>{author}/{title}</code>. If the exact path is missing, AudioForge searches the author folder and its subfolders, ignoring year prefixes, abridged or unabridged labels, and trailing series tags in square brackets.</p>
    <div class="audiobookshelf-roots"></div>
    <div class="line"><button type="button" data-scan="add">Add root</button>
      <label>Scan scope<select name="scope">${options(["All books", ...groupNames()], "All books")}</select></label></div>
    <p data-scan-status role="status" hidden></p>
    <p class="form-error" data-scan-error role="alert" hidden></p>
    <div data-scan-preview></div>
    <footer><button type="button" data-scan="close">Close</button>
      <button type="button" data-scan="save">Save roots</button>
      <button type="submit" class="primary">Scan folders</button>
      <button type="button" class="primary" data-scan="apply" hidden>Apply results</button></footer>
  </form>`;
  const form = dialog.querySelector("form");
  const rootList = form.querySelector(".audiobookshelf-roots");
  const resultsArea = form.querySelector("[data-scan-preview]");
  const apply = form.querySelector('[data-scan="apply"]');
  const isCurrent = () => dialog.open && dialog.contains(form) && id === activeId && catalog === books;
  const message = (selector, value) => {
    const node = form.querySelector(selector);
    node.textContent = value;
    node.hidden = !value;
  };
  const progress = (value) => message("[data-scan-status]", value);
  const error = (value) => message("[data-scan-error]", value);
  const clearPreview = () => {
    preview = null;
    resultsArea.replaceChildren();
    apply.hidden = true;
    error("");
  };
  const addRoot = ({ path = "", templates = ["{author}/{title}"] } = {}) => {
    rootList.insertAdjacentHTML("beforeend", `<section class="audiobookshelf-root">
      <div class="audiobookshelf-path"><label>Root folder<input spellcheck="false" value="${escapeText(path)}"></label>
        <button type="button" data-scan="browse">Browse…</button><button type="button" data-scan="remove">Remove root</button></div>
      <label>Folder templates<textarea rows="2" spellcheck="false">${escapeText(templates.join("\n"))}</textarea></label>
    </section>`);
    return rootList.lastElementChild;
  };
  const setControls = () => {
    for (const item of form.elements)
      item.disabled = item.dataset.scan === "close" ? saving : running || saving;
    dialog.setAttribute("closedby", saving ? "none" : "any");
  };
  const savedRoots = audiobookshelfIndex.roots;
  if (savedRoots.length) savedRoots.forEach(addRoot);
  else addRoot();

  async function save(roots, scan) {
    saving = true;
    setControls();
    try {
      const index = updatedAudiobookshelfIndex(roots, audiobookshelfIndex, scan);
      if (scan) await saveLibrary();
      else await projectWrites.catch(() => {});
      await invoke("save_audiobookshelf_index", { id, index });
      if (id === activeId) {
        setAudiobookshelfIndex(index);
        render();
      }
      if (dialog.contains(form) && dialog.open) dialog.close();
      notify(scan ? "Audiobookshelf scan results applied." : "Audiobookshelf roots saved.");
    } finally {
      saving = false;
      setControls();
    }
  }

  form.addEventListener("input", clearPreview);
  form.addEventListener("click", async (event) => {
    const action = event.target.closest("[data-scan]")?.dataset.scan;
    if (!action) return;
    if (action === "close" && !saving) return dialog.close();
    if (running || saving || !isCurrent()) return;
    const row = event.target.closest(".audiobookshelf-root");
    try {
      if (action === "add") addRoot().querySelector("input").focus();
      if (action === "remove") row.remove();
      if (action === "browse") {
        const input = row.querySelector("input");
        const chosen = await chooseFolder(input.value.trim());
        if (!chosen || !isCurrent() || running || saving || !form.contains(input)) return;
        input.value = chosen;
      }
      if (action === "apply" && preview) return await save(preview.roots, preview.scan);
      if (action === "save") return await save(readAudiobookshelfRoots(form));
      clearPreview();
    } catch (problem) {
      error(errorMessage(problem));
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (running || saving || !isCurrent()) return;
    clearPreview();
    try {
      const roots = readAudiobookshelfRoots(form);
      if (!roots.length) throw new Error("Add at least one root folder to scan.");
      const scope = form.elements.scope.value;
      const targeted = new Set(catalog.filter((book) => scope === "All books" || book.group === scope)
        .map(audiobookshelfSource));
      if (!targeted.size) throw new Error("There are no books in the selected scope.");
      running = true;
      setControls();
      const scan = await scanAudiobookshelf(roots, targeted, catalog, isCurrent, progress);
      if (!scan || !isCurrent()) return;
      preview = { roots, scan };
      showAudiobookshelfPreview(resultsArea, scan);
      apply.hidden = !scan.successful.size;
    } catch (problem) {
      error(errorMessage(problem));
    } finally {
      progress("");
      running = false;
      if (dialog.contains(form)) setControls();
    }
  });
  dialog.showModal();
}

function showAudiobookshelfPreview(container, scan) {
  const matches = new Map();
  for (const match of scan.matched) matches.set(`${match.source}\0${pathKey(match.path)}`, match);
  const bookCount = new Set(scan.matched.map(({ source }) => source)).size;
  const rows = [
    ...scan.ambiguous.map(({ titles, path }) => ({ title: `Ambiguous · ${titles.join(" / ")}`, path })),
    ...matches.values(),
  ];
  const checkedCount = scan.successful.size ? scan.checked.size : 0;
  container.innerHTML = `<p><strong>${count(bookCount, "matched book")}</strong> · ${count(scan.ambiguous.length, "ambiguous folder")} · ${count(checkedCount, "book")} checked</p>
    ${scan.unread ? `<p>${count(scan.unread, "book")} skipped because source metadata was unavailable.</p>` : ""}
    ${scan.unreachable.length ? `<p>Saved matches were kept for roots that could not be checked.</p><ul>${scan.unreachable.map(({ message }) => `<li>${escapeText(message)}</li>`).join("")}</ul>` : ""}
    ${rows.length ? '<ul class="audiobookshelf-preview"></ul><button type="button" data-more>Show more paths</button>' : ""}`;
  if (!rows.length) return;
  const list = container.querySelector("ul.audiobookshelf-preview");
  const more = container.querySelector("[data-more]");
  const append = () => {
    const start = list.childElementCount;
    list.insertAdjacentHTML("beforeend", rows.slice(start, start + 40).map(({ title, path }) =>
      `<li><strong>${escapeText(title)}</strong><span>${escapeText(path)}</span></li>`).join(""));
    more.hidden = list.childElementCount >= rows.length;
  };
  more.addEventListener("click", append);
  append();
}
