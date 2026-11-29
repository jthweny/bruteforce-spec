import { useCallback, useState, type FC, type ReactNode, type SyntheticEvent } from "react";
import { cn } from "../lib/cn.ts";

type DisclosureProps = {
  title: ReactNode;
  /** Shown after the title in ink-2: sizes, counts, states. */
  aside?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
  className?: string;
};

/** A hairline section that opens and closes; its body mounts only while open, so closed ones fetch nothing. */
export const Disclosure: FC<DisclosureProps> = ({ title, aside, defaultOpen = false, children, className }) => {
  const [open, setOpen] = useState(defaultOpen);
  const handleToggle = useCallback((event: SyntheticEvent<HTMLDetailsElement>) => {
    setOpen(event.currentTarget.open);
  }, []);

  return (
    <details open={open} onToggle={handleToggle} className={cn("group border-t border-line", className)}>
      <summary className="flex h-7 list-none items-center gap-2 text-base font-medium text-ink hover:bg-sunken">
        <svg aria-hidden="true" viewBox="0 0 10 10" className="size-2.5 shrink-0 text-ink-3 group-open:rotate-90">
          <path d="M3.5 2 6.5 5 3.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" fill="none" />
        </svg>
        <span className="truncate">{title}</span>
        {aside ? <span className="truncate font-normal text-ink-2">{aside}</span> : null}
      </summary>
      {open ? <div className="pb-3 pl-4.5">{children}</div> : null}
    </details>
  );
};
