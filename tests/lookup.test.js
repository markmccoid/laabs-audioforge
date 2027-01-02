const test = require("node:test");
const assert = require("node:assert/strict");
const {
  formatDuration,
  describeDurationDiff,
  narratorMatches,
  computeLookupDiff,
  applyLookupSelection,
  revertLookupField,
  revertAllLookupChanges,
} = require("../src/lookup.js");

test("formats durations and compares local vs catalogue runtime", () => {
  assert.equal(formatDuration(3660), "1h 01m");
  assert.equal(formatDuration(900), "15m");
  assert.deepEqual(describeDurationDiff(7200, 7260), {
    text: "2h 01m · Same length",
    match: true,
  });
  assert.deepEqual(describeDurationDiff(7200, 8100), {
    text: "2h 15m · 15m longer",
    match: false,
  });
  assert.deepEqual(describeDurationDiff(7200, 6000), {
    text: "1h 40m · 20m shorter",
    match: false,
  });
});

test("matches narrators case-insensitively and auto-checks only missing fields", () => {
  assert.equal(narratorMatches("Scott Brick", ["Scott Brick", "Orlagh Cassidy"]), true);
  assert.equal(narratorMatches("Ray Porter", ["Scott Brick"]), false);
  assert.equal(narratorMatches("", ["Scott Brick"]), null);

  const book = {
    title: "Dune",
    tags: {
      author: "Frank Herbert",
      narrator: "Scott Brick",
      year: "2007",
    },
  };
  const candidate = {
    asin: "B002V1OF70",
    isbn: "9781427201430",
    title: "Dune",
    subtitle: "Dune Chronicles, Book 1",
    authors: ["Frank Herbert"],
    narrators: ["Scott Brick"],
    publisher: "Macmillan Audio",
    year: "2007",
    seriesTitle: "Dune Saga",
    seriesPart: "1",
    genres: ["Science Fiction"],
    description: "Set on Arrakis.",
  };

  const { changes, same } = computeLookupDiff(book, candidate, "Frank Herbert", "");
  assert.deepEqual(same, ["Author", "Narrator", "Year"]);
  const byKey = Object.fromEntries(changes.map((row) => [row.key, row]));
  // Existing title differs from subtitle form, so it must NOT be auto-checked.
  assert.equal(byKey.title.checked, false);
  // Missing fields ARE auto-checked.
  assert.equal(byKey.series.checked, true);
  assert.equal(byKey.publisher.checked, true);
  assert.equal(byKey.identifiers.checked, true);
  assert.equal(byKey.description.checked, true);

  applyLookupSelection(book, candidate, ["series", "publisher", "identifiers", "description"]);
  assert.equal(book.title, "Dune");
  assert.equal(book.seriesTitle, "Dune Saga");
  assert.equal(book.seriesPart, "1");
  assert.equal(book.publisher, "Macmillan Audio");
  assert.equal(book.asin, "B002V1OF70");
  assert.equal(book.isbn, "9781427201430");
  assert.equal(book.description, "Set on Arrakis.");
});

test("records pre-lookup backup and reverts individual or all overwritten fields", () => {
  const book = {
    title: "Original Title",
    editedTitle: false,
    over: { author: "Original Author" },
    description: "Original blurb",
    tags: {
      author: "Tag Author",
      narrator: "Original Narrator",
    },
  };
  const firstCandidate = {
    asin: "B00FIRST12",
    isbn: "9780000000001",
    title: "First Online Title",
    subtitle: "",
    authors: ["First Author"],
    narrators: ["New Narrator"],
    seriesTitle: "Saga",
    seriesPart: "1",
    description: "First online blurb",
  };
  const secondCandidate = {
    asin: "B00SECOND2",
    isbn: "9780000000002",
    title: "Second Online Title",
    subtitle: "",
    authors: ["Second Author"],
    narrators: ["New Narrator 2"],
    seriesTitle: "Saga",
    seriesPart: "1",
    description: "Second online blurb",
  };

  applyLookupSelection(
    book,
    firstCandidate,
    ["title", "author", "narrator", "series", "description"],
    "Original Author",
    "",
  );
  assert.equal(book.title, "First Online Title");
  assert.equal(book.editedTitle, true);
  assert.equal(book.over.author, "First Author");
  assert.equal(book.narrator, "New Narrator");
  assert.equal(book.description, "First online blurb");
  assert.equal(book.onlineBackup.fields.title.prev.title, "Original Title");

  // Applying a second time must keep the TRUE original snapshot before Search Online.
  applyLookupSelection(book, secondCandidate, ["title"], "First Author", "");
  assert.equal(book.title, "Second Online Title");
  assert.equal(book.onlineBackup.fields.title.prev.title, "Original Title");

  // Revert a single overwritten field (title).
  assert.equal(revertLookupField(book, "title"), true);
  assert.equal(book.title, "Original Title");
  assert.equal(book.editedTitle, undefined);
  assert.equal(book.onlineBackup.fields.title, undefined);
  // Other applied fields remain until reverted.
  assert.equal(book.over.author, "First Author");

  // Revert all remaining applied fields.
  assert.equal(revertAllLookupChanges(book), 4);
  assert.equal(book.over.author, "Original Author");
  assert.equal(Object.hasOwn(book, "narrator"), false);
  assert.equal(Object.hasOwn(book, "seriesTitle"), false);
  assert.equal(Object.hasOwn(book, "seriesPart"), false);
  assert.equal(book.description, "Original blurb");
  assert.equal(book.onlineBackup, undefined);
});

test("diffs, applies, and reverts Audnexus tags without colliding with probed audio tags", () => {
  const book = {
    title: "Dune",
    tags: { author: "Frank Herbert", genre: "Science Fiction" },
  };
  const candidate = {
    asin: "B002V1OF70",
    title: "Dune",
    authors: ["Frank Herbert"],
    genres: ["Science Fiction"],
    tags: ["Space Opera", "Classic"],
  };
  const { changes } = computeLookupDiff(book, candidate, "Frank Herbert", "Science Fiction");
  const tagsChange = changes.find((row) => row.key === "tags");
  assert.ok(tagsChange);
  assert.equal(tagsChange.checked, true);
  assert.equal(tagsChange.proposed, "Space Opera, Classic");

  applyLookupSelection(book, candidate, ["tags"], "Frank Herbert", "Science Fiction");
  assert.equal(book.bookTags, "Space Opera, Classic");
  // Probed audio file tags object must stay untouched.
  assert.deepEqual(book.tags, { author: "Frank Herbert", genre: "Science Fiction" });

  assert.equal(revertLookupField(book, "tags"), true);
  assert.equal(Object.hasOwn(book, "bookTags"), false);
  assert.equal(book.onlineBackup, undefined);
});
