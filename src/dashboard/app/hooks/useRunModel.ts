import { createContext, createElement, use, useCallback, useEffect, useMemo, useState, type FC, type ReactNode } from "react";
import { basePaths, buildRunModel } from "../lib/runModel.ts";
import type { RunModel } from "../lib/parse/types.ts";
import { useRunData } from "./runData.ts";
import { useRunTexts } from "./useRunTexts.ts";

type Register = (paths: readonly string[]) => () => void;
const Model = createContext<RunModel | undefined>(undefined);
const RegisterPaths = createContext<Register | undefined>(undefined);

type RunModelProviderProps = { children: ReactNode };
export const RunModelProvider: FC<RunModelProviderProps> = ({ children }) => {
  const { detail } = useRunData();
  const [wanted, setWanted] = useState<ReadonlyMap<symbol, readonly string[]>>(() => new Map());
  const register = useCallback<Register>(paths => {
    const token = Symbol();
    setWanted(current => new Map(current).set(token, paths));
    return () => setWanted(current => {
      const next = new Map(current);
      next.delete(token);
      return next;
    });
  }, []);
  const paths = useMemo(() => [...new Set([...basePaths(detail), ...[...wanted.values()].flat()])], [detail, wanted]);
  const texts = useRunTexts(paths);
  const model = useMemo(() => buildRunModel({ detail, texts }), [detail, texts]);
  return createElement(RegisterPaths.Provider, { value: register }, createElement(Model.Provider, { value: model }, children));
};

export const useRunModel = (): RunModel => {
  const model = use(Model);
  if (!model) throw new Error("No run model in this view.");
  return model;
};

export const useWantTexts = (paths: readonly string[], enabled = true): void => {
  const register = use(RegisterPaths);
  const key = JSON.stringify(paths);
  useEffect(() => {
    if (enabled && key !== "[]") return register?.(JSON.parse(key));
  }, [enabled, key, register]);
};
