import { createContext, useContext } from "react";

export type TabsContextValue = {
  state: { value: string };
  actions: { select: (value: string) => void };
  meta: { baseId: string };
};

export const TabsContext = createContext<TabsContextValue | null>(null);

export const useTabs = (): TabsContextValue => {
  const context = useContext(TabsContext);
  if (context === null) {
    throw new Error("Tabs parts must be rendered inside <Tabs>.");
  }
  return context;
};

/** Ids that tie a tab to its panel; values may hold any character, so they are encoded. */
export const tabId = (baseId: string, value: string): string => {
  return `${baseId}-tab-${encodeURIComponent(value)}`;
};

export const panelId = (baseId: string, value: string): string => {
  return `${baseId}-panel-${encodeURIComponent(value)}`;
};
