const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveNamingPattern,
  namingTokens,
  validateNamingPattern,
} = require("../src/naming.js");

test("resolves case-insensitive tokens under a Windows destination", () => {
  assert.equal(
    resolveNamingPattern("C:\\Audiobooks", "{AUTHOR}/{author}-{TITLE}", {
      author: "Jane Austen",
      title: "Pride & Prejudice",
      format: "M4B",
    }),
    "C:\\Audiobooks\\Jane Austen\\Jane Austen-Pride & Prejudice.m4b",
  );
  assert.equal(
    resolveNamingPattern("D:/samplebooks", "{author}/{author}-{title}", {
      author: "Stephen King",
      title: "'Salem's Lot",
    }),
    "D:/samplebooks/Stephen King/Stephen King-'Salem's Lot.m4b",
  );
});

test("adds an extension once and keeps POSIX destinations usable", () => {
  assert.equal(
    resolveNamingPattern("/books", "{title}.MP3", {
      title: "A title",
      format: "mp3",
    }),
    "/books/A title.MP3",
  );
  assert.equal(resolveNamingPattern("/", "{title}", { title: "Book" }), "/Book.m4b");
});

test("supports the established ext alias without allowing it to escape", () => {
  assert.equal(
    resolveNamingPattern("C:\\Books", "{Author}/{Title}.{EXT}", {
      author: "N. K. Jemisin",
      title: "The Fifth Season",
      ext: "m4b",
    }),
    "C:\\Books\\N. K. Jemisin\\The Fifth Season.m4b",
  );
  assert.equal(
    resolveNamingPattern("C:\\Books", "{title}", {
      title: "Safe title",
      ext: "mp3\\outside",
    }),
    "C:\\Books\\Safe title.m4b",
  );
});

test("accepts saved legacy choices", () => {
  assert.equal(
    resolveNamingPattern("D:\\Books", "Author / Title", {
      author: "Octavia Butler",
      title: "Kindred",
      format: "m4b",
    }),
    "D:\\Books\\Octavia Butler\\Kindred.m4b",
  );
  assert.equal(
    resolveNamingPattern("D:\\Books", "Title", {
      title: "Kindred",
      format: "m4b",
    }),
    "D:\\Books\\Kindred.m4b",
  );
});

test("uses metadata and cleans Windows file names", () => {
  assert.deepEqual(
    namingTokens(
      { title: "The: Book", tags: { author: "Ursula/Le Guin", year: "1969" } },
      { format: "MP3" },
    ),
    {
      author: "Ursula/Le Guin",
      title: "The",
      series: "",
      seriespart: "",
      narrator: "",
      year: "1969",
      genre: "",
      publisher: "",
      asin: "",
      isbn: "",
      format: "mp3",
      ext: "mp3",
    },
  );
  assert.equal(
    resolveNamingPattern("C:\\Books", "{author}/{title}", {
      author: "Ursula/Le Guin",
      title: "The: Book",
      format: "m4b",
    }),
    "C:\\Books\\Ursula_Le Guin\\The_ Book.m4b",
  );
});

test("title cleanup defaults on and each rule can be disabled", () => {
  const book = { title: "An A/B Story - [uNaBrIdGeD]: A Subtitle" };
  assert.equal(namingTokens(book).title, "An AB Story");
  assert.equal(namingTokens(book, { removeInvalidTitleCharacters: false }).title, "An A/B Story");
  assert.equal(namingTokens(book, { removeAbridgedLabels: false }).title, "An AB Story - [uNaBrIdGeD]");
  assert.equal(namingTokens(book, { removeTitleSubtitle: false }).title, "An AB Story A Subtitle");
  assert.equal(namingTokens({ title: "An Abridged History" }).title, "An Abridged History");
  assert.equal(namingTokens({ title: "A Story (Abridged)" }).title, "A Story");
  assert.equal(namingTokens({ title: "(Unabridged)" }).title, "Audiobook");
  const longTitle = "A".repeat(49) + "📚 and the rest";
  assert.equal(namingTokens({ title: longTitle }).title, "A".repeat(49) + "📚");
  assert.equal(namingTokens({ title: longTitle }, { limitTitleLength: false }).title, longTitle);
  assert.equal(book.title, "An A/B Story - [uNaBrIdGeD]: A Subtitle");
  const tokens = namingTokens(book, { removeInvalidTitleCharacters: false });
  assert.equal(resolveNamingPattern("D:/Books", "{title}/{title}", tokens),
    "D:/Books/An A_B Story/An A_B Story.m4b");
});

test("rejects absolute, traversal, and malformed templates", () => {
  for (const pattern of [
    "../{title}",
    "C:\\{title}",
    "/{title}",
    "{unknown}",
    "{title",
    "title}",
  ])
    assert.throws(() => validateNamingPattern(pattern));
});
