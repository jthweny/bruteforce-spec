import { spawn } from "node:child_process";

export const SLEEP_TICK_MS = 1_000;
export const SLEEP_GAP_MS = 15_000;
export const WAKE_SETTLE_MS = 60_000;

export interface ScheduledTimer {
  cancel(): void;
  unref?(): void;
}

export interface ClockEnv {
  now(): number;
  schedule(fn: () => void, ms: number): ScheduledTimer;
}

const DEFAULT_CLOCK: ClockEnv = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    return {
      cancel: () => clearTimeout(handle),
      unref: () => { handle.unref?.(); },
    };
  },
};

export interface AwakeTimeoutOptions {
  tickMs?: number;
  gapMs?: number;
  clock?: ClockEnv;
}

export interface AwakeTimeout {
  sample(): void;
  cancel(): void;
  didSleep(): boolean;
  awakeMs(): number;
}

/**
 * Fires `onTimeout` only after `timeoutMs` of awake time, not wall-clock time spent in system sleep.
 * Keeps the Node event loop alive while active, matching `setTimeout`.
 */
export function startAwakeTimeout(timeoutMs: number, onTimeout: () => void, options: AwakeTimeoutOptions = {}): AwakeTimeout {
  const clock = options.clock ?? DEFAULT_CLOCK;
  const tickMs = options.tickMs ?? SLEEP_TICK_MS;
  const gapMs = options.gapMs ?? SLEEP_GAP_MS;
  let lastTick = clock.now();
  let scheduled = 0;
  let awake = 0;
  let slept = false;
  let done = false;
  let timer: ScheduledTimer | undefined;

  const sample = () => {
    const current = clock.now();
    const delta = Math.max(0, current - lastTick);
    lastTick = current;
    if (delta > gapMs) {
      slept = true;
      awake += Math.min(delta, scheduled || tickMs);
    } else {
      awake += delta;
    }
  };

  const arm = () => {
    const remaining = timeoutMs - awake;
    if (remaining <= 0) {
      done = true;
      timer = undefined;
      onTimeout();
      return;
    }
    scheduled = Math.min(tickMs, remaining);
    timer = clock.schedule(() => {
      if (done) return;
      sample();
      arm();
    }, scheduled);
  };

  arm();
  return {
    sample,
    cancel() {
      done = true;
      if (timer !== undefined) {
        timer.cancel();
        timer = undefined;
      }
    },
    didSleep() {
      sample();
      return slept;
    },
    awakeMs() {
      sample();
      return awake;
    },
  };
}

export interface AwakeClockOptions {
  tickMs?: number;
  gapMs?: number;
  settleMs?: number;
  clock?: ClockEnv;
  background?: boolean;
}

/**
 * Tracks awake runtime and system sleep/wake transitions for one run.
 * Its background heartbeat is unref'd so it never keeps Node alive on its own.
 */
export class AwakeClock {
  private readonly clock: ClockEnv;
  private readonly tickMs: number;
  private readonly gapMs: number;
  private readonly settleMs: number;
  private lastTick: number;
  private awakeTotal = 0;
  private sleeps = 0;
  private awakeSinceWake = 0;
  private timer: ScheduledTimer | undefined;
  private stopped = false;

  constructor(options: AwakeClockOptions = {}) {
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.tickMs = options.tickMs ?? SLEEP_TICK_MS;
    this.gapMs = options.gapMs ?? SLEEP_GAP_MS;
    this.settleMs = options.settleMs ?? WAKE_SETTLE_MS;
    this.lastTick = this.clock.now();
    if (options.background !== false) this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    const handle = this.clock.schedule(() => {
      this.timer = undefined;
      if (this.stopped) return;
      this.sample();
      this.schedule();
    }, this.tickMs);
    handle.unref?.();
    this.timer = handle;
  }

  sample(): void {
    const current = this.clock.now();
    const delta = Math.max(0, current - this.lastTick);
    this.lastTick = current;
    if (delta > this.gapMs) {
      this.sleeps++;
      this.awakeSinceWake = 0;
      this.awakeTotal += Math.min(delta, this.tickMs);
    } else {
      this.awakeTotal += delta;
      if (this.sleeps > 0) this.awakeSinceWake += delta;
    }
  }

  awakeMs(): number {
    this.sample();
    return this.awakeTotal;
  }

  sleepCount(): number {
    this.sample();
    return this.sleeps;
  }

  /** Continuous awake time still needed after a wake before starting or retrying calls. */
  wakeRemainingMs(): number {
    this.sample();
    return this.sleeps > 0 ? Math.max(0, this.settleMs - this.awakeSinceWake) : 0;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      this.timer.cancel();
      this.timer = undefined;
    }
  }
}

/**
 * Prevents macOS idle sleep while this process runs. Clamshell sleep on battery still happens,
 * which `AwakeClock` and `startAwakeTimeout` handle separately.
 */
export function preventIdleSleep(): () => void {
  if (process.platform !== "darwin") return () => {};
  try {
    const child = spawn("caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    return () => {
      try { child.kill(); } catch {}
    };
  } catch {
    return () => {};
  }
}
