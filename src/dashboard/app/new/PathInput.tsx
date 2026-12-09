import { useCallback, useId, type ChangeEvent, type FC, type KeyboardEvent } from "react";
import { usePathSuggestions } from "../hooks/usePathSuggestions.ts";
import { input } from "../ui/styles.ts";

type PathInputProps = {
  id: string;
  /** Read by screen readers; the field sits inline in its stage row, so the label is not shown. */
  labelText: string;
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void;
  placeholder?: string;
  invalid?: boolean;
  className?: string;
};

/** A compact path under the dashboard's folder, with the matching files and folders offered as you type. */
export const PathInput: FC<PathInputProps> = ({ id, labelText, value, onChange, onKeyDown, placeholder, invalid = false, className }) => {
  const listId = useId();
  const entries = usePathSuggestions(value);
  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    onChange(event.currentTarget.value);
  }, [onChange]);

  return (
    <div className={className}>
      <label htmlFor={id} className="sr-only">
        {labelText}
      </label>
      <input
        id={id}
        placeholder={placeholder}
        list={listId}
        value={value}
        onChange={handleChange}
        onKeyDown={onKeyDown}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={invalid}
        className={input({ mono: true, invalid, class: "h-6 px-1.5" })}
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
