## Well supported
- pdfjs-dist exposes per-page text items with positions — its own documentation shows the page-level API (https://mozilla.github.io/pdf.js/).
- SQLite FTS5 ranks with BM25 and updates rows in place — the FTS5 reference documents both (https://www.sqlite.org/fts5.html).

## Contested or weak
- Recursive fs.watch catches every offline edit — one source, and the Node documentation itself lists platform caveats (https://nodejs.org/api/fs.html#fswatchfilename-options-listener).

## Gaps
- How well does text extraction hold up on multi-column and scanned PDFs?

## What matters most
1. Page-level extraction without native binaries, because exact citations depend on it.
2. In-place FTS5 updates, because they decide whether re-indexing stays incremental.
3. Offline-edit detection, because a stale index gives wrong answers silently.
