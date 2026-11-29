import { useCallback, type ChangeEvent, type FC } from "react";
import type { NewSpec } from "../../hooks/useNewSpec.ts";
import type { SettingFieldView } from "../../lib/schema.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { help, input, label } from "../../ui/styles.ts";

type StepProps = {
  spec: NewSpec;
};

const HINTS: Partial<Record<NonNullable<SettingFieldView["value"]>, string>> = {
  duration: "A time like 45m, 90s or 2h.",
  models: "Comma-separated model names.",
  paths: "Comma-separated paths.",
  choices: "Comma-separated.",
};

export const SettingsStep: FC<StepProps> = ({ spec }) => {
  const { fields, draft, setSetting, settingErrors } = spec;
  const changed = fields.filter(field => {
    const value = draft.settings[field.name];
    return value === true || (typeof value === "string" && value.trim() !== "");
  }).length;

  return (
    <Disclosure title={`Show the other ${fields.length} settings`} aside={changed ? `${changed} changed` : undefined} className="border-b">
      <div className="space-y-3">
          {fields.map(field => (
            <SettingInput key={field.name} field={field} value={draft.settings[field.name]} error={settingErrors[field.name]} onChange={setSetting} />
          ))}
      </div>
    </Disclosure>
  );
};

type SettingInputProps = {
  field: SettingFieldView;
  value: string | boolean | undefined;
  error: string | undefined;
  onChange: (name: string, value: string | boolean) => void;
};

/** One setting, drawn by the kind of value it takes. */
const SettingInput: FC<SettingInputProps> = ({ field, value, error, onChange }) => {
  const id = `setting-${field.name}`;
  const onInput = useCallback((event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    onChange(field.name, event.currentTarget.value);
  }, [field.name, onChange]);
  const onCheck = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onChange(field.name, event.currentTarget.checked);
  }, [field.name, onChange]);
  const describedBy = `${id}-help`;
  const flag = <span className="font-mono text-xs text-ink-2">--{field.name}</span>;

  if (field.value === undefined) {
    return (
      <label htmlFor={id} className="flex min-h-7 items-center gap-2">
        <input id={id} type="checkbox" checked={value === true} onChange={onCheck} className="size-3.5 shrink-0 accent-accent" />
        <span className="text-base text-ink">
          {field.help} {flag}
        </span>
      </label>
    );
  }

  const text = typeof value === "string" ? value : "";
  const notes = [HINTS[field.value], field.default ? `Default: ${field.default}.` : undefined].filter(Boolean).join(" ");
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={label()}>
        {field.help} {flag}
      </label>
      {field.value === "choice" ? (
        <select id={id} value={text} onChange={onInput} aria-describedby={describedBy} className={input({ mono: true, class: "text-base" })}>
          <option value="">Default</option>
          {field.choices?.map(choice => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          value={text}
          onChange={onInput}
          inputMode={field.value === "number" ? "numeric" : undefined}
          placeholder={field.default}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={error !== undefined}
          aria-describedby={describedBy}
          className={input({ mono: true, invalid: error !== undefined, class: "text-base" })}
        />
      )}
      <p id={describedBy} className={error ? "text-sm text-bad" : help()}>
        {error ?? notes}
      </p>
    </div>
  );
};
