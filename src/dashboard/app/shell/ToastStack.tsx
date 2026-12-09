import { type FC } from "react";
import { useNotifications } from "../hooks/useNotifications.ts";
import { StatusMark } from "../ui/StatusMark.tsx";
import { panel } from "../ui/styles.ts";

/**
 * Non-intrusive GPU-animated toast stack (`translate` + `opacity` only) for live run starts,
 * pauses, completions, failures, and finished harness memory scans.
 */
export const ToastStack: FC = () => {
  const { toasts, dismissToast } = useNotifications();
  if (!toasts.length) return null;

  return (
    <div
      role="region"
      aria-label="Live notifications"
      className="pointer-events-none fixed right-4 bottom-4 z-40 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {toasts.map(toast => (
        <div
          key={toast.id}
          className={panel({
            layer: "raised",
            class: "pointer-events-auto flex items-start gap-2 p-2.5 text-xs transition-[opacity,translate] duration-(--dur-small) ease-out starting:translate-y-2 starting:opacity-0",
          })}
        >
          <span className="mt-0.5 shrink-0">
            <StatusMark
              state={
                toast.tone === "wait"
                  ? "awaiting-answers"
                  : toast.tone === "bad"
                    ? "failed"
                    : toast.tone === "done"
                      ? "done"
                      : "running"
              }
            />
          </span>
          <a
            href={toast.href}
            onClick={() => dismissToast(toast.id)}
            className="min-w-0 flex-1 space-y-0.5 hover:underline"
          >
            <p className="truncate font-medium text-ink">{toast.title}</p>
            <p className="line-clamp-2 text-ink-2">{toast.detail}</p>
          </a>
          <button
            type="button"
            aria-label="Dismiss notification"
            onClick={() => dismissToast(toast.id)}
            className="shrink-0 rounded-chip px-1 text-ink-3 hover:bg-sunken hover:text-ink"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
};
