(function (global) {
  const CONVERSION_CRITERIA = ["Missing from destination", "Never converted and missing from destination"];
  function normalizeConversionCriteria(value) {
    return CONVERSION_CRITERIA.includes(value) ? value : CONVERSION_CRITERIA[0];
  }

  function historyBlocksConversion(history, criteria, inPlace = false) {
    return Boolean(history) && (inPlace || normalizeConversionCriteria(criteria) === CONVERSION_CRITERIA[1]);
  }

  function conversionBucketFor({ enabled, history, criteria, inPlace, onAudiobookshelf, outputState }) {
    if (!enabled) return "excluded";
    if (onAudiobookshelf || outputState === "exists" || historyBlocksConversion(history, criteria, inPlace))
      return "converted";
    if (outputState === "unchecked" || outputState === "unavailable") return "unknown";
    return "pending";
  }

  function outputCheckState(paths, existing, checked, unavailable) {
    if (paths.some((path) => existing.has(path))) return "exists";
    if (paths.some((path) => unavailable.has(path))) return "unavailable";
    if (paths.some((path) => !checked.has(path))) return "unchecked";
    return paths.length ? "missing" : "unconfigured";
  }

  const api = { CONVERSION_CRITERIA, normalizeConversionCriteria, historyBlocksConversion, conversionBucketFor, outputCheckState };
  Object.assign(global, api);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
