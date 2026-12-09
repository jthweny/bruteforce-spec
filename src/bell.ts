/**
 * Terminal notification bell (`\x07` BEL) emitted when a run pauses for human input,
 * completes, or fails. Muted automatically under `--json`, `--no-bell`, or non-TTY streams.
 */
export type BellTarget = {
  isTTY?: boolean;
  write(chunk: string): boolean;
};

export const ringTerminalBell = (
  options: { enabled: boolean; json: boolean; stream?: BellTarget },
): boolean => {
  if (!options.enabled || options.json) return false;
  const target = options.stream ?? process.stderr;
  if (!target.isTTY) return false;
  target.write("\x07");
  return true;
};
