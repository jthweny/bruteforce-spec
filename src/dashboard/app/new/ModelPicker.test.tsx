import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { BackendModelItemView } from "../lib/schema.ts";
import { ModelPicker } from "./ModelPicker.tsx";

const models: BackendModelItemView[] = [{ id: "relay/alpha-1", label: "Alpha 1", provider: "relay" }];
const picker = (value: string, options: { loading?: boolean; listed?: readonly BackendModelItemView[] } = {}): string =>
  renderToStaticMarkup(<ModelPicker label="Default model" value={value} onChange={mock()} models={options.listed ?? models} loading={options.loading} inheritedLabel="Harness default" />);

test("a picked model the harness does not list is flagged, and only once its list has loaded", () => {
  const flagged = picker("relay-retry/beta-1");
  expect(flagged).toContain("not in the model list");
  expect(flagged).toContain("a run fails at its first call when the harness cannot find the model");
  for (const quiet of [picker("relay/alpha-1"), picker(""), picker("relay-retry/beta-1", { loading: true }), picker("relay-retry/beta-1", { listed: [] })]) {
    expect(quiet).not.toContain("not in the model list");
  }
});
