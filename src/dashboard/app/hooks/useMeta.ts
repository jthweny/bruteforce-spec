import { useEffect, useState } from "react";
import { errorMessage, getJson } from "../lib/http.ts";
import { metaSchema, type MetaView } from "../lib/schema.ts";

export type MetaState = { status: "loading" } | { status: "ready"; meta: MetaView } | { status: "error"; message: string };

const RETRY_MS = 3000;

/** The dashboard's settings, backends and folders; retried until the server answers. */
export const useMeta = (): MetaState => {
  const [state, setState] = useState<MetaState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (): Promise<void> => {
      try {
        const meta = await getJson("/api/meta", metaSchema);
        if (active) {
          setState({ status: "ready", meta });
        }
      } catch (error) {
        if (active) {
          setState({ status: "error", message: errorMessage(error) });
          timer = setTimeout(load, RETRY_MS);
        }
      }
    };
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  return state;
};
