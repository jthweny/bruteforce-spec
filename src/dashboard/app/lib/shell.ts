const SHELL_SAFE = /^[\w@%+=:,./-]+$/;

/** One argument as a POSIX shell reads it back, quoted only when it has to be. */
export const shellQuote = (value: string): string => {
  return SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
};
