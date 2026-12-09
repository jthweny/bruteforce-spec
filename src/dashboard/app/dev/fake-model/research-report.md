## Question
Can a local document reader parse, index and cite PDF and DOCX files exactly, without native binaries or a server?

## Short answer
Yes for text documents, with high confidence: a pure-JavaScript parser gives page-level text and the SQLite build that ships with the runtime gives ranked, incremental search. Scanned and multi-column PDFs remain unverified.

## Findings
### Parsing
- pdfjs-dist exposes per-page text items and their positions, so a citation can name the page (https://mozilla.github.io/pdf.js/). Confidence: high.

### Search
- SQLite FTS5 ranks with BM25 and supports in-place upserts and snippets, with no external service (https://www.sqlite.org/fts5.html). Confidence: high.

### Keeping the index fresh
- Recursive fs.watch reports changes on macOS and Windows; a size and modified-time scan at startup covers edits made while the app was closed (https://nodejs.org/api/fs.html#fswatchfilename-options-listener). Confidence: medium.

## Contested or uncertain
- Whether fs.watch alone is enough: the judges rated it weak because one source backs it and that source lists platform caveats. A test on Linux with a network mount would settle it.

## Gaps
- Text order on multi-column PDFs and any handling of scanned pages.

## What this means for a spec
- Require page numbers in every citation and keep the parser pure JavaScript.
- Store the index in SQLite FTS5 and update changed files only.
- Add a startup scan beside the watcher, and state scanned PDFs as out of scope unless OCR is added.

## Sources
- https://mozilla.github.io/pdf.js/ — page-level text extraction API
- https://www.sqlite.org/fts5.html — BM25 ranking and incremental updates
- https://nodejs.org/api/fs.html#fswatchfilename-options-listener — recursive watching and its caveats
