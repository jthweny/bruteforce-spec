import { useCallback, type FC } from "react";
import { useNotifications, type DashboardNotification } from "../hooks/useNotifications.ts";
import { cn } from "../lib/cn.ts";
import { hidePopover, Popover } from "../ui/Popover.tsx";
import { StatusMark } from "../ui/StatusMark.tsx";
import { button, tag } from "../ui/styles.ts";

export const NOTIFICATIONS_POPOVER_ID = "notifications-popover";

export const NotificationsButton: FC = () => {
  const { badgeCount } = useNotifications();
  return (
    <Popover
      id={NOTIFICATIONS_POPOVER_ID}
      label="Notifications and pending memory reviews"
      align="end"
      trigger={props => (
        <button
          type="button"
          {...props}
          title={badgeCount > 0 ? `${badgeCount} notifications or pending memory reviews` : "Notifications"}
          className={button({
            intent: "quiet",
            size: "sm",
            class: cn("gap-1 px-1.5", badgeCount > 0 && "text-ink"),
          })}
        >
          <span>Alerts</span>
          {badgeCount > 0 ? (
            <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-chip bg-wait-soft px-1 font-mono text-xs font-medium text-wait tabular-nums">
              {badgeCount}
            </span>
          ) : null}
        </button>
      )}
    >
      <NotificationsInbox />
    </Popover>
  );
};

const NotificationsInbox: FC = () => {
  const { items, badgeCount, markRead, markAllRead } = useNotifications();

  return (
    <div className="w-84 space-y-2">
      <div className="flex items-center justify-between gap-2 border-b border-line pb-1.5">
        <span className="text-xs font-medium text-ink">
          Notifications &amp; memory reviews
        </span>
        {badgeCount > 0 ? (
          <button
            type="button"
            onClick={markAllRead}
            className="text-xs text-accent hover:underline"
          >
            Mark read
          </button>
        ) : null}
      </div>

      {items.length === 0 ? (
        <p className="py-3 text-center text-xs text-ink-3">
          All caught up — no pending memory diffs, paused runs, or recent alerts.
        </p>
      ) : (
        <ul className="max-h-80 divide-y divide-line overflow-auto">
          {items.map(item => (
            <NotificationRow key={item.id} item={item} onSelect={markRead} />
          ))}
        </ul>
      )}
    </div>
  );
};

type NotificationRowProps = {
  item: DashboardNotification;
  onSelect: (id: string) => void;
};

const NotificationRow: FC<NotificationRowProps> = ({ item, onSelect }) => {
  const handleClick = useCallback(() => {
    onSelect(item.id);
    hidePopover(NOTIFICATIONS_POPOVER_ID);
  }, [item.id, onSelect]);

  return (
    <li>
      <a
        href={item.href}
        onClick={handleClick}
        className={cn(
          "flex items-start gap-2 rounded-control px-2 py-2 text-xs transition-colors duration-(--dur-press) hover:bg-sunken",
          item.read && "opacity-65",
        )}
      >
        <span className="mt-0.5 shrink-0">
          <StatusMark
            state={
              item.tone === "wait"
                ? "awaiting-answers"
                : item.tone === "bad"
                  ? "failed"
                  : item.tone === "done"
                    ? "done"
                    : "running"
            }
          />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate font-medium text-ink">{item.title}</span>
            {item.persistent && !item.read ? <span className={tag({ tone: "wait" })}>Action</span> : null}
          </div>
          <p className="line-clamp-2 text-ink-2">{item.detail}</p>
        </div>
      </a>
    </li>
  );
};
