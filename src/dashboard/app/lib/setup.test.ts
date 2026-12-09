import { describe, expect, test } from "bun:test";
import { filterModels } from "./modelFilter.ts";
import type { MetaView } from "./schema.ts";
import {
  applyTemplate,
  buildRequest,
  clearTemplate,
  combinedPromptText,
  controlActive,
  draftErrors,
  equivalentCommand,
  fieldLabel,
  flagPlaceholder,
  freshReviewOn,
  goalChangeNotice,
  goalStep,
  ideaProblem,
  initialDraft,
  optionLock,
  otherFields,
  parallelSlotLabels,
  passesBlock,
  quickSpecOn,
  selectApproval,
  selectGoal,
  setStageSwitch,
  STAGE_IDS,
  stageNumber,
  stageSections,
  stageStatus,
  templateChangeNotice,
  templateState,
  toggleContextPath,
  webSearchEnabled,
  withoutInvalidReferences,
  type Draft,
  type StageId,
  type StageRowId,
} from "./setup.ts";
import { FIELDS, META } from "./setupFixture.ts";
import { taskTemplates, TEMPLATES, workflowStepIndex, workflowTemplatesFor } from "./templates.ts";

describe("setup model", () => {
  test("templates start switched off by default and framing templates require user brief below the blue highlight", () => {
    const initial = initialDraft(META);
    expect(initial.goal).toBeUndefined();
    expect(initial.templateId).toBeUndefined();
    expect(initial.templatePrompt).toBe("");
    expect(templateState(initial, "blank-spec")).toBe("idle");
    expect(stageStatus("intent", initial).state).toBe("on");

    const specOnly = applyTemplate(initial, "blank-spec");
    expect(specOnly.templatePrompt).toContain("buildable specification");
    expect(ideaProblem(specOnly, undefined)).toContain("below the blue template prompt");
    expect(ideaProblem({ ...specOnly, ideaText: "Add WebSocket streaming." }, undefined)).toBeUndefined();
  });

  test("15-item templates inject templatePrompt separately from user notes, lock Intent pause off, and preserve user notes on clear", () => {
    const withNote = { ...initialDraft(META), ideaText: "Focus on src/caller.ts retry handling." };
    const evolveAsk = applyTemplate(withNote, "evolve-ask");
    expect(evolveAsk.templatePrompt).toContain("pause with a chime");
    expect(evolveAsk.ideaText).toBe("Focus on src/caller.ts retry handling.");
    expect(combinedPromptText(evolveAsk)).toContain("pause with a chime");
    expect(combinedPromptText(evolveAsk)).toEndWith("Focus on src/caller.ts retry handling.");

    const status = stageStatus("intent", evolveAsk);
    expect(status.state).toBe("locked");
    if (status.state === "locked") {
      expect(status.by).toBe("[ideas → asks → implement]");
    }
    const attempted = setStageSwitch("intent", evolveAsk, true);
    expect(attempted.askQuestions).toBe(false);
    expect(stageStatus("intent", attempted).state).toBe("locked");

    const editedBlue = { ...evolveAsk, templatePrompt: `${evolveAsk.templatePrompt}\nOne-off adjustment.` };
    const cleared = clearTemplate(editedBlue);
    expect(cleared.templateId).toBeUndefined();
    expect(cleared.templatePrompt).toBe("");
    expect(cleared.ideaText).toBe("Focus on src/caller.ts retry handling.");
    expect(stageStatus("intent", cleared).state).toBe("on");
  });

  test("every blocked non-locked stage names a one-click fix that unblocks it and drops its hidden errors", () => {
    const blockedCases: readonly { stage: StageId; draft: Draft }[] = [
      { stage: "seeds", draft: { ...initialDraft(META), quickSpec: true, flags: { "blind-seeds": "bad" } } },
      { stage: "research", draft: { ...initialDraft(META), webSearch: false, flags: { "web-research-calls": "bad" } } },
      { stage: "intent", draft: { ...initialDraft(META), reviewItems: true } },
      { stage: "verify", draft: { ...initialDraft(META), build: false, flags: { "verify-cmd": "bun test" } } },
      { stage: "repeat", draft: { ...initialDraft(META), reviewItems: false, passes: "bad" } },
    ];
    for (const { stage, draft } of blockedCases) {
      const status = stageStatus(stage, draft);
      expect(status.state).toBe("blocked");
      expect(draftErrors(draft, FIELDS)).toEqual({});
      if (status.state === "blocked") {
        const fixed = status.fix.apply(draft);
        expect(stageStatus(stage, fixed).state).toBe("on");
      }
    }
  });

  test("numeric stage switches emit 0 when off and keep sibling values across off and on", () => {
    const base = { ...initialDraft(META), ideaText: "Build x", flags: { "web-research-min": "20" } };
    const off = setStageSwitch("research", base, false);
    expect(stageStatus("research", off).state).toBe("off");
    expect(buildRequest(off, undefined, FIELDS).settings).toMatchObject({ "web-research-calls": 0 });
    expect(buildRequest(off, undefined, FIELDS).settings["web-research-min"]).toBeUndefined();

    const backOn = setStageSwitch("research", off, true);
    expect(stageStatus("research", backOn).state).toBe("on");
    expect(buildRequest(backOn, undefined, FIELDS).settings).toMatchObject({ "web-research-min": 20 });
    expect(buildRequest(backOn, undefined, FIELDS).settings["web-research-calls"]).toBeUndefined();
  });

  test("loop runs explicitly turn off loop defaults the user switched off", () => {
    const evolve = selectApproval(initialDraft(META, "evolve-ask"), "auto");
    expect(passesBlock(evolve)).toBeUndefined();
    const request = buildRequest({ ...evolve, deepScan: false, syncAgents: false, build: true, passes: "3" }, undefined, FIELDS);
    expect(request.loops).toBe(3);
    expect(request.settings["deep-scan"]).toBe(false);
    expect(request.settings["sync-agents"]).toBe(false);
    expect(request.settings["auto-approve"]).toEqual(["small", "medium"]);
  });

  test("templates track active vs customized state across both blue templatePrompt edits and extra user notes", () => {
    const evolve = applyTemplate(initialDraft(META), "evolve-ask");
    expect(templateState(evolve, "evolve-ask")).toBe("active");
    const auto = selectApproval(evolve, "auto");
    expect(templateState(auto, "evolve-auto")).toBe("active");
    expect(auto.templatePrompt).toContain("Skip the manual pause");

    const withBelowNote = { ...auto, ideaText: "Focus on src/pipeline.ts." };
    expect(templateState(withBelowNote, "evolve-auto")).toBe("customized");
    const swappedWithBelowNote = selectApproval(withBelowNote, "manual");
    expect(swappedWithBelowNote.templatePrompt).toContain("pause with a chime");
    expect(swappedWithBelowNote.ideaText).toBe("Focus on src/pipeline.ts.");

    const editedBlueBlock = { ...auto, templatePrompt: `${auto.templatePrompt}\nCustom rule.` };
    expect(templateState(editedBlueBlock, "evolve-auto")).toBe("customized");
    const manualAfterBlueEdit = selectApproval(editedBlueBlock, "manual");
    expect(manualAfterBlueEdit.approval).toBe("manual");
    expect(manualAfterBlueEdit.templatePrompt).toBe(editedBlueBlock.templatePrompt);
  });

  test("Just the spec locks every building stage off and the request never builds", () => {
    const spec = selectGoal({ ...initialDraft(META), ideaText: "Add retries", reviewItems: true, build: true, passes: "3", flags: { "verify-cmd": "bun test" } }, "spec");
    const building: readonly StageId[] = ["review", "implement", "verify", "repeat"];
    for (const stage of building) {
      expect(stageStatus(stage, spec).state).toBe("locked");
      expect(setStageSwitch(stage, spec, true)).toBe(spec);
    }
    const request = buildRequest(spec, undefined, FIELDS);
    expect(request.settings.build).toBeUndefined();
    expect(request.settings.propose).toBeUndefined();
    expect(request.settings["verify-cmd"]).toBeUndefined();
    expect(request.loops).toBeUndefined();

    const unpicked = selectGoal(spec, undefined);
    expect(stageStatus("implement", unpicked).state).toBe("off");
    expect(stageStatus("implement", setStageSwitch("implement", unpicked, true)).state).toBe("on");
  });

  test("Do everything automatically keeps Implement on until the goal is unpicked", () => {
    const build = selectGoal({ ...initialDraft(META), ideaText: "Add retries" }, "build");
    expect(stageStatus("implement", build).state).toBe("on");
    expect(setStageSwitch("implement", build, false)).toBe(build);
    expect(buildRequest(build, undefined, FIELDS).settings.build).toBe(true);
    expect(stageStatus("verify", build).state).toBe("on");

    const unpicked = selectGoal(build, undefined);
    expect(stageStatus("implement", unpicked).state).toBe("off");
    expect(buildRequest(unpicked, undefined, FIELDS).settings.build).toBeUndefined();
  });

  test("switching goals unticks the other goal's template, names it, and keeps the user's notes", () => {
    const evolve = applyTemplate({ ...initialDraft(META), ideaText: "Focus on retries." }, "evolve-ask");
    expect(evolve.goal).toBe("build");
    expect(goalChangeNotice(evolve, "spec")).toContain("Find 15 improvements, ask me");
    expect(goalChangeNotice(evolve, undefined)).toContain("Find 15 improvements, ask me");

    const spec = selectGoal(evolve, "spec");
    expect(spec.templateId).toBeUndefined();
    expect(spec.templatePrompt).toBe("");
    expect(spec.ideaText).toBe("Focus on retries.");
    expect(stageStatus("intent", spec).state).toBe("on");
    expect(stageStatus("implement", spec).state).toBe("locked");

    const quick = applyTemplate(spec, "quick-spec");
    expect(goalChangeNotice(quick, "spec")).toBeUndefined();
    expect(clearTemplate(quick).goal).toBe("spec");
    expect(stageStatus("implement", clearTemplate(quick)).state).toBe("locked");
  });

  test("every template's switches agree with its goal", () => {
    for (const template of TEMPLATES) {
      const applied = applyTemplate(initialDraft(META), template.id);
      expect(applied.goal).toBe(template.goal);
      expect(templateState(applied, template.id)).toBe("active");
      expect(stageStatus("implement", applied).state).toBe(template.goal === "build" ? "on" : "locked");
      expect(stageStatus("review", applied).state === "on").toBe(template.changes.reviewItems);
    }
  });

  test("each goal exposes four ordered workflow presets for its 0..4 stepper and Match UI design sits in task templates", () => {
    expect(workflowTemplatesFor("spec").map(item => item.id)).toEqual([
      "quick-spec",
      "blank-spec",
      "repo-spec",
      "ideas-spec",
    ]);
    expect(workflowTemplatesFor("build").map(item => item.id)).toEqual([
      "spec-and-build",
      "evolve-ask",
      "evolve-auto",
      "evolve-loop",
    ]);
    expect(workflowStepIndex("spec", undefined)).toBe(0);
    expect(workflowStepIndex("spec", "quick-spec")).toBe(1);
    expect(workflowStepIndex("spec", "ideas-spec")).toBe(4);
    expect(workflowStepIndex("build", "spec-and-build")).toBe(1);
    expect(workflowStepIndex("build", "evolve-loop")).toBe(4);
    expect(workflowStepIndex("build", "quick-spec")).toBe(0);

    const tasks = taskTemplates();
    expect(tasks.map(item => item.id)).toContain("match-ui-design");
    expect(workflowStepIndex("build", "match-ui-design")).toBe(0);

    const withNote = { ...initialDraft(META), ideaText: "Keep the header spacing intact." };
    const matched = applyTemplate(withNote, "match-ui-design");
    expect(matched.goal).toBe("build");
    expect(matched.templatePrompt).toContain("most recent commit");
    expect(matched.templatePrompt).toContain("Be cautious about changing too much");
    expect(matched.unmutate).toBe(false);
    expect(matched.autoScan).toBe(true);
    expect(matched.deepScan).toBe(true);
    expect(matched.syncAgents).toBe(true);
    expect(matched.askQuestions).toBe(true);
    expect(matched.build).toBe(true);
    expect(ideaProblem(matched, undefined)).toBeUndefined();

    const request = buildRequest(matched, undefined, FIELDS);
    expect(request.settings["auto-scan"]).toBe(true);
    expect(request.settings["deep-scan"]).toBe(true);
    expect(request.settings["sync-agents"]).toBe(true);
    expect(request.settings.build).toBe(true);
    expect(request.settings["no-hedge"]).toBeUndefined();

    const specDraft = applyTemplate(initialDraft(META), "quick-spec");
    expect(templateChangeNotice(specDraft, "match-ui-design")).toContain("Quick spec");
    expect(templateChangeNotice(specDraft, "match-ui-design")).toContain("Do everything automatically");
    expect(templateChangeNotice(matched, "evolve-ask")).toContain("Match UI design");
    expect(templateChangeNotice(specDraft, "blank-spec")).toBeUndefined();

    const cleared = clearTemplate(matched);
    expect(cleared.goal).toBe("build");
    expect(cleared.templateId).toBeUndefined();
    expect(cleared.templatePrompt).toBe("");
    expect(cleared.ideaText).toBe("Keep the header spacing intact.");
  });

  test("Mimic a website requires a public URL or a walkthrough, not extra notes", () => {
    const recipe = initialDraft(META, "mimic-website");
    expect(taskTemplates().find(item => item.id === recipe.templateId)?.label).toBe("Mimic a website");
    expect(workflowStepIndex("build", recipe.templateId)).toBe(0);
    expect(otherFields(FIELDS).some(field => field.name === "mimic-url")).toBe(false);
    expect(otherFields(FIELDS).some(field => field.name === "mimic-guide")).toBe(false);
    expect(ideaProblem(recipe, undefined)).toBeUndefined();
    expect(draftErrors(recipe, FIELDS)["mimic-url"]).toContain("or the path to a signed-in walkthrough");
    for (const url of ["  ", "not a URL", "file:///tmp/page.html", "http://127.0.0.1/"]) {
      expect(draftErrors({ ...recipe, flags: { "mimic-url": url } }, FIELDS)["mimic-url"]).toBeDefined();
    }

    const url = "https://example.com/gallery?view=grid&artist=O'Keeffe";
    const draft = { ...recipe, flags: { "mimic-url": `  ${url}  ` } };
    expect(draftErrors(draft, FIELDS)).toEqual({});
    const request = buildRequest(draft, undefined, FIELDS);
    expect(request.settings["mimic-url"]).toBe(url);
    expect(request.settings["mimic-guide"]).toBeUndefined();
    expect(request.settings["no-search"]).toBeUndefined();
    expect(withoutInvalidReferences(draft)).toBe(draft);
    expect(request.idea).toEqual({ kind: "text", text: recipe.templatePrompt });
    expect(recipe.templatePrompt).toContain("context/website-reference.md");
    expect(equivalentCommand(request)).toContain("--mimic-url 'https://example.com/gallery?view=grid&artist=O'\\''Keeffe'");
    const notes = "Keep the gallery layout but use our existing header.";
    expect(buildRequest({ ...draft, ideaText: notes }, undefined, FIELDS).idea).toEqual({
      kind: "text", text: `${recipe.templatePrompt}\n\n${notes}`,
    });
  });

  test("mimic-pages validates its range and is sent only alongside a public URL", () => {
    const recipe = initialDraft(META, "mimic-website");
    const url = "https://example.com/gallery";
    expect(draftErrors({ ...recipe, flags: { "mimic-url": url, "mimic-pages": "0" } }, FIELDS)["mimic-pages"]).toBeDefined();
    expect(draftErrors({ ...recipe, flags: { "mimic-url": url, "mimic-pages": "501" } }, FIELDS)["mimic-pages"]).toBeDefined();
    const withPages = { ...recipe, flags: { "mimic-url": url, "mimic-pages": "25" } };
    expect(draftErrors(withPages, FIELDS)).toEqual({});
    const req = buildRequest(withPages, undefined, FIELDS);
    expect(req.settings["mimic-pages"]).toBe(25);
    expect(equivalentCommand(req)).toContain("--mimic-pages 25");
    const guideOnly = { ...recipe, flags: { "mimic-guide": "notes/signed-in.md", "mimic-pages": "25" } };
    expect(draftErrors(guideOnly, FIELDS)).toEqual({});
    expect(buildRequest(guideOnly, undefined, FIELDS).settings["mimic-pages"]).toBeUndefined();
  });

  test("a walkthrough alone or with a public URL sends only paths and keeps research off even in full planning", () => {
    const url = "https://example.com/gallery";
    for (const [guide, publicUrl] of [["notes/signed in.md", undefined], ["notes/api-fields.txt", url]] as const) {
      const draft: Draft = {
        ...initialDraft(META, "mimic-website"),
        quickSpec: false,
        flags: { "mimic-guide": guide, ...(publicUrl ? { "mimic-url": publicUrl } : {}), "web-research-calls": "3" },
        stageThinking: { research: "high" },
        stageParallel: { research: "2" },
        stageSharedModel: { research: "research-model" },
      };
      expect(draftErrors(draft, FIELDS)).toEqual({});
      expect(withoutInvalidReferences(draft)).toBe(draft);
      expect(stageStatus("research", draft)).toMatchObject({ state: "locked", by: "Signed-in walkthrough" });
      expect(setStageSwitch("research", draft, true)).toBe(draft);
      const request = buildRequest(draft, undefined, FIELDS);
      expect(request.settings).toMatchObject({ "mimic-guide": guide, "no-search": true, propose: true, build: true });
      expect(request.settings["mimic-url"]).toBe(publicUrl);
      expect(request.idea).toEqual({ kind: "text", text: draft.templatePrompt });
      for (const flag of ["web-research-calls", "stage-thinking", "stage-parallel", "stage-models"]) {
        expect(request.settings[flag]).toBeUndefined();
      }
      const command = equivalentCommand(request);
      expect(command).toContain("--no-search");
      expect(command).toContain(guide.includes(" ") ? `--mimic-guide '${guide}'` : `--mimic-guide ${guide}`);
      if (publicUrl) expect(command).toContain(`--mimic-url ${publicUrl}`);
      else expect(command).not.toContain("--mimic-url");
    }
  });

  test("invalid walkthrough material stays out of stored drafts, requests and CLI even with a valid URL", () => {
    const url = "https://example.com/gallery";
    for (const raw of ["../outside.md", "/tmp/outside.txt", "notes/data.json", "https://example.com/guide.md", "Never store this\nwalkthrough.md"]) {
      const draft = { ...initialDraft(META, "mimic-website"), flags: { "mimic-url": url, "mimic-guide": raw } };
      expect(Object.keys(draftErrors(draft, FIELDS))).toEqual(["mimic-guide"]);
      expect(withoutInvalidReferences(draft).flags).toEqual({ "mimic-url": url });
      const request = buildRequest(draft, undefined, FIELDS);
      expect(request.settings["mimic-guide"]).toBeUndefined();
      expect(equivalentCommand(request)).not.toContain(raw);
      expect(draft.flags["mimic-guide"]).toBe(raw);
    }
  });

  test("a valid walkthrough does not excuse a bad URL or expose its credentials in storage or CLI", () => {
    const guide = "notes/walkthrough.md";
    for (const url of ["not a URL", "http://127.0.0.1/", "https://user:example-only@example.com/", "https://example.com/?api_key=example-only", "https://example.com/#access_token=example-only"]) {
      const draft = { ...initialDraft(META, "mimic-website"), flags: { "mimic-url": url, "mimic-guide": guide } };
      expect(Object.keys(draftErrors(draft, FIELDS))).toEqual(["mimic-url"]);
      expect(withoutInvalidReferences(draft).flags).toEqual({ "mimic-guide": guide });
      const request = buildRequest(draft, undefined, FIELDS);
      expect(request.settings["mimic-url"]).toBeUndefined();
      expect(equivalentCommand(request)).not.toContain(url);
      expect(equivalentCommand(request)).not.toContain("example-only");
    }
  });

  test("leaving the website recipe keeps valid references in the draft but clears both from validation, request and CLI", () => {
    const url = "https://example.com/gallery";
    const guide = "notes/walkthrough.md";
    const draft = { ...initialDraft(META, "mimic-website"), flags: { "mimic-url": url, "mimic-guide": guide } };
    for (const other of [clearTemplate(draft), selectGoal(draft, "spec"), applyTemplate(draft, "match-ui-design"), applyTemplate(draft, "evolve-ask")]) {
      expect(other.flags["mimic-url"]).toBe(url);
      expect(other.flags["mimic-guide"]).toBe(guide);
      expect(draftErrors({ ...other, flags: { "mimic-url": "not a URL", "mimic-guide": "../outside.md" } }, FIELDS)).toEqual({});
      const request = buildRequest(other, undefined, FIELDS);
      expect(request.settings["mimic-url"]).toBeUndefined();
      expect(request.settings["mimic-guide"]).toBeUndefined();
      expect(request.settings["no-search"]).toBeUndefined();
      expect(equivalentCommand(request)).not.toContain(url);
      expect(equivalentCommand(request)).not.toContain(guide);
      expect(buildRequest(applyTemplate(other, "mimic-website"), undefined, FIELDS).settings).toMatchObject(draft.flags);
    }
  });

  test("the website recipe builds only after manual approval and keeps the selected destination", () => {
    for (const clone of [false, true]) {
      const draft = applyTemplate({ ...initialDraft(META), clone, approval: "auto", flags: { "mimic-guide": "notes/review.md" } }, "mimic-website");
      expect(setStageSwitch("review", draft, false)).toBe(draft);
      expect(selectApproval(draft, "auto")).toBe(draft);
      expect(stageStatus("intent", draft).state).toBe("locked");
      const request = buildRequest(draft, undefined, FIELDS);
      expect(request.settings).toMatchObject({ build: true, propose: true, "no-ask": false, "auto-approve": [], "sync-agents": false });
      expect(request.clone).toBe(clone || undefined);
      expect(request.loops).toBe(clone ? 1 : undefined);
    }
  });

  test("the unattended template runs passes in a clone sandbox and single-run templates reset them", () => {
    const loop = applyTemplate(initialDraft(META), "evolve-loop");
    const request = buildRequest(loop, undefined, FIELDS);
    expect(request.loops).toBe(3);
    expect(request.clone).toBe(true);

    const single = applyTemplate(loop, "evolve-auto");
    const singleRequest = buildRequest(single, undefined, FIELDS);
    expect(singleRequest.loops).toBeUndefined();
    expect(singleRequest.clone).toBeUndefined();
  });

  test("brainstorm is sent only while the intent pause is on", () => {
    const base: Draft = { ...initialDraft(META), ideaText: "Build x", brainstorm: true };
    expect(buildRequest(base, undefined, FIELDS).settings.brainstorm).toBe(true);
    expect(buildRequest(setStageSwitch("intent", base, false), undefined, FIELDS).settings.brainstorm).toBeUndefined();
    expect(buildRequest({ ...base, reviewItems: true }, undefined, FIELDS).settings.brainstorm).toBeUndefined();
    expect(buildRequest({ ...base, brainstorm: false }, undefined, FIELDS).settings.brainstorm).toBeUndefined();
  });

  test("per-stage thinking, parallel limits and per-agent model slots serialize into CLI flags", () => {
    const draft: Draft = {
      ...initialDraft(META),
      ideaText: "Build x",
      thinking: "high",
      flags: { "web-research-calls": "3" },
      stageThinking: { research: "medium" },
      stageParallel: { research: "2" },
      stagePerAgent: { research: true },
      stageAgentModels: { research: ["model-1", "", "model-3"] },
    };
    const request = buildRequest(draft, undefined, FIELDS, "model-default");
    expect(request.settings.thinking).toBe("high");
    expect(request.settings["stage-thinking"]).toBe("research=medium");
    expect(request.settings["stage-parallel"]).toBe("research=2");
    expect(request.settings["stage-models"]).toBe("research=model-1|model-default|model-3");
  });

  test("smart model filter matches aliases, providers and multi-word tokens", () => {
    const models = [
      { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4.6", provider: "anthropic", aliases: ["default", "opus"], detail: "200k context" },
      { id: "google-vertex/gemini-3-pro", label: "Gemini 3 Pro", provider: "google-vertex", aliases: ["smol"], detail: "1M context" },
    ];
    expect(filterModels(models, "smol").map(m => m.id)).toEqual(["google-vertex/gemini-3-pro"]);
    expect(filterModels(models, "vertex gemini").map(m => m.id)).toEqual(["google-vertex/gemini-3-pro"]);
    expect(filterModels(models, "opus 200k").map(m => m.id)).toEqual(["anthropic/claude-opus-4-6"]);
  });

  test("sticky Auto review preference becomes the new default on setup and serializes memory flags", () => {
    const autoMeta: MetaView = {
      ...META,
      memoryPrefs: {
        reviewMode: "auto",
        contradictPause: "always",
        askNeverAgain: false,
        learnFromProposals: true,
      },
    };
    const draft = initialDraft(autoMeta);
    expect(draft.memory).toBe(true);
    expect(draft.memoryReview).toBe("auto");
    expect(draft.neverAgain).toBe(false);

    const request = buildRequest({ ...draft, ideaText: "Design API", memoryMode: "all" }, undefined, FIELDS);
    expect(request.settings.memory).toBe(true);
    expect(request.settings["memory-mode"]).toBe("all");
    expect(request.settings["memory-check"]).toBe("auto");
    expect(request.settings["memory-review"]).toBe("auto");
  });

  test("max-calls placeholder shows auto budget and draftErrors rejects values below minimum", () => {
    const draft = applyTemplate(initialDraft(META), "spec-and-build");
    const autoBudget = Number(flagPlaceholder("max-calls", draft, FIELDS, "model-a"));
    expect(autoBudget).toBeGreaterThanOrEqual(30);

    const tooSmall = { ...draft, flags: { ...draft.flags, "max-calls": "10" } };
    expect(draftErrors(tooSmall, FIELDS, "model-a")["max-calls"]).toContain("Use at least");
    expect(draftErrors({ ...draft, flags: { ...draft.flags, "max-calls": String(autoBudget) } }, FIELDS, "model-a")["max-calls"]).toBeUndefined();
  });
});

describe("Research only goal", () => {
  const question = "Which vector database fits a local-first app?";
  const picked = (overrides: Partial<Draft> = {}): Draft => {
    return selectGoal({ ...initialDraft(META), ideaText: question, ...overrides }, "research");
  };

  test("picking it sends research-only with its layers, keeps web research on, and never builds, reviews items or quick-specs", () => {
    const before: Draft = {
      ...initialDraft(META),
      ideaText: question,
      quickSpec: true,
      reviewItems: true,
      build: true,
      webSearch: false,
      passes: "3",
      clone: true,
      flags: { "web-research-calls": "0", "research-layers": "3", "lenses": "plain,bend", "verify-cmd": "bun test" },
    };
    const manual = buildRequest(before, undefined, FIELDS).settings;
    expect(manual["research-only"]).toBeUndefined();
    expect(manual["research-layers"]).toBeUndefined();

    const research = selectGoal(before, "research");
    expect(stageStatus("research", research)).toMatchObject({ state: "on", heldBy: { by: "Research only" } });
    expect(setStageSwitch("research", research, false)).toBe(research);
    expect(webSearchEnabled(research)).toBe(true);
    expect(draftErrors(research, FIELDS)).toEqual({});

    const request = buildRequest(research, undefined, FIELDS);
    expect(request.settings).toMatchObject({ "research-only": true, "research-layers": 3 });
    for (const flag of ["build", "propose", "quick-spec", "no-search", "no-review", "lenses", "verify-cmd", "loopback-top", "max-angle-checks", "max-rounds", "web-research-calls", "auto-approve"]) {
      expect(request.settings[flag]).toBeUndefined();
    }
    expect(request.loops).toBeUndefined();
    expect(request.clone).toBeUndefined();
    const command = equivalentCommand(request);
    expect(command).toStartWith("bruteforce-loop new ");
    expect(command).toContain("--research-only");
    expect(command).toContain("--research-layers 3");

    const after = buildRequest(selectGoal(research, undefined), undefined, FIELDS);
    expect(after.settings["research-only"]).toBeUndefined();
    expect(after.settings["research-layers"]).toBeUndefined();
    expect(equivalentCommand(after)).not.toContain("research");
    expect(after.settings).toMatchObject({ "quick-spec": true, "no-search": true });
  });

  test("it locks every spec and building stage off: none can be switched on, and what was set there comes back", () => {
    const research = picked({ flags: { "max-rounds": "20", "loopback-top": "30" } });
    const locked: readonly StageId[] = ["loopback", "angles", "rounds", "review", "implement", "verify", "repeat"];
    for (const stage of locked) {
      expect(stageStatus(stage, research)).toMatchObject({ state: "locked", by: "Research only" });
      expect(setStageSwitch(stage, research, true)).toBe(research);
    }
    for (const option of ["quickSpec", "freshReview"] as const) {
      expect(optionLock(option, research)?.by).toBe("Research only");
      expect(optionLock(option, initialDraft(META))).toBeUndefined();
    }

    const forced: Draft = { ...research, quickSpec: true, reviewItems: true, build: true, webSearch: false, clone: true, passes: "3" };
    expect(quickSpecOn(forced)).toBe(false);
    expect(freshReviewOn(forced)).toBe(false);
    const settings = buildRequest(forced, undefined, FIELDS).settings;
    expect(settings["research-only"]).toBe(true);
    for (const flag of ["build", "propose", "quick-spec", "no-search", "no-review", "max-rounds", "loopback-top"]) {
      expect(settings[flag]).toBeUndefined();
    }
    for (const control of ["seeds", "judges", "research", "write"] as const) {
      expect(controlActive(control, research)).toBe(true);
    }
    for (const control of ["loopback", "angles", "rounds", "merge", "review", "propose", "build"] as const) {
      expect(controlActive(control, research)).toBe(false);
    }

    const unpicked = selectGoal(research, undefined);
    for (const stage of ["loopback", "research", "angles", "rounds"] as const) {
      expect(stageStatus(stage, unpicked).state).toBe("on");
    }
    expect(freshReviewOn(unpicked)).toBe(true);
    expect(buildRequest(unpicked, undefined, FIELDS).settings).toMatchObject({ "max-rounds": 20, "loopback-top": 30 });
  });

  test("web research cannot be switched off: a 0 is an error that never reaches the command, and openai is refused", () => {
    const research = picked();
    expect(picked({ flags: { "web-research-calls": "0" } }).flags["web-research-calls"]).toBe("");
    for (const name of ["web-research-calls", "web-research-min"]) {
      const zero: Draft = { ...research, flags: { [name]: "0" } };
      expect(draftErrors(zero, FIELDS)[name]).toContain("cannot be 0");
      expect(stageStatus("research", zero).state).toBe("on");
      const request = buildRequest(zero, undefined, FIELDS);
      expect(request.settings[name]).toBeUndefined();
      expect(request.settings["research-only"]).toBe(true);
    }
    const counts = buildRequest({ ...research, flags: { "web-research-calls": "4", "web-research-min": "20" } }, undefined, FIELDS).settings;
    expect(counts).toMatchObject({ "web-research-calls": 4, "web-research-min": 20 });
    expect(draftErrors({ ...research, backend: "openai" }, FIELDS).backend).toContain("web search");
    expect(draftErrors({ ...initialDraft(META), backend: "openai", flags: { "web-research-calls": "0" } }, FIELDS)).toEqual({});
  });

  test("it cannot take a finished spec from a file: the field says why and the flag stays out of the command", () => {
    const research = picked({ flags: { "spec-from": "specs/earlier/spec.md" } });
    expect(draftErrors(research, FIELDS)["spec-from"]).toContain("writes no spec");
    const request = buildRequest(research, undefined, FIELDS);
    expect(request.settings["spec-from"]).toBeUndefined();
    expect(equivalentCommand(request)).not.toContain("spec-from");
    expect(draftErrors(selectGoal(research, "spec"), FIELDS)["spec-from"]).toBeUndefined();
  });

  test("Research layers takes 1 to 4 and belongs to this goal alone", () => {
    for (const layers of ["1", "2", "4"]) {
      expect(draftErrors(picked({ flags: { "research-layers": layers } }), FIELDS)).toEqual({});
    }
    for (const layers of ["0", "5", "1.5", "two"]) {
      expect(draftErrors(picked({ flags: { "research-layers": layers } }), FIELDS)["research-layers"]).toBe("Use a whole number from 1 to 4.");
    }
    expect(buildRequest(picked(), undefined, FIELDS).settings["research-layers"]).toBeUndefined();
    expect(flagPlaceholder("research-layers", picked(), FIELDS)).toBe("2");
    for (const goal of ["spec", "build", undefined] as const) {
      const other = selectGoal(picked({ flags: { "research-layers": "9" } }), goal);
      expect(draftErrors(other, FIELDS)).toEqual({});
      expect(buildRequest(other, undefined, FIELDS).settings["research-layers"]).toBeUndefined();
    }
    expect(otherFields(FIELDS).filter(field => field.name.startsWith("research-"))).toEqual([]);
    expect(fieldLabel("research-layers")).toBe("Research layers");
    expect(fieldLabel("web-research-calls", picked())).toBe("Agents per layer");
    expect(fieldLabel("web-research-calls", initialDraft(META))).toBe("Agents");
  });

  test("the stage list shows what still runs first, in run order, and is unchanged under any other goal", () => {
    const usual: readonly StageRowId[] = ["context", "scout", "seeds", "loopback", "research", "angles", "rounds", "write", "review", "implement", "verify", "repeat"];
    expect(usual).toEqual(STAGE_IDS.filter(stage => stage !== "intent"));
    for (const draft of [initialDraft(META), selectGoal(initialDraft(META), "spec"), selectGoal(initialDraft(META), "build"), applyTemplate(initialDraft(META), "evolve-loop")]) {
      const sections = stageSections(draft);
      expect(sections.map(section => section.title)).toEqual(["Gather context", "Plan the spec", "After the spec"]);
      expect(sections.flatMap(section => section.rows)).toEqual([...usual]);
      expect(usual.map(row => stageNumber(row, draft))).toEqual(usual.map((_, index) => index + 1));
      expect(goalStep("write", draft)).toBeUndefined();
    }

    const research = picked();
    const sections = stageSections(research);
    expect(sections.map(section => [section.id, section.title, section.rows])).toEqual([
      ["context", "Gather context", ["context", "scout"]],
      ["steps", "Research only stages, in run order", ["seeds", "research", "judges", "write"]],
      ["locked", "Not part of Research only", ["quickSpec", "loopback", "angles", "rounds", "freshReview", "review", "implement", "verify", "repeat"]],
    ]);
    const rows = sections.flatMap(section => section.rows);
    for (const stage of usual) {
      expect(rows.filter(row => row === stage)).toHaveLength(1);
    }
    expect((["context", "scout", "seeds", "research", "judges", "write"] as const).map(row => stageNumber(row, research))).toEqual([1, 2, 3, 4, 5, 6]);
    for (const row of ["quickSpec", "loopback", "freshReview", "repeat"] as const) {
      expect(stageNumber(row, research)).toBeUndefined();
    }
  });

  test("its steps are named for research, and switching goals names the template it unticks", () => {
    const research = picked();
    expect(goalStep("seeds", research)?.hint).toContain("research brief");
    expect(goalStep("research", research)?.hint).toContain("layers");
    expect(goalStep("judges", research)?.hint).toContain("rate the findings");
    expect(goalStep("write", research)?.title).toBe("Write report");
    expect(goalStep("write", research)?.hint).toContain("research-report.md");
    expect(parallelSlotLabels("seeds", research)[0]).toBe("Seed A · research brief");
    expect(parallelSlotLabels("seeds", initialDraft(META))[0]).toBe("Seed A · plain");
    expect(workflowTemplatesFor("research")).toEqual([]);
    expect(ideaProblem({ ...research, ideaText: "" }, undefined)).toContain("question or topic to research");

    const quick = applyTemplate({ ...initialDraft(META), ideaText: "Keep it small." }, "quick-spec");
    expect(goalChangeNotice(quick, "research")).toBe("Switched off “Quick spec” [idea → spec.md]: it stops at spec.md, and Research only stops at research-report.md.");
    const switched = selectGoal(quick, "research");
    expect(switched.templateId).toBeUndefined();
    expect(switched.templatePrompt).toBe("");
    expect(switched.ideaText).toBe("Keep it small.");
    const settings = buildRequest(switched, undefined, FIELDS).settings;
    expect(settings["research-only"]).toBe(true);
    expect(settings["quick-spec"]).toBeUndefined();
    expect(templateChangeNotice(switched, "match-ui-design")).toBe("Picked Do everything automatically for “Match UI design”: it builds the spec into code.");
    expect(applyTemplate(switched, "match-ui-design").goal).toBe("build");
  });

  test("a Use research tick adds the report to the context files, and unticking takes it out again", () => {
    const report = "/runs/2026-12-08-vector-databases/research-report.md";
    const draft: Draft = { ...initialDraft(META), ideaText: "Build the sync layer", contextPaths: ["docs/notes.md"] };
    const ticked = toggleContextPath(draft, report);
    expect(ticked.contextPaths).toEqual(["docs/notes.md", report]);
    const request = buildRequest(ticked, undefined, FIELDS);
    expect(request.settings.context).toEqual(["docs/notes.md", report]);
    expect(equivalentCommand(request)).toContain(`--context docs/notes.md,${report}`);

    const unticked = toggleContextPath(ticked, report);
    expect(unticked.contextPaths).toEqual(["docs/notes.md"]);
    const neither = toggleContextPath(toggleContextPath({ ...draft, contextPaths: [] }, report), report);
    expect(buildRequest(neither, undefined, FIELDS).settings.context).toBeUndefined();
    expect(buildRequest(toggleContextPath(picked(), report), undefined, FIELDS).settings).toMatchObject({ "research-only": true, context: [report] });
  });
});

describe("Bug hunter task preset", () => {
  test("sits next to Mimic a website, fixes bugs automatically by default, and condenses stages in chronological run order", () => {
    const tasks = taskTemplates();
    const mimicIndex = tasks.findIndex(item => item.id === "mimic-website");
    const hunterIndex = tasks.findIndex(item => item.id === "bug-hunter");
    expect(mimicIndex).toBeGreaterThanOrEqual(0);
    expect(hunterIndex).toBe(mimicIndex + 1);
    expect(workflowStepIndex("build", "bug-hunter")).toBe(0);

    const base: Draft = {
      ...initialDraft(META),
      flags: { "max-rounds": "12", "loopback-top": "25", "web-research-calls": "4" },
      stageSharedModel: { seeds: "seed-model", research: "research-model", scout: "scout-model", build: "builder-model" },
    };
    const hunter = applyTemplate(base, "bug-hunter");
    expect(hunter.goal).toBe("build");
    expect(templateState(hunter, "bug-hunter")).toBe("active");
    expect(ideaProblem(hunter, undefined)).toBeUndefined();
    expect(draftErrors(hunter, FIELDS)).toEqual({});
    expect(quickSpecOn(hunter)).toBe(true);
    expect(freshReviewOn(hunter)).toBe(true);
    expect(webSearchEnabled(hunter)).toBe(false);
    expect(stageStatus("implement", hunter)).toMatchObject({ state: "on", heldBy: { by: "Do everything automatically" } });
    expect(stageStatus("verify", hunter).state).toBe("on");
    expect(stageStatus("review", hunter).state).toBe("off");

    const usual: readonly StageRowId[] = ["context", "scout", "seeds", "loopback", "research", "angles", "rounds", "write", "review", "implement", "verify", "repeat"];
    const sections = stageSections(hunter);
    expect(sections.map(section => [section.id, section.title, section.rows])).toEqual([
      ["context", "Gather context", ["context", "scout"]],
      ["steps", "Bug hunter stages, in run order", ["write", "review", "implement", "verify"]],
      ["locked", "Not part of Bug hunter", ["seeds", "loopback", "research", "angles", "rounds", "repeat"]],
    ]);
    const rows = sections.flatMap(section => section.rows);
    for (const stage of usual) {
      expect(rows.filter(row => row === stage)).toHaveLength(1);
    }
    expect((["context", "scout", "write", "review", "implement", "verify"] as const).map(row => stageNumber(row, hunter))).toEqual([1, 2, 3, 4, 5, 6]);
    for (const row of ["seeds", "loopback", "research", "angles", "rounds", "repeat"] as const) {
      expect(stageNumber(row, hunter)).toBeUndefined();
    }
    expect(goalStep("write", hunter)?.title).toBe("Write fix spec");

    for (const locked of ["intent", "seeds", "loopback", "research", "angles", "rounds", "repeat"] as const) {
      expect(stageStatus(locked, hunter)).toMatchObject({ state: "locked", by: "[scout → bug spec → fix & verify]" });
      expect(setStageSwitch(locked, hunter, true)).toBe(hunter);
    }
    for (const active of ["scan", "scout", "write", "review", "build"] as const) {
      expect(controlActive(active, hunter)).toBe(true);
    }
    for (const inactive of ["seeds", "judges", "loopback", "research", "angles", "rounds", "merge", "propose"] as const) {
      expect(controlActive(inactive, hunter)).toBe(false);
    }

    const request = buildRequest(hunter, undefined, FIELDS);
    expect(request.settings).toMatchObject({
      "auto-scan": true,
      "deep-scan": true,
      "quick-spec": true,
      "no-ask": true,
      "no-search": true,
      build: true,
      "stage-models": "scout=scout-model,build=builder-model",
    });
    for (const flag of ["sync-agents", "propose", "no-review", "no-hedge", "max-rounds", "loopback-top", "web-research-calls"]) {
      expect(request.settings[flag]).toBeUndefined();
    }
    expect(request.loops).toBeUndefined();
    expect(request.clone).toBeUndefined();

    const reviewed = setStageSwitch("review", hunter, true);
    expect(stageStatus("review", reviewed).state).toBe("on");
    expect(stageStatus("intent", reviewed).state).toBe("locked");
    expect(stageStatus("repeat", reviewed).state).toBe("locked");
    expect(templateState(reviewed, "bug-hunter")).toBe("customized");
    const reviewedRequest = buildRequest(reviewed, undefined, FIELDS);
    expect(reviewedRequest.settings).toMatchObject({ propose: true, build: true, "quick-spec": true });
    expect(reviewedRequest.settings["no-ask"]).toBeUndefined();

    const cleared = clearTemplate(hunter);
    expect(stageSections(cleared).map(section => section.title)).toEqual(["Gather context", "Plan the spec", "After the spec"]);
    expect(webSearchEnabled(cleared)).toBe(true);
    expect(buildRequest(cleared, undefined, FIELDS).settings).toMatchObject({ "max-rounds": 12, "loopback-top": 25, "web-research-calls": 4 });
  });
});
