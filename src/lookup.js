// Online metadata lookup (Audible catalog + Audnexus) with duration/narrator
// matching and selective Now-vs-New field diff apply.
(function attachLookup(global) {
  const REGIONS = [
    ["us", "US (.com)"],
    ["uk", "UK (.co.uk)"],
    ["ca", "CA (.ca)"],
    ["au", "AU (.com.au)"],
    ["de", "DE (.de)"],
    ["fr", "FR (.fr)"],
    ["es", "ES (.es)"],
    ["it", "IT (.it)"],
    ["jp", "JP (.co.jp)"],
    ["in", "IN (.in)"],
  ];

  const FIELDS = [
    { key: "title", label: "Title" },
    { key: "author", label: "Author" },
    { key: "narrator", label: "Narrator" },
    { key: "series", label: "Series" },
    { key: "genre", label: "Genre" },
    { key: "tags", label: "Tags" },
    { key: "year", label: "Year" },
    { key: "publisher", label: "Publisher" },
    { key: "identifiers", label: "ASIN / ISBN" },
    { key: "description", label: "Description" },
  ];

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "";
    const mins = Math.round(seconds / 60);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m`;
  }

  function describeDurationDiff(localSeconds, remoteSeconds) {
    if (!Number.isFinite(remoteSeconds) || remoteSeconds <= 0) {
      return { text: "Unknown", match: null };
    }
    const len = formatDuration(remoteSeconds);
    if (!Number.isFinite(localSeconds) || localSeconds <= 0) {
      return { text: len, match: null };
    }
    const diff = remoteSeconds - localSeconds;
    if (Math.abs(diff) <= 120) {
      return { text: `${len} · Same length`, match: true };
    }
    const delta = formatDuration(Math.abs(diff));
    return {
      text: `${len} · ${delta} ${diff > 0 ? "longer" : "shorter"}`,
      match: false,
    };
  }

  function normalizeName(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function narratorMatches(localNarrator, remoteNarrators) {
    const local = normalizeName(localNarrator);
    if (!local || !remoteNarrators?.length) return null;
    return remoteNarrators.some((name) => {
      const candidate = normalizeName(name);
      return candidate && (local.includes(candidate) || candidate.includes(local));
    });
  }

  function currentFieldValue(book, key, resolvedAuthor = "", resolvedGenre = "") {
    const tags = book?.tags || {};
    switch (key) {
      case "title":
        return String(book?.title || "").trim();
      case "author":
        return String(resolvedAuthor || book?.over?.author || tags.author || "").trim();
      case "narrator":
        return String(book?.narrator ?? tags.narrator ?? "").trim();
      case "series": {
        const s = String(book?.seriesTitle ?? tags.seriesTitle ?? "").trim();
        const p = String(book?.seriesPart ?? tags.seriesPart ?? "").trim();
        return [s, p ? `#${p}` : ""].filter(Boolean).join(" ");
      }
      case "genre":
        return String(resolvedGenre || book?.over?.genre || tags.genre || "").trim();
      case "tags":
        return String(book?.bookTags ?? "").trim();
      case "year":
        return String(book?.year ?? tags.year ?? "").trim();
      case "publisher":
        return String(book?.publisher ?? tags.publisher ?? "").trim();
      case "identifiers": {
        const asin = String(book?.asin ?? tags.asin ?? "").trim();
        const isbn = String(book?.isbn ?? tags.isbn ?? "").trim();
        return [asin, isbn ? `ISBN ${isbn}` : ""].filter(Boolean).join(" · ");
      }
      case "description":
        return String(book?.description ?? tags.description ?? "").trim();
      default:
        return "";
    }
  }

  function proposedFieldValue(candidate, key) {
    if (!candidate) return "";
    switch (key) {
      case "title":
        return candidate.subtitle
          ? `${candidate.title}: ${candidate.subtitle}`
          : candidate.title || "";
      case "author":
        return (candidate.authors || []).join(", ");
      case "narrator":
        return (candidate.narrators || []).join(", ");
      case "series":
        return [
          candidate.seriesTitle || "",
          candidate.seriesPart ? `#${candidate.seriesPart}` : "",
        ]
          .filter(Boolean)
          .join(" ");
      case "genre":
        return (candidate.genres || []).join("; ");
      case "tags":
        return (candidate.tags || []).join(", ");
      case "year":
        return candidate.year || "";
      case "publisher":
        return candidate.publisher || "";
      case "identifiers":
        return [
          candidate.asin || "",
          candidate.isbn ? `ISBN ${candidate.isbn}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
      case "description":
        return candidate.description || "";
      default:
        return "";
    }
  }

  function computeLookupDiff(book, candidate, resolvedAuthor = "", resolvedGenre = "") {
    const changes = [];
    const same = [];
    for (const field of FIELDS) {
      const proposed = proposedFieldValue(candidate, field.key).trim();
      if (!proposed) continue;
      const current = currentFieldValue(book, field.key, resolvedAuthor, resolvedGenre).trim();
      if (current === proposed) {
        same.push(field.label);
      } else {
        changes.push({
          key: field.key,
          label: field.label,
          current,
          proposed,
          // Auto-select only missing fields; never silently overwrite existing user data.
          checked: !current,
        });
      }
    }
    return { changes, same };
  }

  function snapshotFieldBeforeApply(book, key, resolvedAuthor = "", resolvedGenre = "") {
    const tags = book?.tags || {};
    const display = currentFieldValue(book, key, resolvedAuthor, resolvedGenre);
    switch (key) {
      case "title":
        return {
          title: book.title,
          editedTitle: Boolean(book.editedTitle),
          display,
        };
      case "author":
      case "genre":
        return {
          hasOver: Boolean(book.over && Object.hasOwn(book.over, key)),
          value: book.over?.[key],
          display,
        };
      case "tags":
        return {
          hasProp: Object.hasOwn(book, "bookTags"),
          value: book.bookTags,
          display,
        };
      case "series":
        return {
          hasTitle: Object.hasOwn(book, "seriesTitle"),
          title: book.seriesTitle,
          hasPart: Object.hasOwn(book, "seriesPart"),
          part: book.seriesPart,
          display,
        };
      case "identifiers":
        return {
          hasAsin: Object.hasOwn(book, "asin"),
          asin: book.asin,
          hasIsbn: Object.hasOwn(book, "isbn"),
          isbn: book.isbn,
          display,
        };
      case "cover":
        return {
          coverPath: book.coverPath || "",
          display: book.coverPath ? "Custom cover" : "Original cover",
        };
      default:
        return {
          hasProp: Object.hasOwn(book, key),
          value: book[key],
          display: display || String(tags[key] || ""),
        };
    }
  }

  function recordLookupBackup(book, candidate, selectedKeys, resolvedAuthor = "", resolvedGenre = "") {
    const existing = book.onlineBackup?.fields || {};
    const nextFields = { ...existing };
    for (const key of selectedKeys) {
      const fieldMeta =
        key === "cover"
          ? { label: "Cover" }
          : FIELDS.find((f) => f.key === key) || { label: key };
      const applied =
        key === "cover"
          ? "Audible cover"
          : proposedFieldValue(candidate, key).trim();
      if (!applied) continue;
      // Preserve the original pre-lookup snapshot if this field was already backed up.
      const prev =
        existing[key]?.prev ??
        snapshotFieldBeforeApply(book, key, resolvedAuthor, resolvedGenre);
      nextFields[key] = {
        label: fieldMeta.label,
        prev,
        applied,
      };
    }
    if (Object.keys(nextFields).length) {
      book.onlineBackup = {
        asin: candidate.asin || "",
        title: candidate.title || "",
        appliedAt: Date.now(),
        fields: nextFields,
      };
    }
  }

  function revertLookupField(book, key) {
    const entry = book?.onlineBackup?.fields?.[key];
    if (!entry) return false;
    const prev = entry.prev || {};
    switch (key) {
      case "title":
        book.title = prev.title ?? book.title;
        if (prev.editedTitle) book.editedTitle = true;
        else delete book.editedTitle;
        break;
      case "author":
      case "genre":
        if (prev.hasOver) {
          book.over = { ...(book.over || {}), [key]: prev.value };
        } else if (book.over) {
          delete book.over[key];
        }
        break;
      case "tags":
        if (prev.hasProp) book.bookTags = prev.value;
        else delete book.bookTags;
        break;
      case "series":
        if (prev.hasTitle) book.seriesTitle = prev.title;
        else delete book.seriesTitle;
        if (prev.hasPart) book.seriesPart = prev.part;
        else delete book.seriesPart;
        break;
      case "identifiers":
        if (prev.hasAsin) book.asin = prev.asin;
        else delete book.asin;
        if (prev.hasIsbn) book.isbn = prev.isbn;
        else delete book.isbn;
        break;
      case "cover":
        book.coverPath = prev.coverPath || "";
        if (typeof customArt !== "undefined") customArt.delete(book);
        if (typeof customArtDims !== "undefined") customArtDims.delete(book);
        break;
      default:
        if (prev.hasProp) book[key] = prev.value;
        else delete book[key];
        break;
    }
    delete book.onlineBackup.fields[key];
    if (!Object.keys(book.onlineBackup.fields).length) {
      delete book.onlineBackup;
    }
    return true;
  }

  function revertAllLookupChanges(book) {
    const keys = Object.keys(book?.onlineBackup?.fields || {});
    if (!keys.length) return 0;
    for (const key of keys) revertLookupField(book, key);
    return keys.length;
  }

  function applyLookupSelection(
    book,
    candidate,
    selectedKeys,
    resolvedAuthor = "",
    resolvedGenre = "",
  ) {
    const keys = new Set(selectedKeys);
    recordLookupBackup(book, candidate, keys, resolvedAuthor, resolvedGenre);
    const tags = book.tags || {};
    const setOrClear = (prop, value) => {
      const clean = String(value || "").trim();
      if (clean === (tags[prop] || "")) delete book[prop];
      else book[prop] = clean;
    };

    if (keys.has("title")) {
      const next = proposedFieldValue(candidate, "title").trim();
      if (next && next !== book.title) {
        book.title = next;
        book.editedTitle = true;
      }
    }
    if (keys.has("author")) {
      const next = proposedFieldValue(candidate, "author").trim();
      if (next) {
        book.over = { ...(book.over || {}), author: next };
      }
    }
    if (keys.has("genre")) {
      const next = proposedFieldValue(candidate, "genre").trim();
      if (next) {
        book.over = { ...(book.over || {}), genre: next };
      }
    }
    if (keys.has("tags")) {
      const next = proposedFieldValue(candidate, "tags").trim();
      if (next) book.bookTags = next;
      else delete book.bookTags;
    }
    if (keys.has("narrator")) {
      setOrClear("narrator", proposedFieldValue(candidate, "narrator"));
    }
    if (keys.has("series")) {
      setOrClear("seriesTitle", candidate.seriesTitle || "");
      setOrClear("seriesPart", candidate.seriesPart || "");
    }
    if (keys.has("year")) {
      setOrClear("year", candidate.year || "");
    }
    if (keys.has("publisher")) {
      setOrClear("publisher", candidate.publisher || "");
    }
    if (keys.has("identifiers")) {
      const prevAsin = book.asin ?? tags.asin ?? "";
      setOrClear("asin", candidate.asin || "");
      if (candidate.isbn) {
        setOrClear("isbn", candidate.isbn);
      } else if (prevAsin && prevAsin !== candidate.asin) {
        setOrClear("isbn", "");
      }
    }
    if (keys.has("description")) {
      setOrClear("description", candidate.description || "");
    }
  }

  function openOnlineLookup(book) {
    const dialog = document.getElementById("lookup");
    if (!dialog || dialog.open || !book) return;
    const s = settings(book);
    const localDuration = book.tags?.duration || 0;
    const localNarrator = book.narrator ?? book.tags?.narrator ?? "";
    const initialTitle =
      book.asin || book.tags?.asin || book.title || "";
    const initialAuthor = s.author || "";
    const savedRegion = localStorage.getItem("audioforge.region") || "us";

    dialog.innerHTML = `
      <div class="lookup-header">
        <div>
          <small>AUDIBLE CATALOG · AUDNEXUS</small>
          <h2 id="lookup-title">Search Online</h2>
          <p class="lookup-ref">${escapeText(
            [
              localDuration ? "Your book: " + formatDuration(localDuration) : "",
              localNarrator ? "Narrated by " + localNarrator : "",
            ]
              .filter(Boolean)
              .join(" · ") || "Compare results against your book before applying.",
          )}</p>
        </div>
      </div>
      <div class="lookup-bar">
        <input class="lookup-title-input" type="search" placeholder="Title, ASIN, ISBN-10, or Audible URL" aria-label="Title, ASIN, ISBN-10, or Audible URL">
        <input class="lookup-author-input" type="search" placeholder="Author" aria-label="Author">
        <select class="lookup-region" aria-label="Audible region">
          ${REGIONS.map(
            ([code, label]) =>
              `<option value="${code}"${code === savedRegion ? " selected" : ""}>${label}</option>`,
          ).join("")}
        </select>
        <button type="button" class="lookup-go primary">${icon("search")} Search</button>
      </div>
      <div class="lookup-status" role="status"></div>
      <div class="lookup-body">
        <div class="lookup-applied" hidden></div>
        <div class="lookup-candidates" hidden>
          <table>
            <thead>
              <tr><th>Title &amp; Author</th><th>Length</th><th>Narrator</th><th>Year</th></tr>
            </thead>
            <tbody></tbody>
          </table>
        </div>
        <div class="lookup-diff" hidden></div>
      </div>
      <div role="alert" class="form-error" hidden></div>
      <footer>
        <button type="button" class="lookup-cancel">Cancel</button>
        <button type="button" class="lookup-apply primary" disabled>Apply selected</button>
      </footer>
    `;

    const find = (sel) => dialog.querySelector(sel);
    const titleInput = find(".lookup-title-input");
    const authorInput = find(".lookup-author-input");
    const regionSelect = find(".lookup-region");
    const goBtn = find(".lookup-go");
    const statusEl = find(".lookup-status");
    const errorEl = find("[role=alert]");
    const appliedWrap = find(".lookup-applied");
    const candidatesWrap = find(".lookup-candidates");
    const tbody = find(".lookup-candidates tbody");
    const diffWrap = find(".lookup-diff");
    const applyBtn = find(".lookup-apply");
    const cancelBtn = find(".lookup-cancel");

    titleInput.value = initialTitle;
    authorInput.value = initialAuthor;

    let searchId = 0;
    let candidates = [];
    let selectedIndex = -1;
    let selectedKeys = new Set();
    let takeCover = false;
    let applying = false;

    const showError = (msg = "") => {
      errorEl.hidden = !msg;
      errorEl.textContent = msg;
    };

    const updateApplyState = () => {
      const count = selectedKeys.size + (takeCover ? 1 : 0);
      applyBtn.disabled = applying || selectedIndex < 0 || count === 0;
      applyBtn.textContent =
        count > 0 ? `Apply ${count} selected` : "Apply selected";
    };

    const renderApplied = () => {
      const backup = book.onlineBackup;
      const entries = Object.entries(backup?.fields || {});
      if (!entries.length) {
        appliedWrap.hidden = true;
        appliedWrap.innerHTML = "";
        return;
      }
      const sourceLabel = [backup.title, backup.asin].filter(Boolean).join(" · ");
      appliedWrap.hidden = false;
      appliedWrap.innerHTML = `
        <div class="lookup-applied-head">
          <div>
            <strong>Previously applied from Search Online</strong>
            ${sourceLabel ? `<span class="lookup-hint"> · ${escapeText(sourceLabel)}</span>` : ""}
          </div>
          <button type="button" class="lookup-revert-all">Revert all</button>
        </div>
        <div class="lookup-applied-list">
          ${entries
            .map(
              ([key, item]) => `
            <div class="lookup-applied-row">
              <span class="lookup-field-name">${escapeText(item.label)} <span class="lookup-badge-applied">Applied</span></span>
              <span class="lookup-val-old">Original: ${item.prev?.display ? escapeText(item.prev.display) : "<em>Empty</em>"}</span>
              <span class="lookup-val-new">${escapeText(item.applied)}</span>
              <button type="button" class="lookup-revert-one" data-revert="${escapeText(key)}">Revert</button>
            </div>`,
            )
            .join("")}
        </div>
      `;
      const persistRevert = async (msg) => {
        if (applying) return;
        applying = true;
        dialog.inert = true;
        showError();
        try {
          if (book.id !== -1 && activeId) await saveLibrary();
          render();
          renderApplied();
          renderDiff();
          notify(msg);
        } catch (e) {
          showError(errorMessage(e));
        } finally {
          applying = false;
          dialog.inert = false;
          updateApplyState();
        }
      };
      appliedWrap.querySelector(".lookup-revert-all").onclick = async () => {
        const countReverted = revertAllLookupChanges(book);
        if (countReverted) {
          await persistRevert(
            `Reverted ${count(countReverted, "online metadata change")}.`,
          );
        }
      };
      appliedWrap.querySelectorAll("[data-revert]").forEach((btn) => {
        btn.onclick = async () => {
          const key = btn.dataset.revert;
          const label = book.onlineBackup?.fields?.[key]?.label || key;
          if (revertLookupField(book, key)) {
            await persistRevert(`Reverted ${label} to its original value.`);
          }
        };
      });
    };

    const renderDiff = () => {
      const candidate = candidates[selectedIndex];
      if (!candidate) {
        diffWrap.hidden = true;
        diffWrap.innerHTML = "";
        updateApplyState();
        return;
      }
      const liveSettings = settings(book);
      const { changes, same } = computeLookupDiff(
        book,
        candidate,
        liveSettings.author,
        liveSettings.genre,
      );
      const appliedFields = book.onlineBackup?.fields || {};
      selectedKeys = new Set(changes.filter((c) => c.checked).map((c) => c.key));
      takeCover = Boolean(candidate.coverUrl && !book.coverPath && !thumbnails.get(book));

      const rowsHtml = changes
        .map(
          (row) => `
          <label class="lookup-diff-row">
            <input type="checkbox" data-field="${row.key}"${row.checked ? " checked" : ""}>
            <span class="lookup-field-name">${escapeText(row.label)}${appliedFields[row.key] ? ' <span class="lookup-badge-applied">Applied</span>' : ""}</span>
            <span class="lookup-val-old">${row.current ? escapeText(row.current) : "<em>Empty</em>"}</span>
            <span class="lookup-val-new">${escapeText(row.proposed)}</span>
          </label>`,
        )
        .join("");

      const coverRow = candidate.coverUrl
        ? `<label class="lookup-diff-row">
            <input type="checkbox" data-cover-check${takeCover ? " checked" : ""}>
            <span class="lookup-field-name">Cover${appliedFields.cover ? ' <span class="lookup-badge-applied">Applied</span>' : ""}</span>
            <span class="lookup-val-old">${book.coverPath || thumbnails.get(book) ? "Existing cover" : "<em>No cover</em>"}</span>
            <span class="lookup-val-new">Audible cover image</span>
          </label>`
        : "";

      const sameLabels = same.map((label) => {
        const key = FIELDS.find((f) => f.label === label)?.key;
        return key && appliedFields[key] ? `${label} (applied)` : label;
      });

      diffWrap.hidden = false;
      diffWrap.innerHTML = `
        <div class="lookup-diff-head">
          <strong>Fields to apply</strong>
          <span class="lookup-hint">Only missing fields are checked by default</span>
        </div>
        ${
          rowsHtml || coverRow
            ? `<div class="lookup-diff-list">${coverRow}${rowsHtml}</div>`
            : `<p class="lookup-same">Your book already matches this edition.</p>`
        }
        ${
          sameLabels.length
            ? `<p class="lookup-same">Same as now: ${escapeText(sameLabels.join(", "))}</p>`
            : ""
        }
      `;

      diffWrap.querySelectorAll("input[data-field]").forEach((cb) => {
        cb.onchange = () => {
          if (cb.checked) selectedKeys.add(cb.dataset.field);
          else selectedKeys.delete(cb.dataset.field);
          updateApplyState();
        };
      });
      const coverCb = diffWrap.querySelector("input[data-cover-check]");
      if (coverCb) {
        coverCb.onchange = () => {
          takeCover = coverCb.checked;
          updateApplyState();
        };
      }
      updateApplyState();
    };

    const selectCandidate = (index) => {
      selectedIndex = index;
      tbody.querySelectorAll("tr").forEach((tr, i) => {
        tr.classList.toggle("active", i === index);
        tr.setAttribute("aria-selected", i === index ? "true" : "false");
      });
      renderDiff();
    };

    async function runSearch() {
      const title = titleInput.value.trim();
      const author = authorInput.value.trim();
      const region = regionSelect.value;
      try {
        localStorage.setItem("audioforge.region", region);
      } catch {}
      showError();
      candidates = [];
      selectedIndex = -1;
      candidatesWrap.hidden = true;
      diffWrap.hidden = true;
      updateApplyState();
      if (!title && !author) {
        statusEl.textContent = "Enter a title, author, ASIN, or Audible URL.";
        return;
      }
      const id = ++searchId;
      statusEl.textContent = "Searching Audible & Audnexus…";
      goBtn.disabled = true;
      try {
        const results = await invoke("search_online_metadata", {
          title,
          author,
          region,
        });
        if (!dialog.open || id !== searchId) return;
        candidates = Array.isArray(results) ? results : [];
        if (!candidates.length) {
          statusEl.textContent =
            "No matches found. Try a shorter title, another region, or paste an Audible URL / ASIN.";
          return;
        }
        statusEl.textContent = `${count(candidates.length, "match")} · Select an edition to compare`;
        candidatesWrap.hidden = false;
        tbody.innerHTML = candidates
          .map((item, idx) => {
            const dur = describeDurationDiff(localDuration, item.durationSeconds);
            const narMatch = narratorMatches(localNarrator, item.narrators);
            const durClass =
              dur.match === true ? "match-ok" : dur.match === false ? "match-warn" : "";
            const narClass =
              narMatch === true ? "match-ok" : narMatch === false ? "match-warn" : "";
            return `<tr data-index="${idx}" tabindex="0">
              <td><strong>${escapeText(item.title)}</strong><div class="lookup-sub">${escapeText((item.authors || []).join(", "))}</div></td>
              <td><span class="lookup-pill ${durClass}">${escapeText(dur.text)}</span></td>
              <td><span class="lookup-pill ${narClass}">${escapeText((item.narrators || []).join(", ") || "Unknown")}</span></td>
              <td class="lookup-year">${escapeText(item.year || "—")}</td>
            </tr>`;
          })
          .join("");
        tbody.querySelectorAll("tr").forEach((tr) => {
          const idx = Number(tr.dataset.index);
          tr.onclick = () => selectCandidate(idx);
          tr.onkeydown = (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              selectCandidate(idx);
            }
          };
        });
        // Prefer the first duration-matching candidate, otherwise the first result.
        const bestIdx = candidates.findIndex(
          (item) => describeDurationDiff(localDuration, item.durationSeconds).match === true,
        );
        selectCandidate(bestIdx >= 0 ? bestIdx : 0);
      } catch (e) {
        if (dialog.open && id === searchId) {
          statusEl.textContent = "";
          showError(errorMessage(e));
        }
      } finally {
        if (dialog.open && id === searchId) goBtn.disabled = false;
      }
    }

    goBtn.onclick = runSearch;
    regionSelect.onchange = runSearch;
    cancelBtn.onclick = () => {
      if (!applying) dialog.close();
    };
    dialog.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing && (e.target === titleInput || e.target === authorInput)) {
        e.preventDefault();
        runSearch();
      }
    };

    applyBtn.onclick = async () => {
      const candidate = candidates[selectedIndex];
      if (applying || !candidate) return;
      applying = true;
      dialog.inert = true;
      showError();
      try {
        const liveSettings = settings(book);
        const keysToApply = new Set(selectedKeys);
        if (takeCover && candidate.coverUrl) {
          recordLookupBackup(book, candidate, ["cover"], liveSettings.author, liveSettings.genre);
        }
        applyLookupSelection(
          book,
          candidate,
          keysToApply,
          liveSettings.author,
          liveSettings.genre,
        );
        if (takeCover && candidate.coverUrl) {
          const savedPath = await invoke("import_cover", {
            source: candidate.coverUrl,
          });
          const preview = await invoke("preview_cover", { path: savedPath });
          const image = typeof preview === "string" ? preview : preview.image;
          const dims =
            preview && typeof preview === "object" && preview.width && preview.height
              ? { width: preview.width, height: preview.height }
              : null;
          book.coverPath = savedPath;
          customArt.set(book, image);
          customArtDims.set(book, dims);
        }
        if (book.id !== -1 && activeId) await saveLibrary();
        render();
        dialog.close();
        notify("Applied online metadata to " + book.title + ".");
      } catch (e) {
        showError(errorMessage(e));
      } finally {
        applying = false;
        dialog.inert = false;
        updateApplyState();
      }
    };

    dialog.showModal();
    renderApplied();
    titleInput.select();
    runSearch();
  }

  global.openOnlineLookup = openOnlineLookup;
  global.describeDurationDiff = describeDurationDiff;
  global.computeLookupDiff = computeLookupDiff;
  global.applyLookupSelection = applyLookupSelection;
  global.revertLookupField = revertLookupField;
  global.revertAllLookupChanges = revertAllLookupChanges;

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      formatDuration,
      describeDurationDiff,
      narratorMatches,
      computeLookupDiff,
      applyLookupSelection,
      revertLookupField,
      revertAllLookupChanges,
    };
  }
})(globalThis);
