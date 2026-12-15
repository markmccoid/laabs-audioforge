function isAbsoluteOutputFolder(path) {
  return (
    !/[\x00-\x1f]/.test(path) &&
    /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+|\/(?!\/))/i.test(path)
  );
}

function outputFolderKey(path) {
  if (!path) return "";
  if (/^(?:[a-z]:|[\\/]{2})/i.test(path)) {
    return path.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  }
  return path.replace(/\/+$/, "") || "/";
}

function folderDisplayName(path, folders) {
  const base = basename(path) || "Output folder";
  const names = new Set(folders.map(({ name }) => name.toLowerCase()));
  let name = base;
  for (let i = 2; names.has(name.toLowerCase()); i++) name = `${base} (${i})`;
  return name;
}

function outputFolderOptions(destination) {
  const folders = (prefs.folders || [])
    .filter((folder) => folder?.name && isAbsoluteOutputFolder(folder.path))
    .map(({ name, path }, index) => ({ name, path, index }));
  if (
    isAbsoluteOutputFolder(destination) &&
    !folders.some(
      ({ path }) => outputFolderKey(path) === outputFolderKey(destination),
    )
  ) {
    folders.push({
      name: folderDisplayName(destination, folders),
      path: destination,
      index: folders.length,
    });
  }
  return folders;
}

function folderPickerOption({ name, path, index, title = path }, selected) {
  return `<option value="${escapeText(path)}" title="${escapeText(title)}"${index == null ? "" : ' data-folder-index="' + index + '"'}${selected ? " selected" : ""}>${escapeText(name)}</option>`;
}

function folderPickerButton(action, label, symbol = "") {
  return `<button type="button" data-folder-${action}>${symbol ? icon(symbol) : ""}${label}</button>`;
}

function savedOutputFolderRow({ name = "", path = "", index }) {
  return `<div class="saved-output-folder" data-folder-row="${index}">
    <div class="saved-output-fields">
      <label>Name<input name="savedFolderName${index}" data-folder-name value="${escapeText(name)}"></label>
      <label>Folder path<input name="savedFolderPath${index}" data-folder-path value="${escapeText(path)}" title="${escapeText(path)}" spellcheck="false"></label>
    </div>
    <div class="saved-output-actions">${folderPickerButton("browse-row", "Browse…", "folder")}${folderPickerButton("remove", "Remove")}</div>
  </div>`;
}

function folderMenu({
  app = false,
  destination = "",
  inherited = "",
  emptyLabel,
  source,
} = {}) {
  const folders = outputFolderOptions(destination);
  const inheritedPath = app
    ? ""
    : typeof inherited === "string"
      ? inherited
      : inherited?.destination || "";
  const fallbackFolder = folders.find(
    ({ path }) => outputFolderKey(path) === outputFolderKey(inheritedPath),
  );
  const fallbackName =
    inheritedPath === SOURCE_FOLDER
      ? SOURCE_FOLDER
      : fallbackFolder?.name || (inheritedPath ? basename(inheritedPath) : "");
  const emptyText =
    emptyLabel ||
    (app
      ? "No default folder"
      : fallbackName
        ? "Use default · " + fallbackName
        : "Use default");
  const selectedFolder = folders.find(
    ({ path }) => outputFolderKey(path) === outputFolderKey(destination),
  );
  const fallbackTitle =
    inheritedPath === SOURCE_FOLDER && source ? source : inheritedPath;
  let options =
    folderPickerOption({ name: emptyText, path: "", title: fallbackTitle }) +
    folders
      .map((folder) => folderPickerOption(folder, folder === selectedFolder))
      .join("");
  let title = selectedFolder?.path || fallbackTitle;
  if (source) {
    const selected = destination === SOURCE_FOLDER;
    options += folderPickerOption(
      { name: SOURCE_FOLDER, path: SOURCE_FOLDER, title: source },
      selected,
    );
    if (selected) title = source;
  }
  return { folders, options, title };
}

function outputRoot(book, destination) {
  return destination === SOURCE_FOLDER ? book.folder : destination;
}

function locationButton(action, path, label, tooltip) {
  return `<button type="button" class="text-link" data-do="${escapeText(action + ":" + path)}" title="${escapeText(tooltip || path)}">${icon("folder")}<span>${escapeText(label)}</span></button>`;
}

function outputRootLink(book, destination) {
  const root = outputRoot(book, destination);
  return root ? locationButton("openFolder", root, "Open output root") : "";
}

function finalPathPicker(book) {
  const { options, title } = folderMenu({
    destination: book.over.destination,
    inherited: settings({ ...book, over: {} }).destination,
    source: book.folder,
  });
  return `<label for="finalDestination"><small>FINAL PATH</small></label>
    <select id="finalDestination" title="${escapeText(title)}" aria-describedby="finalOutput">${options}<option value="browse">Browse…</option></select>
    <p id="finalOutput" aria-live="polite">${escapeText(output(book) || "Choose an output folder to continue.")}</p>
    ${outputRootLink(book, settings(book).destination)}`;
}

async function changeFinalPath(select) {
  const book = current();
  let path = select.value;
  if (path === "browse") {
    // Keep the current destination visible if the picker is canceled.
    select.selectedIndex = select.querySelector("option[selected]")?.index ?? 0;
    const initial = settings(book).destination;
    path = await chooseFolder(
      initial === SOURCE_FOLDER ? book.folder : initial,
    );
    if (!path || current() !== book || view !== "book") return;
  }
  if (path) book.over.destination = path;
  else delete book.over.destination;
  $("#finalPath").innerHTML = finalPathPicker(book);
  $("#finalDestination").focus({ preventScroll: true });
  if (!editing) return;
  await saveLibrary();
  await refreshBookOutputs(book);
  refresh();
}

function folderPicker({ app = false, label, ...config } = {}) {
  const { folders, title, options } = folderMenu({ app, ...config });

  return `<section class="output-folder-picker" data-output-folder-picker>
    <div class="output-folder-selection">
      <label>${escapeText(label || (app ? "Default output folder" : "Output folder"))}<select name="destination" title="${escapeText(title)}">${options}</select></label>
      ${app ? "" : folderPickerButton("browse", "Browse…", "folder")}
    </div>
    ${
      app
        ? `<fieldset class="saved-output-folders"><legend>Saved output folders</legend>
      <div data-folder-rows>${folders.map(savedOutputFolderRow).join("")}</div>
      ${folderPickerButton("add", "Add folder", "plus")}
    </fieldset>`
        : ""
    }
  </section>`;
}

function folderFormRows(form) {
  return [...form.querySelectorAll("[data-folder-row]")].map((row) => ({
    index: Number(row.dataset.folderRow),
    name: row.querySelector("[data-folder-name]").value.trim(),
    path: row.querySelector("[data-folder-path]").value.trim(),
  }));
}

function readFolders(form) {
  const paths = new Set();
  const names = new Set();
  return folderFormRows(form).map(({ name, path }) => {
    if (!name) throw new Error("Enter a name for each saved output folder.");
    if (!isAbsoluteOutputFolder(path))
      throw new Error(
        `Enter an absolute folder path for “${name}” or choose it with Browse.`,
      );
    const nameKey = name.toLowerCase();
    const pathKey = outputFolderKey(path);
    if (names.has(nameKey))
      throw new Error(`“${name}” is already used as a folder name.`);
    if (paths.has(pathKey))
      throw new Error(`“${name}” uses a folder path that is already saved.`);
    names.add(nameKey);
    paths.add(pathKey);
    return { name, path };
  });
}

function bindFolderPicker(form, { app = false, inherited = "" } = {}) {
  const picker = form.querySelector("[data-output-folder-picker]");
  if (!picker) return;
  const select = picker.querySelector("[name=destination]");
  const rows = picker.querySelector("[data-folder-rows]");
  const inheritedPath =
    typeof inherited === "string" ? inherited : inherited?.destination || "";
  let nextIndex = rows?.children.length || 0;
  let browsing = false;
  let preferredRow = select.selectedOptions[0]?.dataset.folderIndex;

  function updateTitle() {
    select.title = select.selectedOptions[0]?.title || "";
  }

  function syncOptions(activeIndex = preferredRow) {
    preferredRow = activeIndex;
    const fallback = select.options[0].cloneNode(true);
    select.replaceChildren(fallback);
    for (const folder of folderFormRows(form)) {
      const selected = String(folder.index) === activeIndex;
      if (!isAbsoluteOutputFolder(folder.path)) continue;
      select.insertAdjacentHTML(
        "beforeend",
        folderPickerOption(
          {
            ...folder,
            name: folder.name || basename(folder.path),
          },
          selected,
        ),
      );
    }
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function browse(button, initial, onChoose) {
    if (browsing) return;
    browsing = true;
    button.disabled = true;
    try {
      const path = await chooseFolder(
        isAbsoluteOutputFolder(initial) ? initial : undefined,
      );
      if (path && picker.isConnected && button.isConnected) onChoose(path);
    } catch (error) {
      if (picker.isConnected)
        showFormError(error instanceof Error ? error.message : String(error));
    } finally {
      browsing = false;
      button.disabled = false;
    }
  }

  select.addEventListener("change", (event) => {
    if (event.isTrusted) preferredRow = select.selectedOptions[0]?.dataset.folderIndex;
    updateTitle();
  });
  if (!app) {
    const browseButton = picker.querySelector("[data-folder-browse]");
    browseButton.addEventListener("click", () =>
      browse(browseButton, select.value || inheritedPath, (path) => {
        const listed = [...select.options];
        let option = listed.find(
          (item) => outputFolderKey(item.value) === outputFolderKey(path),
        );
        if (!option) {
          const name = folderDisplayName(
            path,
            listed.slice(1).map((item) => ({ name: item.text })),
          );
          select.insertAdjacentHTML(
            "beforeend",
            folderPickerOption({ name, path }, false),
          );
          option = select.options[select.options.length - 1];
        }
        select.value = option.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }),
    );
    return;
  }

  picker.addEventListener("input", ({ target }) => {
    if (target.matches("[data-folder-path]")) target.title = target.value;
    if (target.matches("[data-folder-name], [data-folder-path]")) {
      const row = target.closest("[data-folder-row]");
      syncOptions(preferredRow ?? (target.matches("[data-folder-path]") ? row.dataset.folderRow : undefined));
    }
  });
  picker.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.hasAttribute("data-folder-add")) {
      rows.insertAdjacentHTML(
        "beforeend",
        savedOutputFolderRow({ index: nextIndex++ }),
      );
      rows.lastElementChild.querySelector("[data-folder-name]").focus();
      return;
    }
    const row = button.closest("[data-folder-row]");
    if (!row) return;
    if (button.hasAttribute("data-folder-remove")) {
      const focus =
        row.nextElementSibling?.querySelector("[data-folder-name]") ||
        row.previousElementSibling?.querySelector("[data-folder-name]") ||
        picker.querySelector("[data-folder-add]");
      row.remove();
      if (row.dataset.folderRow === preferredRow) preferredRow = undefined;
      syncOptions();
      focus.focus();
    }
    if (button.hasAttribute("data-folder-browse-row")) {
      const pathInput = row.querySelector("[data-folder-path]");
      const nameInput = row.querySelector("[data-folder-name]");
      browse(button, pathInput.value.trim() || select.value, (path) => {
        pathInput.value = path;
        pathInput.title = path;
        if (!nameInput.value.trim())
          nameInput.value = folderDisplayName(path, folderFormRows(form));
        syncOptions(preferredRow ?? row.dataset.folderRow);
      });
    }
  });
}
