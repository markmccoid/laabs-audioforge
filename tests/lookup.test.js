const test = require("node:test");
const assert = require("node:assert/strict");
const {
  formatDuration,
  describeDurationDiff,
  narratorMatches,
  computeLookupDiff,
  applyLookupSelection,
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
