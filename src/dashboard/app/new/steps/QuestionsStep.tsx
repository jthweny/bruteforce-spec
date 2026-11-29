import { useCallback, type ChangeEvent, type FC } from "react";
import type { NewSpec } from "../../hooks/useNewSpec.ts";

type StepProps = {
  spec: NewSpec;
};

export const QuestionsStep: FC<StepProps> = ({ spec }) => {
  const { draft, update } = spec;
  const onChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    update("ask", event.currentTarget.checked);
  }, [update]);

  return (
    <label htmlFor="ask" className="flex h-7 items-center gap-2 text-base text-ink">
      <input id="ask" type="checkbox" checked={draft.ask} onChange={onChange} className="size-3.5 shrink-0 accent-accent" />
      Pause after the intent step so I can answer questions
    </label>
  );
};
