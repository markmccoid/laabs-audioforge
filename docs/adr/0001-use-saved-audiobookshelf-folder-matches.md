# Use saved Audiobookshelf folder matches to exclude books from bulk conversion

AudioForge treats a matching folder under a configured Audiobookshelf root as evidence that a source book is already present. Checking directories lets users scan a large share without inspecting media files. A confirmed match moves a book out of **Needs conversion** and excludes it from bulk conversion even if the share goes offline. The clickable **On Audiobookshelf** badge opens the matching folder. Manual conversion remains available, and the **LAABS** badge continues to represent recorded conversion history.

## Scan and match

- Select Windows-accessible roots from mapped drives or UNC shares. Each root can have multiple relative folder templates.
- Scan all source books in the current AudioForge library by default, with an option to limit the scan to one bookshelf.
- Render folder paths using the effective author and both the cleaned and displayed titles. Match paths exactly, ignoring case. Skip a template for a book when a required token is missing.
- If a book has no exact match in a root, search all descendant folders beneath its resolved author folder for the template's final title folder name, ignoring intermediate series folders. Templates with a distinct author segment and a final title segment support this fallback even when intermediate series metadata is missing. The recursive search checks directory names and does not follow linked subfolders.
- Within that author search only, compare the full title after collapsing whitespace and ignoring a four-digit year followed by a dash, trailing `(Unabridged)` or `(Abridged)` labels, and trailing square-bracketed tags containing letters. For example, `Blackwood Farm` matches `2002 - Blackwood Farm (Unabridged)  [The Vampire Chronicles ]`. It does not match `Blackwood Farm 2`. Save the requested relative path for metadata checks and the actual folder path for opening the match.
- A single book may have multiple matching folders. The preview lists shared folders and their claimants as ambiguous. A book with an ambiguous result remains eligible for conversion unless it also has a confirmed match. Correct the templates or book metadata and rescan to resolve an ambiguity.
- Preview counts and paths, then apply clear matches together.

## Saved results

Keep one local match index per AudioForge library, keyed by source path. A successful scan replaces results for the roots and books it checked once applied. Keep the last successful results for unreachable roots and report that those roots could not be checked. A source book moved to a different path needs a rescan.

Re-evaluate saved paths against current book metadata and their original matching templates. Saving the removal of a root clears that root's matches. Saving template edits keeps previous results until a successful replacement scan is applied.
