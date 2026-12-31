// Keep the picker independent of the book settings form, including its cancel state.
const covers = $("#covers");

function transferImage(data) {
  const file = [...data.files].find(
    (f) => /^image\//i.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name),
  );
  if (file) return file;
  // A linked image can carry the enclosing page as its URI. Prefer the image itself.
  const fragment = document.createElement("template");
  fragment.innerHTML = data.getData("text/html");
  const candidates = [
    fragment.content.querySelector("img")?.getAttribute("src"),
    ...data.getData("text/uri-list").split(/\r?\n/),
    data.getData("text/plain").trim(),
  ];
  return candidates.find((value) => /^(https:\/\/|data:image\/)/i.test(value));
}

function readCoverFile(file) {
  if (file.size > 12 * 1024 * 1024)
    throw Error("Choose an image smaller than 12 MB.");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () =>
      reject(
        Error("Could not read the dropped image. Try Copy image and Ctrl+V."),
      );
    reader.readAsDataURL(file);
  });
}

function openCoverPicker(book, staged, incoming) {
  if (covers.open) return;
  const original = staged?.path ?? book.coverPath ?? "";
  const query =
    staged?.query ??
    [book.title, settings(book).author].filter(Boolean).join(" ");
  covers.innerHTML = `
    <div class="art-heading"><h2 id="covers-title">Change cover</h2><span>Audible · Apple Books · Libro.fm</span></div>
    <section class="art-compare" aria-label="Quick cover comparison">
      <div class="art-compare-head"><small>QUICK COMPARE</small><span class="art-compare-status">Checking Audible, Apple Books &amp; Libro.fm…</span></div>
      <div class="art-compare-grid"></div>
    </section>
    <div class="art-search">
      <input type="search" placeholder="Book title, author or image URL" aria-label="Book title, author or image URL" autofocus>
      <button class="primary">${icon("search")} Search</button>
    </div>
    <div class="art-workspace">
      <div class="art-catalog">
        <div class="art-status" role="status"></div>
        <div class="art-grid"></div>
      </div>
      <section class="art-preview">
        <div class="art-frame"><img alt="Cover preview" hidden><span>${icon("book")}</span></div>
        <strong>Current cover</strong>
        <div class="art-dims"></div>
        <button class="art-restore">Restore original</button>
      </section>
    </div>
    <div class="art-drop"><span>Drop an image here or press <kbd>Ctrl</kbd> + <kbd>V</kbd> to paste</span>
      <button class="art-browse">${icon("folder")} Local file…</button></div>
    <div role="alert" class="form-error" hidden></div>
    <footer><button class="art-cancel">Cancel</button><button class="art-apply primary" disabled>Use cover</button></footer>`;
  const find = (s) => covers.querySelector(s);
  const input = find("input"),
    grid = find(".art-grid"),
    compareGrid = find(".art-compare-grid"),
    compareStatus = find(".art-compare-status"),
    status = find(".art-status"),
    error = find("[role=alert]"),
    apply = find(".art-apply"),
    restore = find(".art-restore"),
    img = find(".art-frame img"),
    cancel = find(".art-cancel");
  let path = original,
    image = staged?.image ?? customArt.get(book) ?? thumbnails.get(book),
    dims = staged ? staged.dims ?? null : coverDimensions(book) ?? null;
  let searchId = 0,
    pickId = 0,
    saving = false;
  const active = () => covers.open && input.isConnected;
  function message(value = "") {
    error.hidden = !value;
    error.textContent = value;
  }
  function showPreview(label) {
    img.hidden = !image;
    if (image) img.src = image;
    else img.removeAttribute("src");
    find(".art-frame span").hidden = !!image;
    find(".art-preview strong").textContent = label;
    find(".art-dims").innerHTML = formatCoverDimensions(dims);
    restore.hidden = !path;
    apply.disabled = path === original;
  }
  async function pick(source, local = false, result = null) {
    if (saving || !active()) return;
    const id = ++pickId;
    message();
    apply.disabled = true;
    find(".art-preview strong").textContent = "Reading image…";
    try {
      if (source instanceof File) source = await readCoverFile(source);
      if (!source)
        throw Error("Drop an image or paste a direct HTTPS image link.");
      const next = local ? source : await invoke("import_cover", { source });
      const preview = await invoke("preview_cover", { path: next });
      if (!active() || id !== pickId) return;
      path = next;
      image = typeof preview === "string" ? preview : preview.image;
      dims =
        preview && typeof preview === "object" && preview.width && preview.height
          ? { width: preview.width, height: preview.height }
          : null;
      grid
        .querySelector("[aria-pressed=true]")
        ?.setAttribute("aria-pressed", "false");
      result?.setAttribute("aria-pressed", "true");
    } catch (e) {
      if (active() && id === pickId) message(errorMessage(e));
    } finally {
      if (active() && id === pickId)
        showPreview(
          path === original
            ? "Current cover"
            : path
              ? "New cover"
              : "Original cover",
        );
    }
  }
  async function search() {
    const query = input.value.trim();
    if (/^(https:\/\/|data:image\/)/i.test(query)) return pick(query);
    const id = ++searchId;
    grid.replaceChildren();
    message();
    status.textContent = query
      ? "Searching Apple Books…"
      : "Enter a title or author to find covers.";
    if (!query) return;
    try {
      const results = await invoke("search_covers", { query });
      if (!active() || id !== searchId) return;
      status.textContent = results.length
        ? count(results.length, "result") + " · Select to preview"
        : "No matches. Try just the title or a different spelling.";
      for (const item of results) {
        const tile = document.createElement("button");
        tile.setAttribute("aria-pressed", "false");
        tile.title = [item.title, item.author].filter(Boolean).join(" · ");
        const thumb = document.createElement("img");
        thumb.alt = item.title;
        thumb.referrerPolicy = "no-referrer";
        thumb.src = item.url.replace("3000x3000bb", "200x200bb");
        const caption = document.createElement("span");
        caption.textContent = item.author || item.title;
        tile.append(thumb, caption);
        tile.onclick = () => pick(item.url, false, tile);
        grid.append(tile);
      }
    } catch (e) {
      if (active() && id === searchId)
        status.textContent =
          errorMessage(e) + " You can still paste an image or choose a file.";
    }
  }
  restore.onclick = () => {
    ++pickId;
    path = "";
    image = thumbnails.get(book);
    dims = coverDims.get(book) ?? null;
    grid
      .querySelector("[aria-pressed=true]")
      ?.setAttribute("aria-pressed", "false");
    message();
    showPreview("Original cover");
  };
  find(".art-search button").onclick = search;
  find(".art-browse").onclick = async () => {
    try {
      const chosen = await native.dialog.open({
        title: "Choose output cover",
        multiple: false,
        filters: [
          { name: "Cover images", extensions: ["jpg", "jpeg", "png", "webp"] },
        ],
      });
      if (chosen) await pick(chosen, true);
    } catch (e) {
      if (active()) message(errorMessage(e));
    }
  };
  cancel.onclick = () => {
    if (saving) return;
    if (path !== original) discard.showModal();
    else covers.close();
  };
  covers.oncancel = (event) => {
    event.preventDefault();
    cancel.click();
  };
  covers.onkeydown = (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    if (event.ctrlKey || event.target === input || event.target === apply) {
      event.preventDefault();
      if (!event.repeat && event.ctrlKey) apply.click();
      else if (!event.repeat && event.target === input) search();
    }
  };
  apply.onclick = async () => {
    if (saving || apply.disabled) return;
    saving = true;
    covers.inert = true;
    try {
      if (staged) staged.apply(path, image, dims);
      else {
        if (book.id !== -1 && activeId)
          await saveLibrary(
            books.map((b) => (b === book ? { ...b, coverPath: path } : b)),
          );
        book.coverPath = path;
        if (path) {
          customArt.set(book, image);
          customArtDims.set(book, dims);
        } else {
          customArt.delete(book);
          customArtDims.delete(book);
        }
        if (inspected.has(book)) readErrors.delete(book);
        render();
      }
      covers.close();
    } catch (e) {
      message(errorMessage(e));
    } finally {
      saving = false;
      covers.inert = false;
    }
  };
  async function loadQuickCompare() {
    const s = settings(book);
    const currentImg = staged?.image ?? customArt.get(book) ?? thumbnails.get(book);
    const currentDims = staged ? staged.dims ?? null : coverDimensions(book) ?? null;
    const currentArea =
      currentDims?.width && currentDims?.height
        ? currentDims.width * currentDims.height
        : 0;
    const renderCompare = (items) => {
      if (!active()) return;
      const best = items
        .filter((item) => item.status === "found" && item.width && item.height)
        .filter((item) => item.width * item.height > currentArea)
        .sort((a, b) => b.width * b.height - a.width * a.height)[0];
      compareGrid.replaceChildren();
      const nowCard = document.createElement("div");
      nowCard.className = "art-compare-card is-now";
      nowCard.innerHTML = `<div class="art-compare-thumb">${currentImg ? `<img src="${currentImg}" alt="Current cover">` : `<span>${icon("book")}</span>`}</div><strong>Now</strong>${formatCoverDimensions(currentDims) || '<span class="cover-dims">Current</span>'}`;
      compareGrid.append(nowCard);
      for (const item of items) {
        const isFound = item.status === "found" && item.path && item.preview;
        const card = document.createElement(isFound ? "button" : "div");
        card.className = "art-compare-card" + (best === item ? " is-best" : "");
        if (isFound) {
          card.type = "button";
          card.setAttribute("aria-pressed", path === item.path ? "true" : "false");
          const itemDims =
            item.width && item.height
              ? { width: item.width, height: item.height }
              : null;
          card.innerHTML = `<div class="art-compare-thumb"><img src="${item.preview}" alt="${escapeText(item.label)} cover">${best === item ? '<span class="art-best-tag">Sharpest</span>' : ""}</div><strong>${escapeText(item.label)}</strong>${formatCoverDimensions(itemDims)}`;
          card.onclick = () => {
            ++pickId;
            path = item.path;
            image = item.preview;
            dims = itemDims;
            covers
              .querySelectorAll("[aria-pressed=true]")
              .forEach((n) => n.setAttribute("aria-pressed", "false"));
            card.setAttribute("aria-pressed", "true");
            message();
            showPreview(item.label + " cover");
          };
        } else {
          card.innerHTML = `<div class="art-compare-thumb is-empty"><span>${escapeText(item.message || "Not found")}</span></div><strong>${escapeText(item.label)}</strong><span class="cover-dims">${item.status === "waiting" ? "Checking…" : "Unavailable"}</span>`;
        }
        compareGrid.append(card);
      }
      if (items.some((item) => item.status === "waiting")) {
        compareStatus.textContent = "Checking Audible, Apple Books & Libro.fm…";
      } else if (best) {
        compareStatus.textContent = `${best.label} has a sharper cover (${best.width} × ${best.height} px)`;
      } else if (items.some((item) => item.status === "found")) {
        compareStatus.textContent = "Click any source to preview";
      } else {
        compareStatus.textContent = "No automatic matches — search below or drop an image";
      }
    };
    renderCompare([
      { source: "audible", label: "Audible", status: "waiting", message: "Checking…" },
      { source: "apple", label: "Apple Books", status: "waiting", message: "Checking…" },
      { source: "libro", label: "Libro.fm", status: "waiting", message: "Checking…" },
    ]);
    try {
      const region = localStorage.getItem("audioforge.region") || "us";
      const items = await invoke("fetch_better_covers", {
        title: book.title || "",
        author: s.author || "",
        asin: book.asin ?? book.tags?.asin ?? "",
        isbn: book.isbn ?? book.tags?.isbn ?? "",
        region,
      });
      if (!active()) return;
      renderCompare(Array.isArray(items) ? items : []);
    } catch {
      if (active()) {
        compareStatus.textContent = "Quick compare unavailable — search below or drop an image";
      }
    }
  }
  input.value = query;
  showPreview("Current cover");
  covers.showModal();
  input.select();
  covers.receive = pick;
  loadQuickCompare();
  if (incoming) {
    status.textContent = "Search for more covers above.";
    pick(incoming);
  } else search();
}

function canReceiveCover() {
  return (
    !discard.open &&
    (covers.open || (!panel.open && view === "book" && current()))
  );
}
document.addEventListener("dragover", (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = canReceiveCover() ? "copy" : "none";
  if (covers.open) covers.classList.add("dragging");
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) covers.classList.remove("dragging");
});
for (const type of ["paste", "drop"])
  document.addEventListener(type, (event) => {
    const drop = type === "drop";
    if (drop) {
      event.preventDefault();
      covers.classList.remove("dragging");
    }
    if (!canReceiveCover()) return;
    const source = transferImage(
      drop ? event.dataTransfer : event.clipboardData,
    );
    if (!source && !drop) return;
    event.preventDefault();
    if (covers.open) covers.receive(source);
    else if (source) openCoverPicker(current(), null, source);
    else notify("Drop an image or a direct HTTPS image link.");
  });
