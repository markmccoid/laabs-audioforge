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
    ext: "Output extension",
    format: "Format",
  };
  const TOKEN_NAMES = Object.keys(TOKEN_LABELS);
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
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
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

  function namingTokens(book = {}, settings = {}) {
    const tags = book.tags || {};
    const value = (name, fallback = "") =>
      settings[name] || book[name] || tags[name] || fallback;
    return {
      author: value("author"),
      title: value("title", book.originalTitle || "Audiobook"),
      series: value("series", value("seriesTitle")),
      seriespart: value("seriespart", value("seriesPart")),
      narrator: value("narrator"),
      year: value("year"),
      genre: value("genre"),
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

  function resolveNamingPattern(folder, pattern, tokens = {}) {
    const value = validateNamingPattern(pattern);
    const segments = [];
    for (const rawSegment of value.split(/[\\/]+/)) {
      if (!rawSegment) continue;
      const expanded = rawSegment.replace(/\{([^{}]+)\}/g, (_match, key) =>
        String(tokenValue(tokens, key.trim().toLowerCase()) ?? ""),
      );
      const safe = pathPart(expanded, "");
      if (safe) segments.push(safe);
    }
    if (!segments.length) segments.push("Audiobook");

    const extension = safeExtension(
      tokenValue(tokens, "ext") || tokenValue(tokens, "format"),
    );
    const final = segments.length - 1;
    if (extension && !segments[final].toLowerCase().endsWith(`.${extension}`))
      segments[final] += `.${extension}`;

    const base = String(folder ?? "").replace(/[\\/]+$/, "");
    const separator = /\\|^[a-z]:/i.test(base) ? "\\" : "/";
    const relative = segments.join(separator);
    return base ? `${base}${separator}${relative}` : relative;
  }

  function namingField(value, app) {
    const current = value ?? (app ? "{author}/{title}" : "");
    return `<div class="naming-field"><label>File naming<input name="pattern" value="${escapeHtml(current)}" spellcheck="false" autocomplete="off" aria-describedby="namingPreview"></label><div class="naming-tools"><button type="button" class="naming-help-button" data-naming-help aria-haspopup="dialog">Available tokens</button><output id="namingPreview" data-naming-preview aria-live="polite"></output></div></div>`;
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
    const previewBook = () => {
      const next = { ...sampleBook, tags: { ...(sampleBook.tags || {}) } };
      for (const name of [
        "title",
        "author",
        "narrator",
        "year",
        "genre",
        "seriesTitle",
        "seriesPart",
      ]) {
        const value = inputValue(name);
        if (value) next[name] = value;
      }
      return next;
    };
    const previewSettings = (format) => {
      const next = { ...inherited, format };
      for (const name of [
        "title",
        "author",
        "narrator",
        "year",
        "genre",
        "seriesTitle",
        "seriesPart",
      ]) {
        const value = inputValue(name);
        if (value) next[name] = value;
      }
      return next;
    };

    const update = () => {
      const pattern = input.value.trim() || inherited.pattern || "{author}/{title}";
      const mode = resolvedChoice("mode", "Convert");
      const previewSource = previewBook();
      const format =
        mode === "Pass-through" && previewSource.files?.length
          ? previewSource.files.every((file) => /\.mp3$/i.test(file))
            ? "MP3"
            : "M4B"
          : resolvedChoice("format", "M4B");
      const selectedDestination = resolvedChoice("destination");
      const destination =
        form.elements.source?.checked || selectedDestination === "Source folder"
          ? previewSource.folder || ""
          : selectedDestination;
      try {
        if (mode === "Update in place") {
          if (preview)
            preview.textContent = "File naming is not used for Update in place.";
          input.removeAttribute("aria-invalid");
          return;
        }
        const tokens = namingTokens(previewSource, previewSettings(format));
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
    for (const name of [
      "title",
      "author",
      "narrator",
      "year",
      "genre",
      "seriesTitle",
      "seriesPart",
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
  global.pathPart = pathPart;
  global.NAMING_TOKEN_LABELS = TOKEN_LABELS;

  if (typeof module !== "undefined" && module.exports)
    module.exports = {
      resolveNamingPattern,
      namingTokens,
      namingField,
      bindNamingField,
      validateNamingPattern,
      pathPart,
      normalisePattern,
    };
})(globalThis);
