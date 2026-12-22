const test = require("node:test");
const assert = require("node:assert/strict");
const { CONVERSION_CRITERIA, historyBlocksConversion, conversionBucketFor, outputCheckState } = require("../src/conversion-criteria.js");

const bucket = (changes = {}) => conversionBucketFor({
  enabled: true, history: true, criteria: CONVERSION_CRITERIA[0],
  inPlace: false, onAudiobookshelf: false, outputState: "missing", ...changes,
});

test("old test-folder conversions become pending in destination mode only", () => {
  assert.equal(bucket(), "pending");
  assert.equal(bucket({ criteria: CONVERSION_CRITERIA[1] }), "converted");
  assert.equal(bucket({ history: false, criteria: CONVERSION_CRITERIA[1] }), "pending");
  assert.equal(historyBlocksConversion(true, undefined), false);
  assert.equal(historyBlocksConversion(true, CONVERSION_CRITERIA[1]), true);
});

test("existing output, ABS matches, excluded books and in-place history remain protected", () => {
  assert.equal(bucket({ outputState: "exists" }), "converted");
  assert.equal(bucket({ onAudiobookshelf: true }), "converted");
  assert.equal(bucket({ enabled: false }), "excluded");
  assert.equal(bucket({ inPlace: true }), "converted");
});

test("unchecked and unreachable destinations are not confirmed missing", () => {
  assert.equal(bucket({ outputState: "unchecked" }), "unknown");
  assert.equal(bucket({ outputState: "unavailable" }), "unknown");
  const paths = ["new", "legacy"];
  const empty = new Set();
  assert.equal(outputCheckState(paths, empty, empty, empty), "unchecked");
  assert.equal(outputCheckState(paths, empty, new Set(paths), new Set(["legacy"])), "unavailable");
  assert.equal(outputCheckState(paths, empty, new Set(paths), empty), "missing");
  assert.equal(outputCheckState(paths, new Set(["legacy"]), new Set(paths), empty), "exists");
  assert.equal(outputCheckState([], empty, empty, empty), "unconfigured");
});
