import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type FwaiKeybindingsInput,
  type FwaiSettingsUpdateInput,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as EnvironmentTheme from "../../environmentTheme.ts";
import * as Keybindings from "../../keybindings.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as Settings from "../../serverSettings.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../McpToolAccess.testkit.ts";
import * as ThemeHandlers from "../toolkits/theme/handlers.ts";
import { ThemeToolkit } from "../toolkits/theme/tools.ts";
import * as KeybindingsHandlers from "./keybindings/handlers.ts";
import { FwaiKeybindingsToolkit } from "./keybindings/tools.ts";
import * as SettingsHandlers from "./settings/handlers.ts";
import { FwaiSettingsToolkit } from "./settings/tools.ts";

const environmentId = EnvironmentId.make("environment:settings-tools");
const threadId = ThreadId.make("thread:settings-tools");
const projectId = ProjectId.make("project:settings-tools");
const runId = RunId.make("run:settings-tools");
const at = "2026-12-20T00:00:00.000Z";

const seedState = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* (yield* ProjectStore.ProjectStoreV2).apply({
      sequence: 1,
      eventId: EventId.make("seed:project:settings-tools"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Acme",
        workspaceRoot: "/home/user/acme",
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    const shell = { ...liveThreadShell(threadId), projectId };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:settings-tools"),
        type: "thread.created",
        threadId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(shell).thread,
      },
      {
        id: EventId.make("seed:run:settings-tools"),
        type: "run.created",
        threadId,
        runId,
        occurredAt: DateTime.makeUnsafe(0),
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          providerThreadId: null,
          userMessageId: MessageId.make("msg:settings-tools:1"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: DateTime.makeUnsafe(0),
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ];
    yield* (yield* EventSink.EventSinkV2).write({ events });
  }),
);

const layerTools = (settings: Parameters<typeof Settings.ServerSettingsService.layerTest>[0]) => {
  const layerBase = seedState.pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "fwai-mcp-settings-tools-",
        name: "mcp-settings-tools",
        environmentDescriptor: {
          environmentId,
          label: "Test",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0",
          capabilities: { repositoryIdentity: false },
        },
        settings,
      }),
    ),
  );
  const layerServices = Layer.mergeAll(
    Layer.fresh(Keybindings.layer),
    Layer.fresh(EnvironmentTheme.layer),
    ThreadCommandExecutor.layer,
  ).pipe(Layer.provideMerge(layerBase));
  return Layer.mergeAll(
    McpToolAccess.HandlersLayer.layer(SettingsHandlers.layer),
    McpToolAccess.HandlersLayer.layer(KeybindingsHandlers.layer),
    McpToolAccess.HandlersLayer.layer(ThemeHandlers.layer),
  ).pipe(
    Layer.provideMerge(layerServices),
    Layer.provideMerge(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:settings-tools",
        thread: {
          threadId,
          providerSessionId: "provider:settings-tools",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
    ),
  );
};

/** The last result of one tool call: its success value or the failure it returned. */
const last = <A, E, R, E2, R2>(
  handled: Effect.Effect<Stream.Stream<{ readonly result: A }, E, R>, E2, R2>,
) =>
  Stream.unwrap(handled).pipe(
    Stream.runCollect,
    Effect.map((results) => results.at(-1)?.result),
  );

/** A tool's success value; a failure, a denial or an AI error fails the test with what it was. */
const ok = <A>(result: A | undefined) => {
  if (
    typeof result !== "object" ||
    result === null ||
    "code" in result ||
    "_tag" in result ||
    "type" in result
  ) {
    throw new Error(`The tool failed: ${JSON.stringify(result)}`);
  }
  return result as Exclude<
    A,
    { readonly code: unknown } | { readonly _tag: unknown } | { readonly type: unknown }
  >;
};

const settingsRead = (params: { readonly projectId?: ProjectId }) =>
  Effect.flatMap(FwaiSettingsToolkit, (toolkit) =>
    last(toolkit.handle("fwai_settings_read", params)),
  );
const settingsUpdate = (params: FwaiSettingsUpdateInput) =>
  Effect.flatMap(FwaiSettingsToolkit, (toolkit) =>
    last(toolkit.handle("fwai_settings_update", params)),
  );
const keybindingsTool = (params: FwaiKeybindingsInput) =>
  Effect.flatMap(FwaiKeybindingsToolkit, (toolkit) =>
    last(toolkit.handle("fwai_keybindings", params)),
  );

it.effect("fwai's settings and shortcut tools reach agents as fwai_code_*", () =>
  Effect.gen(function* () {
    const names = [
      ...Object.keys((yield* FwaiSettingsToolkit).tools),
      ...Object.keys((yield* FwaiKeybindingsToolkit).tools),
    ];
    expect(names).toEqual(["fwai_settings_read", "fwai_settings_update", "fwai_keybindings"]);
    expect(names.map(agentMcpToolName)).toEqual([
      "fwai_code_settings_read",
      "fwai_code_settings_update",
      "fwai_code_keybindings",
    ]);
  }).pipe(Effect.provide(layerTools({}))),
);

it.effect("fwai_settings_read shows writable settings, how to clear them, and no credential", () =>
  Effect.gen(function* () {
    const read = ok(yield* settingsRead({}));
    expect(read.scope).toBe("environment");
    expect(read.settings).toMatchObject({
      branchNamePrefix: "fwai",
      reviewGuidesEnabled: false,
      environmentName: "",
      pullRequestMergeMethod: null,
      usageModelFilter: null,
      automaticGitFetchInterval: expect.any(Number),
    });
    const fields = read.fields as Record<string, unknown>;
    for (const nullable of [
      "pullRequestMergeMethod",
      "defaultModelSelection",
      "worktreeCleanup",
      "environmentIcon",
      "usageModelFilter",
    ]) {
      expect(JSON.stringify(fields[nullable]), nullable).toContain('{"type":"null"}');
    }
    expect(JSON.stringify(fields.reviewGuidesEnabled)).not.toContain("null");
    for (const [name, schema] of Object.entries(fields)) {
      expect(JSON.stringify(schema), name).not.toMatch(/(^|:)\{\}/);
    }
    expect(fields.setModelFavorites).toBeDefined();
    for (const hidden of [
      "cloudSpeechCredentials",
      "textGenerators",
      "usageLimitSources",
      "sourceControlHosts",
      "mcpServers",
      "providerInstances",
      "fwaiGatewayEnabled",
      "deviceHosts",
      "defaultTheme",
      "projectSettingsOverrides",
      "fwaiMergeProjectSettings",
      "fwaiClientPreferences",
      "threadGroupsEnabled",
      "secretProviders",
      "agentFeedback",
    ]) {
      expect(read.settings, hidden).not.toHaveProperty(hidden);
      expect(fields, hidden).not.toHaveProperty(hidden);
    }
    expect(JSON.stringify(read)).not.toContain("speech-secret");
    expect(JSON.stringify(read)).not.toContain("otel-token");
  }).pipe(
    Effect.provide(
      layerTools({
        cloudSpeechCredentials: { openai: "speech-secret" },
        observability: { otlpTracesUrl: "https://agent:otel-token@otel.example.com/v1/traces" },
      }),
    ),
  ),
);

it.effect(
  "fwai_settings_update changes environment settings, then changes or clears them back",
  () =>
    Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const on = ok(
        yield* settingsUpdate({
          settings: {
            reviewGuidesEnabled: true,
            environmentName: "Build box",
            pullRequestMergeMethod: "squash",
            defaultModelSelection: { instanceId: "codex", model: "gpt-5" },
            automaticGitFetchInterval: 600_000,
            storageCleanup: { logsAfterDays: 7 },
            usageModelFilter: { include: [{ model: "gpt-5" }], exclude: [{ model: "o3" }] },
            disabledSkills: ["deploy"],
          },
        }),
      );
      expect(on).toEqual({
        scope: "environment",
        settings: expect.objectContaining({
          reviewGuidesEnabled: true,
          environmentName: "Build box",
          pullRequestMergeMethod: "squash",
          automaticGitFetchInterval: 600_000,
        }),
      });
      let saved = yield* settings.getSettings;
      expect(saved.reviewGuidesEnabled).toBe(true);
      expect(saved.environmentName).toBe("Build box");
      expect(saved.pullRequestMergeMethod).toBe("squash");
      expect(saved.defaultModelSelection).toEqual({ instanceId: "codex", model: "gpt-5" });
      expect(Duration.toMillis(saved.automaticGitFetchInterval)).toBe(600_000);
      expect(saved.storageCleanup.logsAfterDays).toBe(7);
      expect(saved.disabledSkills).toEqual(["deploy"]);

      // A new filter replaces the old one whole.
      ok(yield* settingsUpdate({ settings: { usageModelFilter: { include: [{ model: "o3" }] } } }));
      expect((yield* settings.getSettings).usageModelFilter).toEqual({
        include: [{ model: "o3" }],
      });

      const off = ok(
        yield* settingsUpdate({
          settings: {
            reviewGuidesEnabled: false,
            environmentName: "",
            pullRequestMergeMethod: null,
            defaultModelSelection: null,
            usageModelFilter: null,
            disabledSkills: [],
          },
        }),
      );
      expect(off.settings).toEqual({
        reviewGuidesEnabled: false,
        environmentName: "",
        pullRequestMergeMethod: null,
        defaultModelSelection: null,
        usageModelFilter: null,
        disabledSkills: [],
      });
      saved = yield* settings.getSettings;
      expect(saved.reviewGuidesEnabled).toBe(false);
      expect(saved.pullRequestMergeMethod).toBeNull();
      expect(saved.defaultModelSelection).toBeNull();
      expect(saved.usageModelFilter).toBeUndefined();
      expect(saved.disabledSkills).toEqual([]);

      const favorite = ok(
        yield* settingsUpdate({
          settings: { setModelFavorites: [{ provider: "codex", model: "gpt-5", favorite: true }] },
        }),
      );
      expect(Object.keys(favorite.settings)).toEqual(["favorites"]);
    }).pipe(Effect.provide(layerTools({}))),
);

it.effect("fwai_settings_update refuses hidden fields and bad values and changes nothing", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const before = yield* settings.getSettings;
    for (const values of [
      { cloudSpeechCredentials: { openai: "sk-new" }, branchNamePrefix: "acme" },
      { mcpServers: {}, branchNamePrefix: "acme" },
      { threadGroupsEnabled: true },
      { secretProviders: {} },
      { defaultAppearance: "dark" },
      { notASetting: 1 },
      { branchNamingMode: "sometimes", branchNamePrefix: "acme" },
      { disabledSkills: ["deploy", ""], branchNamePrefix: "acme" },
      { usageModelFilter: { include: "gpt-5" }, branchNamePrefix: "acme" },
      { defaultModelSelection: { model: "gpt-5" }, branchNamePrefix: "acme" },
    ]) {
      const refused = yield* settingsUpdate({ settings: values });
      expect(refused, JSON.stringify(values)).toMatchObject({ code: "invalid_request" });
    }
    expect(yield* settingsUpdate({ reset: ["branchNamePrefix"] })).toMatchObject({
      code: "invalid_request",
    });
    const after = yield* settings.getSettings;
    expect(after.branchNamePrefix).toBe(before.branchNamePrefix);
    expect(after.threadGroupsEnabled).toBe(before.threadGroupsEnabled);
    expect(after.disabledSkills).toEqual(before.disabledSkills);
    expect(after.cloudSpeechCredentials).toEqual(before.cloudSpeechCredentials);
  }).pipe(Effect.provide(layerTools({}))),
);

it.effect("with projectId, settings change that project's overrides and reset drops them", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const set = ok(
      yield* settingsUpdate({
        projectId,
        settings: {
          branchNamePrefix: "acme",
          defaultAutoPull: true,
          pullRequestMergeMethod: null,
          worktreeSubmodules: "none",
          disabledSkills: { deploy: true },
        },
      }),
    );
    expect(set).toMatchObject({
      scope: "project",
      settings: {
        branchNamePrefix: "acme",
        defaultAutoPull: true,
        pullRequestMergeMethod: null,
        worktreeSubmodules: "none",
        disabledSkills: ["deploy"],
      },
    });
    let saved = yield* settings.getSettings;
    expect(saved.branchNamePrefix).toBe("fwai");
    expect(saved.projectSettingsOverrides[projectId]).toMatchObject({
      branchNamePrefix: "acme",
      defaultAutoPull: true,
      pullRequestMergeMethod: null,
      worktreeSubmodules: "none",
      disabledSkills: { deploy: true },
      // Overrides the agent did not name stay.
      reviewGuideInstructions: "Keep it short.",
    });

    const read = ok(yield* settingsRead({ projectId }));
    expect(read.scope).toBe("project");
    expect(read.settings.branchNamePrefix).toBe("acme");
    // The stored overrides read back in the shape a write takes.
    expect(read.overrides).toEqual({
      branchNamePrefix: "acme",
      defaultAutoPull: true,
      pullRequestMergeMethod: null,
      worktreeSubmodules: "none",
      disabledSkills: { deploy: true },
      reviewGuideInstructions: "Keep it short.",
    });
    const fields = read.fields as Record<string, unknown>;
    expect(JSON.stringify(fields.pullRequestMergeMethod)).toContain('{"type":"null"}');
    for (const [name, schema] of Object.entries(fields)) {
      expect(JSON.stringify(schema), name).not.toMatch(/(^|:)\{\}/);
    }
    expect(fields).not.toHaveProperty("environmentName");
    expect(fields).not.toHaveProperty("mcpServers");
    const settingsAsRead = { disabledSkills: read.overrides?.disabledSkills };
    ok(
      yield* settingsUpdate({
        projectId,
        settings: settingsAsRead as NonNullable<FwaiSettingsUpdateInput["settings"]>,
      }),
    );

    const reset = ok(
      yield* settingsUpdate({
        projectId,
        reset: [
          "branchNamePrefix",
          "pullRequestMergeMethod",
          "defaultAutoPull",
          "worktreeSubmodules",
          "disabledSkills",
        ],
      }),
    );
    expect(reset.settings).toEqual({
      branchNamePrefix: "fwai",
      pullRequestMergeMethod: null,
      defaultAutoPull: false,
      worktreeSubmodules: null,
      disabledSkills: [],
    });
    saved = yield* settings.getSettings;
    expect(saved.projectSettingsOverrides[projectId]).toEqual({
      reviewGuideInstructions: "Keep it short.",
    });
    expect(ok(yield* settingsRead({ projectId })).overrides).toEqual({
      reviewGuideInstructions: "Keep it short.",
    });

    for (const refused of [
      { projectId, settings: { environmentName: "Acme" } },
      { projectId, settings: { defaultAutoPull: null } },
      { projectId, settings: { worktreeSubmodules: "deep" } },
      { projectId, settings: { disabledSkills: ["deploy"] } },
      { projectId, settings: { branchNamePrefix: "acme" }, reset: ["branchNamePrefix"] },
    ] satisfies ReadonlyArray<FwaiSettingsUpdateInput>) {
      expect(yield* settingsUpdate(refused), JSON.stringify(refused)).toMatchObject({
        code: "invalid_request",
      });
    }
    expect((yield* settings.getSettings).projectSettingsOverrides[projectId]).toEqual({
      reviewGuideInstructions: "Keep it short.",
    });
    expect(yield* settingsRead({ projectId: ProjectId.make("project:missing") })).toMatchObject({
      code: "invalid_request",
    });

    // Dropping the last override removes the project's entry.
    ok(yield* settingsUpdate({ projectId, reset: ["reviewGuideInstructions"] }));
    expect((yield* settings.getSettings).projectSettingsOverrides).not.toHaveProperty(projectId);
  }).pipe(
    Effect.provide(
      layerTools({
        projectSettingsOverrides: { [projectId]: { reviewGuideInstructions: "Keep it short." } },
      }),
    ),
  ),
);

it.effect("fwai_keybindings lists, sets, replaces, removes and resets shortcuts", () =>
  Effect.gen(function* () {
    const keybindings = yield* Keybindings.Keybindings;
    // Writes the defaults into keybindings.json, as a server does on start.
    yield* keybindings.start;
    const list = ok(yield* keybindingsTool({ action: "list" }));
    expect(list.bindings).toContainEqual({
      command: "commandPalette.toggle",
      key: "mod+k",
      when: "!terminalFocus",
      source: "default",
    });

    const set = ok(
      yield* keybindingsTool({ action: "set", command: "usage.open", key: "mod+shift+u" }),
    );
    expect(set.bindings).toContainEqual({
      command: "usage.open",
      key: "mod+shift+u",
      source: "custom",
    });
    const bound = (yield* keybindings.getSnapshot).keybindings.filter(
      (binding) => binding.command === "usage.open",
    );
    expect(bound.some((binding) => binding.shortcut.shiftKey && binding.shortcut.key === "u")).toBe(
      true,
    );

    // `replace` without `when` finds the command's `mod+k`, which has a condition.
    const replaced = ok(
      yield* keybindingsTool({
        action: "set",
        command: "commandPalette.toggle",
        key: "mod+p",
        replace: { key: "mod+k" },
      }),
    );
    expect(replaced.bindings).toEqual([
      { command: "commandPalette.toggle", key: "mod+p", source: "custom" },
    ]);

    const removed = ok(
      yield* keybindingsTool({ action: "remove", command: "usage.open", key: "mod+shift+u" }),
    );
    expect(removed.bindings).not.toContainEqual(expect.objectContaining({ key: "mod+shift+u" }));

    // Both default shortcuts of one command go off, and neither comes back.
    ok(yield* keybindingsTool({ action: "remove", command: "chat.new", key: "mod+shift+o" }));
    const bothOff = ok(
      yield* keybindingsTool({ action: "remove", command: "chat.new", key: "mod+n" }),
    );
    expect(bothOff.bindings).toHaveLength(2);
    expect(bothOff.bindings).toEqual(
      expect.arrayContaining([
        { command: "chat.new", key: "mod+n", when: "false", source: "custom" },
        { command: "chat.new", key: "mod+shift+o", when: "false", source: "custom" },
      ]),
    );
    const file = yield* (yield* FileSystem.FileSystem).readFileString(
      (yield* ServerConfig.ServerConfig).keybindingsConfigPath,
    );
    expect(file).not.toMatch(/"command": "chat\.new",\s*"when": "!terminalFocus"/);
    expect(
      yield* keybindingsTool({ action: "remove", command: "chat.new", key: "mod+n" }),
    ).toMatchObject({ code: "invalid_request" });

    for (const command of ["chat.new", "commandPalette.toggle"]) {
      const reset = ok(yield* keybindingsTool({ action: "reset", command }));
      expect(reset.bindings).toEqual(
        expect.arrayContaining(list.bindings.filter((binding) => binding.command === command)),
      );
      expect(reset.bindings.every((binding) => binding.source === "default")).toBe(true);
    }

    for (const refused of [
      { action: "remove", command: "usage.open", key: "mod+shift+u" },
      { action: "set", command: "usage.open", key: "mod+" },
      { action: "set", command: "usage.close", key: "u" },
      { action: "set", command: "usage.open", key: "mod+i", replace: { key: "mod+9" } },
      { action: "set", command: "usage.open" },
    ] satisfies ReadonlyArray<FwaiKeybindingsInput>) {
      expect(yield* keybindingsTool(refused), JSON.stringify(refused)).toMatchObject({
        code: "invalid_request",
      });
    }
  }).pipe(Effect.provide(layerTools({}))),
);

it.effect("t3_theme_read shows the appearance t3_theme_set chose", () =>
  Effect.gen(function* () {
    const themes = yield* ThemeToolkit;
    const read = Effect.map(last(themes.handle("t3_theme_read", {})), ok);
    expect(yield* read).not.toHaveProperty("appearance");
    for (const appearance of ["dark", "light", "system"] as const) {
      ok(yield* last(themes.handle("t3_theme_set", { appearance })));
      expect((yield* read).appearance).toBe(appearance);
    }
  }).pipe(Effect.provide(layerTools({}))),
);
