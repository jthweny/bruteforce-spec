## Potential issues

- Paths can be long and hard to scan.

## Contrarian approach

### Summary

**Search first.** Find the matching paragraph across every file in the folder.

### Approach

Build a text index and preserve links to the original lines.

### Parts

- File reader: load the saved text.
- Index: map each section to its source line.

### Build order

1. Read one file end to end.
2. Add section navigation and test the keyboard path.

### Build effort

6 hours. Reading large documents is the main risk.

### Risks and unknowns

Documents with no headings need a readable fallback.

### Alternatives I rejected

- A hosted index: it would make ordinary local reading depend on network access.

### Deviations

None
