const SOUND_MUTED_KEY = "bf-sound-muted";

export type ChimeKind = "pause" | "done" | "failed";

export const isSoundMuted = (): boolean => {
  try {
    return localStorage.getItem(SOUND_MUTED_KEY) === "1";
  } catch {
    return false;
  }
};

export const setSoundMuted = (muted: boolean): void => {
  try {
    if (muted) localStorage.setItem(SOUND_MUTED_KEY, "1");
    else localStorage.removeItem(SOUND_MUTED_KEY);
  } catch {
    // Storage unavailable in restricted frames.
  }
};

/**
 * Plays a short, quiet two-note oscillator chime using Web Audio (100% offline,
 * zero external audio assets). Silently no-ops if muted or if Web Audio is blocked.
 */
export const playNotificationChime = (kind: ChimeKind): void => {
  if (isSoundMuted() || typeof window === "undefined") return;
  const AudioCtx = window.AudioContext;
  if (!AudioCtx) return;

  try {
    const ctx = new AudioCtx();
    const notes = kind === "pause"
      ? [523.25, 659.25]
      : kind === "done"
        ? [587.33, 783.99]
        : [392.0, 311.13];

    const startAt = ctx.currentTime + 0.01;
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, startAt + idx * 0.11);

      gain.gain.setValueAtTime(0.0001, startAt + idx * 0.11);
      gain.gain.exponentialRampToValueAtTime(0.07, startAt + idx * 0.11 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, startAt + idx * 0.11 + 0.18);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(startAt + idx * 0.11);
      osc.stop(startAt + idx * 0.11 + 0.19);
    });

    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 600);
  } catch {
    // Autoplay policy or headless browser without audio device.
  }
};
