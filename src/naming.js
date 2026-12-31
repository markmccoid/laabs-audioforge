// Naming templates deliberately stay independent of the conversion UI so the
// same resolver can be exercised without a browser or filesystem access.
(function attachNaming(global) {
  const TOKEN_LABELS = {
    author: "Author",
    title: "Title",
    series: "Series",
    seriespart: "Series number",
    narrator: "Narrator",
    year: "Year",
    genre: "Genre",
    publisher: "Publisher",
    asin: "ASIN",
    isbn: "ISBN",
    ext: "Output extension",
    format: "Format",
  };
  const TOKEN_NAMES = Object.keys(TOKEN_LABELS);
  const TITLE_CLEANUP_FIELDS = {
    removeInvalidTitleCharacters: "Remove filename characters Windows and Mac disallow",
    removeAbridgedLabels: "Remove Abridged / Unabridged labels",
    removeTitleSubtitle: "Remove subtitle after a colon",
    limitTitleLength: "Limit title to 50 characters",
  };
  const INVALID_FILENAME_CHARACTERS = /[<>:"/\\|?*\x00-\x1f]/g;
  const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function pathPart(value, fallback = "output") {
    let clean = String(value ?? "")
      .replace(INVALID_FILENAME_CHARACTERS, "_")
      .trim()
      .replace(/[. ]+$/, "");
    if (!clean || clean === "." || clean === "..") clean = fallback;
    if (WINDOWS_RESERVED.test(clean)) clean = "_" + clean;
    return clean;
  }

  function normalisePattern(pattern) {
    const value = String(pattern ?? "").trim();
    // These values were persisted by the first public alpha. Keep them as
    // inputs rather than making existing projects silently change behavior.
    if (/^author\s*[\\/]\s*title$/i.test(value)) return "{author}/{title}";
    if (/^title$/i.test(value)) return "{title}";
    return value;
  }

  function tokenValue(tokens, name) {
    const direct = tokens?.[name];
    if (direct != null) return direct;
    const key = Object.keys(tokens || {}).find(
      (candidate) => candidate.toLowerCase() === name,
    );
    return key ? tokens[key] : "";
  }

  function validateNamingPattern(pattern) {
    const value = normalisePattern(pattern);
    if (!value) throw new Error("Enter a naming template.");
    if (/^[\\/]/.test(value) || /^[a-z]:/i.test(value) || /^\\\\/.test(value))
      throw new Error("Naming templates must be relative to the output folder.");
    const withoutTokens = value.replace(/\{([^{}]+)\}/g, "");
    if (/[{}]/.test(withoutTokens))
      throw new Error("Each naming token must use braces, for example {title}.");

    for (const match of value.matchAll(/\{([^{}]+)\}/g)) {
      if (!TOKEN_NAMES.includes(match[1].trim().toLowerCase()))
        throw new Error(`Unknown naming token: {${match[1]}}.`);
    }
    for (const segment of value.split(/[\\/]/)) {
      if (segment.trim() === ".." || segment.trim() === ".")
        throw new Error("Naming templates cannot include . or .. path segments.");
    }
    return value;
  }

  function cleanOutputTitle(title, settings) {
    let cleaned = title;
    if (settings.removeTitleSubtitle !== false) {
      cleaned = cleaned.split(":", 1)[0].trim() || cleaned;
    }
    if (settings.removeAbridgedLabels !== false) {
      const bracketedLabel = /(?:\s+[-–—])?\s*(?:\(\s*(?:unabridged|abridged)\s*\)|\[\s*(?:unabridged|abridged)\s*\])\s*/gi;
      cleaned = cleaned
        .replace(bracketedLabel, " ")
        .trim()
        .replace(/(?:^|\s+(?:[-–—]\s*)?|[–—]\s*)(?:unabridged|abridged)(?=\s*:|$)/gi, "")
        .replace(/\s+:/g, ":")
        .trim();
    }
    if (settings.removeInvalidTitleCharacters !== false)
      cleaned = cleaned.replace(INVALID_FILENAME_CHARACTERS, "").replace(/\s{2,}/g, " ").trim();
    if (settings.limitTitleLength !== false)
      cleaned = Array.from(cleaned).slice(0, 50).join("").trimEnd();
    return cleaned || "Audiobook";
  }

  function namingTokens(book = {}, settings = {}) {
    const tags = book.tags || {};
    const value = (name, fallback = "") =>
      String(settings[name] ?? book[name] ?? tags[name] ?? fallback).trim();
    return {
      author: value("author"),
      title: cleanOutputTitle(value("title") || book.originalTitle || "", settings),
      series: value("series") || value("seriesTitle"),
      seriespart: value("seriespart") || value("seriesPart"),
      narrator: value("narrator"),
      year: value("year"),
      genre: value("genre"),
      publisher: value("publisher"),
      asin: value("asin"),
      isbn: value("isbn"),
      format: String(settings.format || "M4B").toLowerCase(),
      ext: String(settings.format || "M4B").toLowerCase(),
    };
  }

  function safeExtension(value) {
    const extension = String(value ?? "m4b")
      .replace(/^\.+/, "")
      .trim();
    // The extension is appended after filename sanitizing, so it needs its
    // own guard. In particular, a slash here must never create a new segment.
    return /^[a-z0-9]{1,16}$/i.test(extension)
      ? extension.toLowerCase()
      : "m4b";
  }

  function resolvePathSegments(value, tokens) {
    const segments = [];
    for (const rawSegment of value.split(/[\\/]+/)) {
      if (!rawSegment) continue;
      const expanded = rawSegment.replace(/\{([^{}]+)\}/g, (_match, key) =>
        String(tokenValue(tokens, key.trim().toLowerCase()) ?? ""),
      );
      const safe = pathPart(expanded, "");
      if (safe) segments.push(safe);
    }
    return segments;
  }

  function compileFolderTemplate(pattern) {
    const value = validateNamingPattern(pattern);
    const required = Array.from(value.matchAll(/\{([^{}]+)\}/g),
      (match) => match[1].trim().toLowerCase());
    if (!required.length || required.some((name) => ["ext", "format"].includes(name)))
      throw new Error("Use a book metadata token such as {title}. File format tokens are only for filenames.");
    return (tokens) => {
      if (required.some((name) => !String(tokenValue(tokens, name)).trim())) return "";
      const segments = resolvePathSegments(value, tokens);
      return segments.length === value.split(/[\\/]+/).filter(Boolean).length
        ? segments.join("/")
        : "";
    };
  }

  function resolveNamingPattern(folder, pattern, tokens = {}) {
    const segments = resolvePathSegments(validateNamingPattern(pattern), tokens);
    if (!segments.length) segments.push(pathPart(tokenValue(tokens, "title"), "Audiobook"));

    const extension = safeExtension(
      tokenValue(tokens, "ext") || tokenValue(tokens, "format"),
    );
    const final = segments.length - 1;
    if (extension && !segments[final].toLowerCase().endsWith(`.${extension}`))
      segments[final] += `.${extension}`;

    const destination = String(folder ?? "").trim();
    const separator = destination.includes("\\") ? "\\" : "/";
    const base = destination.replace(/[\\/]+$/, "").replace(/[\\/]/g, separator);
    const relative = segments.join(separator);
    return destination ? `${base}${separator}${relative}` : relative;
  }

  function namingField(value, app) {
    const current = value ?? (app ? "{author}/{title}" : "");
    return `<div class="naming-field"><label>File name and folder template<input name="pattern" value="${escapeHtml(current)}" spellcheck="false" autocomplete="off" aria-describedby="namingPreview"></label><div class="naming-tools"><button type="button" class="naming-help-button" data-naming-help aria-haspopup="dialog" aria-label="Available tokens" title="Available tokens"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M8 4H7a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h1m8-16h1a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-1"/></svg></button><output id="namingPreview" data-naming-preview aria-live="polite"></output></div></div>`;
  }

  function bindNamingField(form, app, book, inherited = {}) {
    const input = form?.elements?.pattern;
    if (!input) return () => {};
    const preview = form.querySelector("[data-naming-preview]");
    const help = form.querySelector("[data-naming-help]");
    const helpDialog = document.getElementById("namingHelp");
    const sampleBook = book || { title: "Book title", author: "Author" };

    const resolvedChoice = (name, fallback = "") => {
      const selected = form.elements[name]?.value || "";
      return !selected || (!app && selected.startsWith("Use default · "))
        ? inherited[name] || fallback
        : selected;
    };
    const inputValue = (name) => form.elements[name]?.value.trim() || "";
    const previewSettings = (format) => {
      const next = { format };
      for (const name of Object.keys(TITLE_CLEANUP_FIELDS))
        next[name] = form.elements[name]?.checked ?? inherited[name];
      for (const name of ["author", "genre"])
        next[name] = book
          ? inputValue(name)
          : inputValue(name) || (!app && inherited[name]) ||
            sampleBook[name] || sampleBook.tags?.[name] || "";
      for (const name of [
        "title",
        "narrator",
        "year",
        "seriesTitle",
        "seriesPart",
        "publisher",
        "asin",
        "isbn",
      ])
        if (form.elements[name]) next[name] = inputValue(name);
      return next;
    };

    const update = () => {
      const pattern = book ? input.value : input.value.trim() || inherited.pattern || "{author}/{title}";
      const mode = resolvedChoice("mode", "Convert");
      const files = book && mode === "Pass-through" ? chapterSelection(book).files : [];
      const format = files.length
        ? passThroughOutputFormat(files)
        : resolvedChoice("format", "M4B");
      const selectedDestination = resolvedChoice("destination");
      const destination =
        form.elements.source?.checked || selectedDestination === "Source folder"
          ? sampleBook.folder || ""
          : selectedDestination;
      try {
        if (mode === "Update in place") {
          if (preview)
            preview.textContent = "File naming is not used for Update in place.";
          input.removeAttribute("aria-invalid");
          return;
        }
        const tokens = namingTokens(sampleBook, previewSettings(format));
        const fullPath = resolveNamingPattern(destination, pattern, tokens);
        if (preview)
          preview.textContent = destination
            ? `Preview: ${fullPath}`
            : `Preview under the selected output folder: ${fullPath}`;
        input.removeAttribute("aria-invalid");
      } catch (error) {
        if (preview) preview.textContent = error.message;
        input.setAttribute("aria-invalid", "true");
      }
    };
    input.addEventListener("input", update);
    form.elements.destination?.addEventListener("change", update);
    form.elements.format?.addEventListener("change", update);
    form.elements.mode?.addEventListener("change", update);
    form.elements.source?.addEventListener("change", update);
    for (const name of Object.keys(TITLE_CLEANUP_FIELDS))
      form.elements[name]?.addEventListener("change", update);
    for (const name of [
      "title",
      "author",
      "narrator",
      "year",
      "genre",
      "seriesTitle",
      "seriesPart",
      "publisher",
      "asin",
      "isbn",
    ])
      form.elements[name]?.addEventListener("input", update);
    help?.addEventListener("click", () => {
      if (helpDialog && !helpDialog.open) helpDialog.showModal();
    });
    update();
    return update;
  }

  global.resolveNamingPattern = resolveNamingPattern;
  global.namingTokens = namingTokens;
  global.namingField = namingField;
  global.bindNamingField = bindNamingField;
  global.validateNamingPattern = validateNamingPattern;
  global.compileFolderTemplate = compileFolderTemplate;
  global.pathPart = pathPart;
  global.NAMING_TOKEN_LABELS = TOKEN_LABELS;
  global.TITLE_CLEANUP_FIELDS = TITLE_CLEANUP_FIELDS;

  if (typeof module !== "undefined" && module.exports)
    module.exports = {
      resolveNamingPattern,
      namingTokens,
      namingField,
      bindNamingField,
      validateNamingPattern,
      compileFolderTemplate,
      pathPart,
      normalisePattern,
    };
})(globalThis);
