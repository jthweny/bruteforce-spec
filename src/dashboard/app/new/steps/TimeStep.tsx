import { useCallback, useMemo, type ChangeEvent, type FC } from "react";
import { MAX_ROUND_WIDTH } from "../../../../round-width.ts";
import { autoWidthFor, type NewSpec } from "../../hooks/useNewSpec.ts";
import { help, input, label } from "../../ui/styles.ts";
import { ChoiceList, type Choice } from "./ChoiceList.tsx";

type StepProps = {
  spec: NewSpec;
};

const TIME_CHOICES: Choice[] = [
  { value: "none", label: "No time limit" },
  { value: "limit", label: "Limit the run's active time" },
];

export const TimeStep: FC<StepProps> = ({ spec }) => {
  const { draft, update } = spec;
  const onTimeChoice = useCallback((value: string) => {
    update("noTimeLimit", value === "none");
  }, [update]);
  const onMinutes = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    update("minutes", event.currentTarget.value);
  }, [update]);
  const onWidthChoice = useCallback((value: string) => {
    update("autoWidth", value === "auto");
  }, [update]);
  const onWidth = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    update("width", event.currentTarget.value);
  }, [update]);
  const autoWidth = autoWidthFor(draft);
  const widthChoices = useMemo<Choice[]>(() => [
    { value: "auto", label: `Automatic: ${autoWidth} at once`, detail: "6 for runs up to an hour, one more per extra hour, up to 10" },
    { value: "fixed", label: "Set the number myself" },
  ], [autoWidth]);

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <ChoiceList name="time" legend="How long the run may take" value={draft.noTimeLimit ? "none" : "limit"} choices={TIME_CHOICES} onChange={onTimeChoice} />
        {draft.noTimeLimit ? null : (
          <div className="max-w-48 space-y-1">
            <label htmlFor="minutes" className={label()}>
              Minutes
            </label>
            <input id="minutes" inputMode="numeric" value={draft.minutes} onChange={onMinutes} className={input({ mono: true, class: "text-base" })} />
          </div>
        )}
        <p className={help()}>A soft cap: no new round starts once it would pass the limit.</p>
      </div>
      <div className="space-y-2">
        <ChoiceList name="width" legend="Parallel requests per round" value={draft.autoWidth ? "auto" : "fixed"} choices={widthChoices} onChange={onWidthChoice} />
        {draft.autoWidth ? null : (
          <div className="max-w-48 space-y-1">
            <label htmlFor="width" className={label()}>
              Requests at once (1 to {MAX_ROUND_WIDTH})
            </label>
            <input id="width" inputMode="numeric" value={draft.width} onChange={onWidth} className={input({ mono: true, class: "text-base" })} />
          </div>
        )}
      </div>
    </div>
  );
};
