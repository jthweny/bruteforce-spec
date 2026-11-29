import { useCallback, useMemo, type ChangeEvent, type FC } from "react";
import type { BackendName, NewSpec } from "../../hooks/useNewSpec.ts";
import type { BackendView } from "../../lib/schema.ts";
import { help, input, label } from "../../ui/styles.ts";
import { ChoiceList, type Choice } from "./ChoiceList.tsx";

type StepProps = {
  spec: NewSpec;
};

/** Why a backend cannot run here: the server only says whether it is available. */
const UNAVAILABLE: Record<BackendName, string> = {
  omp: "Not installed: omp is not on PATH.",
  claude: "Not installed: claude is not on PATH.",
  codex: "Not installed: codex is not on PATH.",
  openai: "Not configured: set BRUTEFORCE_SPEC_OPENAI_BASE_URL or OPENAI_API_KEY before starting the dashboard.",
};

const backendChoice = (backend: BackendView, detected: BackendName | undefined): Choice => {
  const notes = backend.available
    ? [backend.defaultModel ? `default model ${backend.defaultModel}` : "picks its own default model", backend.name === detected ? "used when none is named" : undefined]
    : [UNAVAILABLE[backend.name]];
  return { value: backend.name, label: backend.name, detail: notes.filter(Boolean).join(", "), disabled: !backend.available };
};

export const BackendStep: FC<StepProps> = ({ spec }) => {
  const { draft, update, meta } = spec;
  const choices = useMemo(() => meta.backends.map(backend => backendChoice(backend, meta.detectedBackend)), [meta.backends, meta.detectedBackend]);
  const selected = meta.backends.find(backend => backend.name === draft.backend);

  const onBackend = useCallback((value: string) => {
    const backend = meta.backends.find(item => item.name === value);
    if (backend) {
      update("backend", backend.name);
    }
  }, [meta.backends, update]);
  const onModel = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    update("model", event.currentTarget.value);
  }, [update]);

  return (
    <div className="space-y-3">
      <ChoiceList name="backend" legend="Backend" value={draft.backend} choices={choices} onChange={onBackend} />
      <div className="space-y-1">
        <label htmlFor="model" className={label()}>
          Model for every stage except Un-mutate
        </label>
        <input
          id="model"
          value={draft.model}
          onChange={onModel}
          placeholder={selected?.defaultModel ?? "the backend's default"}
          spellCheck={false}
          autoComplete="off"
          aria-describedby="model-help"
          className={input({ mono: true, class: "text-base" })}
        />
        <p id="model-help" className={help()}>
          Empty uses the backend's default. Judges and the fresh review can get their own model under More settings.
        </p>
      </div>
    </div>
  );
};
