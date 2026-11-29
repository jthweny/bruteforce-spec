import { useCallback, useState, type FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { useRunFile } from "../../hooks/useRunFile.ts";
import { formatBytes, isMarkdownPath } from "../../lib/format.ts";
import { Button } from "../../ui/Button.tsx";
import { DocumentView } from "../../ui/DocumentView.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { RawText } from "../../ui/RawText.tsx";
import { Skeleton } from "../../ui/Skeleton.tsx";

const LARGE_BYTES = 1024 * 1024;
const JSON_PATH = /\.jsonl?$/i;

type RunDocumentProps = {
  path: string;
  /** What to say when the run has not written this file. */
  missing: string;
  initial?: "rendered" | "raw";
};

/** One file of the run folder, refetched whenever its mtime changes. Over 1 MB opens Raw with Rendered on request. */
export const RunDocument: FC<RunDocumentProps> = ({ path, missing, initial }) => {
  const { runId, files } = useRunData();
  const meta = files.get(path);
  const file = useRunFile(runId, meta);
  const [renderLarge, setRenderLarge] = useState(false);
  const requestRender = useCallback(() => {
    setRenderLarge(true);
  }, []);

  switch (file.status) {
    case "ready": {
      const markdown = isMarkdownPath(path);
      const large = meta !== undefined && meta.size > LARGE_BYTES;
      if (JSON_PATH.test(path)) {
        return <RawText text={file.text} />;
      }
      if (markdown && large && !renderLarge) {
        return (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <Notice role="status">Large file ({formatBytes(meta.size)}), shown raw.</Notice>
              <Button size="sm" onClick={requestRender}>
                Render anyway
              </Button>
            </div>
            <RawText text={file.text} />
          </div>
        );
      }
      return <DocumentView key={`${path}-${renderLarge}`} text={file.text} markdown={markdown} initial={renderLarge ? "rendered" : initial} allowLargeRender={renderLarge} label={path} />;
    }
    case "missing":
      return <Notice>{missing}</Notice>;
    case "error":
      return (
        <Notice tone="bad" role="alert">
          {file.message}
        </Notice>
      );
    case "idle":
    case "loading":
      return <Skeleton lines={8} height={18} className="max-w-[72ch]" />;
    default:
      return null;
  }
};
