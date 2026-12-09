import { useCallback, useState, type FC } from "react";
import { isSoundMuted, playNotificationChime, setSoundMuted } from "../lib/sound.ts";
import { button } from "../ui/styles.ts";

export const SoundToggle: FC = () => {
  const [muted, setMuted] = useState<boolean>(() => isSoundMuted());

  const onToggle = useCallback(() => {
    setMuted(previous => {
      const next = !previous;
      setSoundMuted(next);
      if (!next) {
        playNotificationChime("pause");
      }
      return next;
    });
  }, []);

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={!muted}
      title={muted ? "Unmute pause and completion chime" : "Mute pause and completion chime"}
      className={button({ intent: "quiet", size: "sm" })}
    >
      {muted ? "Muted" : "Chime"}
    </button>
  );
};
