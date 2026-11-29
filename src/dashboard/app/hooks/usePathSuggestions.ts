import { useEffect, useState } from "react";
import { getJson } from "../lib/http.ts";
import { pathSuggestionsSchema } from "../lib/schema.ts";

export type PathEntry = { path: string; dir: boolean };

const DEBOUNCE_MS = 150;

const fetchSuggestions = async (prefix: string): Promise<PathEntry[]> => {
  const result = await getJson(`/api/paths?prefix=${encodeURIComponent(prefix)}`, pathSuggestionsSchema);
  return result.entries;
};

/** Files and folders under the dashboard's folder that start with what was typed. */
export const usePathSuggestions = (prefix: string): PathEntry[] => {
  const [entries, setEntries] = useState<PathEntry[]>([]);

  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      fetchSuggestions(prefix).then(
        found => {
          if (active) {
            setEntries(found);
          }
        },
        () => {
          if (active) {
            setEntries([]);
          }
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [prefix]);

  return entries;
};

/** Undefined when `path` is a file under the dashboard's folder, otherwise why it cannot be used. */
export const checkFilePath = async (path: string, cwd: string): Promise<string | undefined> => {
  const trimmed = path.trim();
  if (!trimmed) {
    return "Type a file path.";
  }
  // Ask for the name without a trailing slash, so a folder comes back as itself ("src/") instead of its contents.
  const name = trimmed.replace(/\/+$/, "");
  const entries = await fetchSuggestions(name);
  const match = entries.find(entry => entry.path === name || entry.path === `${name}/`);
  if (!match) {
    return `No file at ${trimmed} under ${cwd}.`;
  }
  return match.dir ? `${trimmed} is a folder. Pick a file inside it.` : undefined;
};
