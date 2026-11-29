import type { FC } from "react";
import { useRunData } from "../../hooks/runData.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { Notice } from "../../ui/Notice.tsx";
import { panel } from "../../ui/styles.ts";
import { DocReader } from "./DocReader.tsx";
import { RunDocument } from "./RunDocument.tsx";

const fromUser = (heading: string): boolean => /^From the user\b/.test(heading);
export const IntentTab: FC = () => {
  const { detail } = useRunData();
  return <div className="space-y-3">
    {detail.intent ? <DocReader text={detail.intent} path="intent.md" accentSections={fromUser} /> : <Notice>No intent yet. The intent step writes intent.md first thing in the run.</Notice>}
    <div className={panel({ layer: "surface", class: "px-3 py-1" })}>
      <Disclosure title="The seed as the run sees it" aside="idea.md" className="first:border-t-0"><RunDocument path="idea.md" missing="idea.md is not in the run folder." /></Disclosure>
      <Disclosure title="The idea as given" aside="idea.original.md" className="first:border-t-0"><RunDocument path="idea.original.md" missing="idea.original.md is not in the run folder yet." /></Disclosure>
    </div>
  </div>;
};
