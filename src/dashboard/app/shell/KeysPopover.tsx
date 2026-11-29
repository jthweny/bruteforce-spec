import { useCallback, type ChangeEvent, type FC } from "react";
import { useSingleKeys } from "../hooks/useHotkeys.ts";
import { Popover } from "../ui/Popover.tsx";
import { button } from "../ui/styles.ts";

export const KEYS_POPOVER_ID = "keys-popover";

/** Every key the dashboard knows, in the order the Keyboard section lists them. */
const KEY_LIST: readonly { keys: readonly string[]; does: string }[] = [
  { keys: ["/"], does: "Focus the run filter" },
  { keys: ["n"], does: "New spec" },
  { keys: ["1", "–", "6"], does: "Switch run tabs" },
  { keys: ["f"], does: "Toggle Follow" },
  { keys: ["?"], does: "Keys" },
  { keys: ["Esc"], does: "Close the drawer or a popover" },
  { keys: ["[", "]"], does: "Previous or next call" },
  { keys: ["↑", "↓", "j", "k"], does: "Move in a list" },
  { keys: ["Home", "End"], does: "First or last in a list" },
  { keys: ["Enter"], does: "Open in a list; next step in New spec" },
  { keys: ["⌘/Ctrl", "Enter"], does: "Send answers, submit Steer, or skip to Review" },
];

/** The 24 px "?" button; it opens the one Keys popover the shell renders. */
export const KeysButton: FC = () => {
  return (
    <Popover
      id={KEYS_POPOVER_ID}
      label="Keys"
      align="end"
      trigger={props => (
        <button type="button" {...props} aria-keyshortcuts="?" title="Keys (?)" className={button({ intent: "quiet", size: "sm", class: "w-6 px-0" })}>
          ?
        </button>
      )}
    >
      <KeysList />
    </Popover>
  );
};

/** The key list and the "Single-key shortcuts" switch (WCAG 2.1.4). */
const KeysList: FC = () => {
  const [singleKeys, setSingleKeys] = useSingleKeys();
  const onSwitch = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setSingleKeys(event.currentTarget.checked);
  }, [setSingleKeys]);

  return (
    <div className="w-80 space-y-2">
      <dl className="space-y-1">
        {KEY_LIST.map(entry => (
          <div key={entry.does} className="flex items-center gap-3">
            <dt className="flex w-24 shrink-0 flex-wrap gap-1">
              {entry.keys.map(key => (key === "–" ? <span key={key} className="text-ink-2">–</span> : (
                <kbd key={key} className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-chip border border-line bg-sunken px-1 font-mono text-xs text-ink">
                  {key}
                </kbd>
              )))}
            </dt>
            <dd className="text-sm text-ink-2">{entry.does}</dd>
          </div>
        ))}
      </dl>
      <label className="flex h-7 items-center gap-2 border-t border-line pt-2 text-sm text-ink">
        <input type="checkbox" role="switch" checked={singleKeys} onChange={onSwitch} className="size-3.5 accent-accent" />
        Single-key shortcuts
      </label>
    </div>
  );
};
