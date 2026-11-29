import { autoWidthFor, type NewSpec, type Step } from "../hooks/useNewSpec.ts";

type SummaryInput = Pick<NewSpec, "draft" | "request" | "meta" | "fields">;

const ideaSummary = ({ draft }: SummaryInput): string => {
  const unmutate = draft.unmutate ? "" : " · un-mutate off";
  switch (draft.ideaSource) {
    case "path":
      return `${draft.ideaPath.trim()}${unmutate}`;
    case "upload":
      return draft.upload ? `${draft.upload.name}${draft.upload.text === undefined ? ", pick it again" : ""}${unmutate}` : `No file${unmutate}`;
    case "text":
      return `${draft.ideaText.trim().split("\n")[0]?.trim() ?? ""}${unmutate}`;
    default:
      return "";
  }
};

/** The one line a finished step shows in its 32 px summary row. */
export const stepSummary = (step: Step, input: SummaryInput): string => {
  const { draft, request, meta, fields } = input;
  switch (step) {
    case "idea":
      return ideaSummary(input);
    case "context": {
      const parts: string[] = [];
      if (draft.contextPaths.length) {
        parts.push(draft.contextPaths.join(", "));
      }
      if (draft.autoScan) {
        parts.push(draft.scanPrompt.trim() ? `auto-scan (${draft.scanPrompt.trim()})` : "auto-scan on start");
      }
      return parts.length ? parts.join(" · ") : "None";
    }
    case "time": {
      const time = request.timeLimitMinutes === undefined ? "No limit" : `${request.timeLimitMinutes} min`;
      const width = draft.autoWidth ? `${autoWidthFor(draft)} requests per round, automatic` : `${draft.width.trim()} requests per round`;
      return `${time} · ${width}`;
    }
    case "backend": {
      const backend = meta.backends.find(item => item.name === draft.backend);
      return `${draft.backend ?? "none"} · ${draft.model.trim() || backend?.defaultModel || "default model"}`;
    }
    case "questions":
      return draft.ask ? "Pause for my answers" : "No pause";
    case "settings": {
      const changed = fields.filter(field => request.settings[field.name] !== undefined);
      return changed.length ? changed.map(field => `--${field.name}`).join(", ") : "All defaults";
    }
    case "review":
      return "";
    default:
      return "";
  }
};
