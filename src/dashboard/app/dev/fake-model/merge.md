## Summary

**Section index.** One list of headings beside the active document.

## Approach

Focus the selected heading (N-001), keep paragraphs selectable (N-002), and show the file path (N-003).

## Parts

- File reader: load the saved text.
- Index: map each section to its source line.

## Build order

1. Read one file end to end.
2. Add section navigation and test the keyboard path.

## Build effort

6 hours. Reading large documents is the main risk.

## Risks and unknowns

Documents with no headings need a readable fallback.

## Alternatives I rejected

- A hosted index: it would make ordinary local reading depend on network access.

## Deviations

None
