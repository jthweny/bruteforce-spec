import type { z } from "zod";
import { apiErrorSchema } from "./schema.ts";

/** A failed API call. `status` is absent when the server could not be reached at all. */
export class ApiRequestError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status: number | undefined) {
    super(message);
    this.status = status;
  }
}

export const isNotFound = (error: unknown): boolean => {
  return error instanceof ApiRequestError && error.status === 404;
};

export const errorMessage = (error: unknown): string => {
  return error instanceof Error ? error.message : String(error);
};

const send = async (path: string, init?: RequestInit): Promise<Response> => {
  let response: Response;
  try {
    response = await fetch(path, init);
  } catch (error) {
    if (init?.signal?.aborted) {
      throw error;
    }
    throw new ApiRequestError(`The dashboard server at ${location.host} is not answering.`, undefined);
  }
  if (response.ok) {
    return response;
  }
  const text = await response.text();
  const parsed = apiErrorSchema.safeParse(safeJson(text));
  throw new ApiRequestError(parsed.success ? parsed.data.error : `The server answered ${response.status}.`, response.status);
};

const safeJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const parseWith = <S extends z.ZodType>(schema: S, value: unknown): z.output<S> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiRequestError(`The server sent data this page does not understand: ${parsed.error.issues[0]?.message ?? "unknown shape"}.`, 500);
  }
  return parsed.data;
};

export const getJson = async <S extends z.ZodType>(path: string, schema: S): Promise<z.output<S>> => {
  const response = await send(path);
  return parseWith(schema, await response.json());
};

export const postJson = async <S extends z.ZodType>(path: string, body: unknown, schema: S): Promise<z.output<S>> => {
  const response = await send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return parseWith(schema, await response.json());
};

/** A text response; aborting `signal` rejects with the abort error itself. */
export const getText = async (path: string, signal?: AbortSignal): Promise<string> => {
  const response = await send(path, signal ? { signal } : undefined);
  return response.text();
};

/** Parses one SSE `data` payload with a schema; undefined when it does not fit. */
export const parseEvent = <S extends z.ZodType>(schema: S, data: unknown): z.output<S> | undefined => {
  if (typeof data !== "string") {
    return undefined;
  }
  const parsed = schema.safeParse(safeJson(data));
  return parsed.success ? parsed.data : undefined;
};

export const runPath = (id: string, action?: string): string => {
  return `/api/runs/${encodeURIComponent(id)}${action ? `/${action}` : ""}`;
};
