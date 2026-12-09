import { SETTING_FLAGS } from "./flags.ts";

/** Keep each setting in one argv entry: an empty override clears it, and a value starting with -- stays data. */
export function resumeArgs(settings: unknown): string[] {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("settings must be an object.");
  return Object.entries(settings).map(([name, value]) => {
    const flag = SETTING_FLAGS.find(item => item.name === name);
    if (!flag) throw new Error(`Unknown setting: ${name}.`);
    if (!flag.value) {
      if (typeof value !== "boolean") throw new Error(`${name} must be true or false.`);
    } else if (Array.isArray(value)) {
      if (!["models", "paths", "choices"].includes(flag.value) || !value.every(item => typeof item === "string" && item.trim() && !item.includes(","))) {
        throw new Error(`${name} cannot take this list.`);
      }
      return `--${name}=${value.join(",")}`;
    } else if (typeof value !== "string" && !(flag.value === "number" && Number.isSafeInteger(value))) {
      throw new Error(`${name} must be ${flag.value === "number" ? "a whole number" : "a string"}.`);
    }
    return `--${name}=${value}`;
  });
}
