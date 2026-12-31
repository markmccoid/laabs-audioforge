(function (global) {
  function normalizeFolderGroupingKey(path) {
    return String(path ?? "")
      .replaceAll("/", "\\")
      .replace(/\\+$/, "")
      .toLowerCase();
  }

  function folderGroupingOverrides(lib) {
    const raw = lib?.folderGrouping;
    if (!raw || typeof raw !== "object") return {};
    const out = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value === "one" || value === "separate") {
        const normalized = normalizeFolderGroupingKey(key);
        if (normalized) out[normalized] = value;
      }
    }
    return out;
  }

  function bookBelongsToFolder(book, folderPath) {
    const target = normalizeFolderGroupingKey(folderPath);
    if (!target || !book) return false;
    if (normalizeFolderGroupingKey(book.source || book.folder) === target) return true;
    return Boolean(book.parentFolder && normalizeFolderGroupingKey(book.parentFolder) === target);
  }

  function spliceRegroupedBooks(books, folderPath, replacements, selectedIds, getBookKey) {
    const affected = [];
    let insertAt = -1;
    const remaining = [];
    for (let i = 0; i < books.length; i++) {
      if (bookBelongsToFolder(books[i], folderPath)) {
        if (insertAt === -1) insertAt = remaining.length;
        affected.push(books[i]);
      } else {
        remaining.push(books[i]);
      }
    }
    if (insertAt === -1) insertAt = remaining.length;

    const groups = new Set(affected.map((book) => book.group || "Unassigned"));
    const sharedGroup = groups.size === 1 ? [...groups][0] : "Unassigned";

    const pickedKeys = new Set(
      books.filter((book) => selectedIds.has(book.id)).map(getBookKey),
    );

    const prepared = replacements.map((book) => ({
      ...book,
      group: sharedGroup,
    }));

    const combined = [
      ...remaining.slice(0, insertAt),
      ...prepared,
      ...remaining.slice(insertAt),
    ];
    const next = combined.map((book, id) => ({ ...book, id }));
    const nextSelected = new Set(
      next.filter((book) => pickedKeys.has(getBookKey(book))).map((book) => book.id),
    );
    return { next, nextSelected, affected, sharedGroup };
  }

  const api = {
    normalizeFolderGroupingKey,
    folderGroupingOverrides,
    bookBelongsToFolder,
    spliceRegroupedBooks,
  };
  Object.assign(global, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
