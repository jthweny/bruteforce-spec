## Summary

**Plain reader.** Read the original file with as few controls as possible.

## Approach

Render the file and show raw text if it cannot be rendered.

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
