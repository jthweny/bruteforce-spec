import { useCallback, type ChangeEvent, type FC } from "react";
import type { NewSpec } from "../hooks/useNewSpec.ts";
import { cn } from "../lib/cn.ts";
import { fieldDomId, fieldLabel, flagPlaceholder } from "../lib/setup.ts";
import { input } from "../ui/styles.ts";

const WIDTHS = { xs: "w-12", sm: "w-20", md: "w-36", lg: "w-56", xl: "w-72" } as const;

export type FieldWidth = keyof typeof WIDTHS;

type FlagFieldProps = {
  setup: NewSpec;
  /** The CLI flag, like "blind-seeds". */
  name: string;
  width: FieldWidth;
  /** Text after the box, like "%". */
  suffix?: string;
  disabled?: boolean;
};

/** One CLI flag as a compact labelled box. Empty means the default shown in it; hovering shows the flag's help. */
export const FlagField: FC<FlagFieldProps> = ({ setup, name, width, suffix, disabled = false }) => {
  const { meta, catalog, fields, draft, errors, setFlag } = setup;
  const backendDefaultModel = catalog?.defaultModel ?? meta.backends.find(item => item.name === draft.backend)?.defaultModel;
  const onInput = useCallback((event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setFlag(name, event.currentTarget.value);
  }, [name, setFlag]);
  const onCheck = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setFlag(name, event.currentTarget.checked ? "true" : "");
  }, [name, setFlag]);
  const field = fields.get(name);
  if (!field) {
    return null;
  }
  const id = fieldDomId(name);
  const value = draft.flags[name] ?? "";
  const error = errors[name];
  const placeholder = flagPlaceholder(name, draft, fields, backendDefaultModel);
  const title = error ?? (field.default ? `${field.help}. Default: ${field.default}.` : `${field.help}.`);
  if (field.value === undefined) {
    return (
      <label htmlFor={id} title={title} className="flex items-center gap-1.5 text-sm text-ink-2">
        <input id={id} type="checkbox" checked={value === "true"} disabled={disabled} onChange={onCheck} className="size-3.5 shrink-0 accent-accent" />
        {fieldLabel(name, draft)}
      </label>
    );
  }
  return (
    <label htmlFor={id} title={title} className="flex items-center gap-1.5 text-sm text-ink-2">
      <span className="whitespace-nowrap">{fieldLabel(name, draft)}</span>
      {field.value === "choice" ? (
        <select id={id} value={value} disabled={disabled} onChange={onInput} className={input({ class: cn("h-6 px-1 text-sm", WIDTHS[width]) })}>
          <option value="">{`${placeholder} (default)`}</option>
          {field.choices?.map(choice => (
            <option key={choice} value={choice}>{choice}</option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          value={value}
          disabled={disabled}
          onChange={onInput}
          placeholder={placeholder}
          inputMode={field.value === "number" ? "numeric" : undefined}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={error !== undefined}
          className={input({ mono: true, invalid: error !== undefined, class: cn("h-6 px-1.5", WIDTHS[width]) })}
        />
      )}
      {suffix ? <span>{suffix}</span> : null}
    </label>
  );
};
