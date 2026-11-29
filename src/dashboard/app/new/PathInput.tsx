import { useCallback, useId, type ChangeEvent, type FC, type KeyboardEvent } from "react";
import { usePathSuggestions } from "../hooks/usePathSuggestions.ts";
import { input, label } from "../ui/styles.ts";

type PathInputProps = {
  id: string;
  labelText: string;
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  invalid?: boolean;
  /** Takes focus when its step opens, ahead of the step's first field. */
  autoFocus?: boolean;
};

/** A path under the dashboard's folder, with the matching files and folders offered as you type. */
export const PathInput: FC<PathInputProps> = ({ id, labelText, value, onChange, onKeyDown, invalid = false, autoFocus = false }) => {
  const listId = useId();
  const entries = usePathSuggestions(value);
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onChange(event.currentTarget.value);
  }, [onChange]);

  return (
    <div className="space-y-1">
      <label htmlFor={id} className={label()}>
        {labelText}
      </label>
      <input
        id={id}
        data-autofocus={autoFocus || undefined}
        list={listId}
        value={value}
        onChange={handleChange}
        onKeyDown={onKeyDown}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={invalid}
        className={input({ mono: true, invalid, class: "text-base" })}
      />
      <datalist id={listId}>
        {entries.map(entry => (
          <option key={entry.path} value={entry.path}>
            {entry.dir ? "folder" : "file"}
          </option>
        ))}
      </datalist>
    </div>
  );
};
