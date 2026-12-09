## Angle
Treat the reader as a search product first and a viewer second: the decision turns on whether local parsing and indexing can stay fast and exact without native binaries or a server.

## Questions
- Which pure-JavaScript parsers extract page-level text from PDF and DOCX reliably enough to cite exact pages?
- Does SQLite FTS5, as shipped with Bun and Node 22, handle incremental re-indexing of a few thousand documents without a full rebuild?
- How do existing local document tools detect edits made while the app was closed?

## Hypotheses
A pure-JavaScript PDF parser is good enough for text PDFs and fails on scanned ones; a benchmark showing garbled text order on multi-column pages would prove the first half wrong. FTS5 upserts stay fast at this scale; index times that grow with the whole corpus instead of the changed files would prove it wrong.

## Where to look
Parser documentation and issue trackers, the SQLite FTS5 reference, the Node and Bun file-watching documentation, and the changelogs of two or three open-source local search tools.
