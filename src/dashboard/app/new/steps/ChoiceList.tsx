import { useCallback, type ChangeEvent, type FC } from "react";
import { cn } from "../../lib/cn.ts";

export type Choice = { value: string; label: string; detail?: string; disabled?: boolean };

type ChoiceListProps = {
  name: string;
  legend: string;
  value: string | undefined;
  choices: readonly Choice[];
  onChange: (value: string) => void;
};

/** Radio options in 28 px rows; arrow keys move between them natively. */
export const ChoiceList: FC<ChoiceListProps> = ({ name, legend, value, choices, onChange }) => {
  return (
    <fieldset>
      <legend className="mb-1 text-sm font-medium text-ink">{legend}</legend>
      {choices.map(choice => (
        <ChoiceItem key={choice.value} name={name} choice={choice} checked={choice.value === value} onChange={onChange} />
      ))}
    </fieldset>
  );
};

type ChoiceItemProps = {
  name: string;
  choice: Choice;
  checked: boolean;
  onChange: (value: string) => void;
};

const ChoiceItem: FC<ChoiceItemProps> = ({ name, choice, checked, onChange }) => {
  const id = `${name}-${choice.value}`;
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    if (event.currentTarget.checked) {
      onChange(choice.value);
    }
  }, [choice.value, onChange]);
  return (
    <label htmlFor={id} className={cn("flex h-7 items-center gap-2 rounded-control px-1 text-base", choice.disabled ? "cursor-not-allowed text-ink-2" : "hover:bg-sunken")}>
      <input id={id} type="radio" name={name} value={choice.value} checked={checked} disabled={choice.disabled} onChange={handleChange} className="size-3.5 shrink-0 accent-accent" />
      <span className={cn("shrink-0 text-ink", checked && "font-medium", choice.disabled && "text-ink-2")}>{choice.label}</span>
      {choice.detail ? <span title={choice.detail} className="min-w-0 truncate text-sm text-ink-2">{choice.detail}</span> : null}
    </label>
  );
};
