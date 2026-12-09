## Questions investigated
- What is the most reliable local document parser for PDF and DOCX without native binaries?
- How do modern local search tools handle incremental re-indexing on macOS and Linux?
- What chunking and citation strategies keep exact page/section references accurate?

## Findings
- Pure-JS PDF text extraction (`pdfjs-dist`) reliably exposes per-page text items and bounding boxes, avoiding poppler/native build issues (https://mozilla.github.io/pdf.js/).
- SQLite FTS5 with BM25 ranking is built into Bun and Node >= 22 (`node:sqlite`), supporting fast incremental upserts and snippet highlighting with zero external services (https://www.sqlite.org/fts5.html).
- Watching directories via native `fs.watch` recursive mode on macOS/Windows plus mtime+size scans on startup catches offline edits cleanly (https://nodejs.org/api/fs.html#fswatchfilename-options-listener).

## Sources
- https://mozilla.github.io/pdf.js/ — verified pure-JS page-level PDF text extraction API
- https://www.sqlite.org/fts5.html — verified FTS5 BM25 ranking and incremental index updates
- https://nodejs.org/api/fs.html#fswatchfilename-options-listener — verified fs.watch recursive support and caveats
