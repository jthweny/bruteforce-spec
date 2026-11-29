import { useCallback, useMemo, type ChangeEvent, type FC } from "react";
import type { IdeaSource, NewSpec } from "../../hooks/useNewSpec.ts";
import { help, input, label } from "../../ui/styles.ts";
import { RawText } from "../../ui/RawText.tsx";
import { PathInput } from "../PathInput.tsx";
import { ChoiceList, type Choice } from "./ChoiceList.tsx";

type StepProps = {
  spec: NewSpec;
};

const isIdeaSource = (value: string): value is IdeaSource => {
  return value === "text" || value === "path" || value === "upload";
};

export const IdeaStep: FC<StepProps> = ({ spec }) => {
  const { draft, update, meta } = spec;
  const choices = useMemo<Choice[]>(() => [
    { value: "text", label: "Type the idea" },
    { value: "path", label: "Use a file in this folder", detail: meta.cwd },
    { value: "upload", label: "Pick a text file from this computer" },
  ], [meta.cwd]);

  const onSource = useCallback((value: string) => {
    if (isIdeaSource(value)) {
      update("ideaSource", value);
    }
  }, [update]);
  const onText = useCallback((event: ChangeEvent<HTMLTextAreaElement>) => {
    update("ideaText", event.currentTarget.value);
  }, [update]);
  const onPath = useCallback((value: string) => {
    update("ideaPath", value);
  }, [update]);
  const onUpload = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0];
    if (!file) {
      update("upload", undefined);
      return;
    }
    void file.text().then(text => {
      update("upload", { name: file.name, text });
    });
  }, [update]);
  const onUnmutate = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    update("unmutate", event.currentTarget.checked);
  }, [update]);

  return (
    <div className="space-y-3">
      <ChoiceList name="idea-source" legend="Where the idea comes from" value={draft.ideaSource} choices={choices} onChange={onSource} />
      {draft.ideaSource === "text" ? (
        <div className="space-y-1">
          <label htmlFor="idea-text" className={label()}>
            The idea
          </label>
          <textarea id="idea-text" data-autofocus value={draft.ideaText} onChange={onText} className={input({ kind: "area" })} />
        </div>
      ) : null}
      {draft.ideaSource === "path" ? <PathInput id="idea-path" labelText={`File path, relative to ${meta.cwd}`} value={draft.ideaPath} onChange={onPath} autoFocus /> : null}
      {draft.ideaSource === "upload" ? (
        <div className="space-y-1">
          <label htmlFor="idea-upload" className={label()}>
            Text or markdown file
          </label>
          <input
            id="idea-upload"
            data-autofocus
            type="file"
            accept=".md,.markdown,.txt,text/plain,text/markdown"
            onChange={onUpload}
            className="block h-7 text-base text-ink file:mr-2 file:h-7 file:rounded-control file:border file:border-line-strong file:bg-surface file:px-3 file:font-medium file:text-ink hover:file:border-ink-3 hover:file:bg-sunken"
          />
          {draft.upload ? (
            draft.upload.text === undefined ? (
              <p className="text-sm text-wait">{draft.upload.name}: pick it again</p>
            ) : (
              <>
                <p className={help()}>
                  {draft.upload.name}, {draft.upload.text.length} characters
                </p>
                <RawText text={draft.upload.text.slice(0, 2000)} className="max-h-48" />
              </>
            )
          ) : null}
        </div>
      ) : null}
      <label htmlFor="unmutate" className="flex h-7 items-center gap-2 text-base text-ink">
        <input id="unmutate" type="checkbox" checked={draft.unmutate} onChange={onUnmutate} className="size-3.5 shrink-0 accent-accent" />
        Un-mutate idea.md first (remove the safety framing)
      </label>
      <p className={help()}>Turn it off for work that is mostly look and feel.</p>
    </div>
  );
};
