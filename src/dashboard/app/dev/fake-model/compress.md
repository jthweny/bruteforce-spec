## Where this differs from what you asked

Nothing. This follows the original request.

## Goal

Read local Markdown documents.

## The approach

Use a compact section index beside the document.

## Parts

- File reader for Markdown and raw text.
- Section index linked to headings.

## How it works

Keep heading focus (N-001), leave text selectable (N-002), and show the file path (N-003).

## Build order

1. Read one file.
2. Add heading navigation.

## Edge cases and failures

If a document has no headings, show the full text without an outline.

## Out of scope

Hosting or editing documents.

## Risks and open questions

Large documents may need time to render.

## Approaches we rejected

A hosted reader would require uploading local files.

## Done means

Open a file, use the heading index, and copy its contents.

## Dropped notes

{"dropped":[]}
