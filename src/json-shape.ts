export const FIELD_NAME = /^[\w.[\]:-]{1,60}$/;

/** Field names with type markers. Every value is dropped, and keys that look like record ids collapse to <key>. */
export function shapeOf(value: unknown, depth = 0): string {
  if (value === null) return "null";
  if (depth >= 6) return "…";
  if (Array.isArray(value)) return value.length ? `[${shapeOf(value[0], depth + 1)}]` : "[]";
  if (typeof value === "object") {
    if (depth >= 4) return "object";
    const fields = new Map<string, string>();
    for (const [key, item] of Object.entries(value).slice(0, 24)) {
      const name = FIELD_NAME.test(key) && !/^\d+$|^(?=.*\d)[\w-]{16,}$/.test(key) ? key : "<key>";
      if (!fields.has(name)) fields.set(name, shapeOf(item, depth + 1));
    }
    return `{ ${[...fields].map(([name, kind]) => `${name}: ${kind}`).join(", ")} }`;
  }
  if (typeof value !== "string") return typeof value;
  return /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?$/.test(value) ? "date-time"
    : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(value) ? "uuid"
    : /^https?:\/\//i.test(value) ? "url"
    : /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? "email" : "string";
}

/** The shape of JSON text, or nothing when it does not parse. */
export function jsonShape(text: string): string {
  try { return shapeOf(JSON.parse(text)); }
  catch { return ""; }
}

/** A path with record ids replaced, so one line stands for every record of a route. */
export const routeTemplate = (path: string): string => path.split("/")
  .map(part => /^\d+$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-|^(?=.*\d)[A-Za-z0-9_-]{20,}$/i.test(part) ? "{id}" : part).join("/");
