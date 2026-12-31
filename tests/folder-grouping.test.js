const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeFolderGroupingKey,
  folderGroupingOverrides,
  bookBelongsToFolder,
  spliceRegroupedBooks,
} = require("../src/folder-grouping.js");

test("normalizeFolderGroupingKey normalizes slashes, trailing slashes, and case", () => {
  assert.equal(
    normalizeFolderGroupingKey("L:/Audio/Best Mysteries 2026/"),
    "l:\\audio\\best mysteries 2026",
  );
  assert.equal(
    normalizeFolderGroupingKey("L:\\Audio\\Best Mysteries 2026\\\\"),
    "l:\\audio\\best mysteries 2026",
  );
});

test("folderGroupingOverrides filters invalid values and normalizes keys", () => {
  assert.deepEqual(
    folderGroupingOverrides({
      folderGrouping: {
        "L:/Fiction/Mysteries/": "separate",
        "L:\\Fiction\\Series": "one",
        "L:\\Fiction\\Bad": "unknown",
      },
    }),
    {
      "l:\\fiction\\mysteries": "separate",
      "l:\\fiction\\series": "one",
    },
  );
  assert.deepEqual(folderGroupingOverrides(null), {});
});

test("bookBelongsToFolder matches merged folder books and expanded children only", () => {
  const folder = "L:\\Fiction\\Mysteries";
  assert.equal(bookBelongsToFolder({ source: folder, folder }, folder), true);
  assert.equal(
    bookBelongsToFolder({ source: folder + "\\A.m4b", folder, parentFolder: folder }, folder),
    true,
  );
  assert.equal(
    bookBelongsToFolder({ source: "L:\\Fiction\\Other", folder: "L:\\Fiction\\Other" }, folder),
    false,
  );
});

test("spliceRegroupedBooks splits in place, inherits shared bookshelf, and remaps selections", () => {
  const folder = "L:\\Fiction\\Mysteries";
  const initial = [
    { id: 0, key: "k0", title: "Alpha", source: "L:\\Fiction\\Alpha", folder: "L:\\Fiction\\Alpha", group: "Sci-Fi" },
    { id: 1, key: "k1", title: "Mysteries", source: folder, folder, group: "Thrillers" },
    { id: 2, key: "k2", title: "Zeta", source: "L:\\Fiction\\Zeta", folder: "L:\\Fiction\\Zeta", group: "Sci-Fi" },
  ];
  const replacements = [
    { id: 0, key: "c1", title: "Book 1", source: folder + "\\Book 1.m4b", folder, parentFolder: folder },
    { id: 1, key: "c2", title: "Book 2", source: folder + "\\Book 2.m4b", folder, parentFolder: folder },
  ];

  const { next, nextSelected, sharedGroup } = spliceRegroupedBooks(
    initial,
    folder,
    replacements,
    new Set([2]),
    (b) => b.key,
  );

  assert.equal(sharedGroup, "Thrillers");
  assert.deepEqual(
    next.map((b) => [b.id, b.title, b.group]),
    [
      [0, "Alpha", "Sci-Fi"],
      [1, "Book 1", "Thrillers"],
      [2, "Book 2", "Thrillers"],
      [3, "Zeta", "Sci-Fi"],
    ],
  );
  assert.deepEqual([...nextSelected], [3]);

  // Merging back collapses both children to a single book at index 1
  const merged = spliceRegroupedBooks(
    next,
    folder,
    [{ id: 0, key: "m1", title: "Mysteries", source: folder, folder }],
    nextSelected,
    (b) => b.key,
  );
  assert.deepEqual(
    merged.next.map((b) => [b.id, b.title, b.group]),
    [
      [0, "Alpha", "Sci-Fi"],
      [1, "Mysteries", "Thrillers"],
      [2, "Zeta", "Sci-Fi"],
    ],
  );
  assert.deepEqual([...merged.nextSelected], [2]);
});
