import { useCallback, useState, type FC } from "react";
import { Markdown } from "./Markdown.tsx";
import { RawText } from "./RawText.tsx";
import { segment, segmentGroup } from "./styles.ts";

/** Above this size the raw view comes first: rendering a whole prompt as markdown stalls the page. */
const RENDER_LIMIT = 1024 * 1024;

type DocumentViewProps = {
  text: string;
  /** Markdown gets the Rendered/Raw switch; anything else is shown raw. */
  markdown: boolean;
  /** Which view opens first for markdown. */
  initial?: "rendered" | "raw";
  allowLargeRender?: boolean;
  label: string;
};

export const DocumentView: FC<DocumentViewProps> = ({ text, markdown, initial = "rendered", allowLargeRender = false, label }) => {
  const [rendered, setRendered] = useState(initial === "rendered" && (allowLargeRender || text.length <= RENDER_LIMIT));
  const showRendered = useCallback(() => {
    setRendered(true);
  }, []);
  const showRaw = useCallback(() => {
    setRendered(false);
  }, []);

  if (!markdown) {
    return <RawText text={text} />;
  }
  return (
    <div className="space-y-2">
      <div role="group" aria-label={`How to show ${label}`} className={segmentGroup()}>
        <button type="button" aria-pressed={rendered} onClick={showRendered} className={segment()}>
          Rendered
        </button>
        <button type="button" aria-pressed={!rendered} onClick={showRaw} className={segment()}>
          Raw
        </button>
      </div>
      {rendered ? <Markdown text={text} /> : <RawText text={text} />}
    </div>
  );
};
