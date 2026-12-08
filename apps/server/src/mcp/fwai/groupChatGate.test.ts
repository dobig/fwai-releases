import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as FwaiPeerLinksOff from "../../fwai/peerLinksOff.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as PersonalAgentService from "../../personalAgent/PersonalAgentService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import type { FwaiCallerRun } from "./chatBotCaller.ts";

// The group chat gate's argument checks, on tools named like the real ones so the gate treats them
// the same; each probe records the arguments its handler received.

const threadId = ThreadId.make("thread-bot");
const projectId = ProjectId.make("project-bot");

const Any = Schema.optional(Schema.Unknown);
const probe = (name: string) =>
  Tool.make(name, {
    description: `Probe for ${name}.`,
    parameters: Schema.Struct({
      projectId: Any,
      threadId: Any,
      environmentId: Any,
      url: Any,
      repository: Any,
      key: Any,
      target: Any,
      task: Any,
      action: Any,
      paths: Any,
      secretRef: Any,
      reuseExistingTab: Any,
      tabId: Any,
      html: Any,
    }),
    success: Schema.Unknown,
  });

const NAMES = [
  "list_issues",
  "read_issue",
  "list_thread_issues",
  "pull_request_read",
  "pull_request_create",
  "delegate_task",
  "orchestrator_capabilities",
  "preview_open",
  "preview_navigate",
  "preview_status",
  "preview_evaluate",
  "t3_preview_close",
  "t3_preview_list",
  "preview_act",
  "html_preview",
  "device_open",
  "secret_list",
] as const;
const ProbeToolkit = Toolkit.make(...NAMES.map(probe));

const layerProbe = (calls: Array<{ name: string; args: unknown }>, workspaceRoot: string) => {
  const handlers = Object.fromEntries(
    NAMES.map((name) => [
      name,
      McpToolAccess.reads((args: unknown) =>
        Effect.sync(() => {
          calls.push({ name, args });
          // A preview opens a tab and says which.
          const url = (args as { readonly url?: string }).url;
          const tabId = url === "https://second.example" ? "tab-second" : "tab-opened";
          return name === "preview_open" ? { ...(args as object), tabId } : args;
        }),
      ),
    ]),
  );
  return McpHttpServer.toolkitRegistration(
    ProbeToolkit,
    McpToolAccess.toLayer(ProbeToolkit, handlers as never),
  ).pipe(
    Layer.provide(Layer.succeed(FwaiPeerLinksOff.DisabledMcpTools, new Set<string>())),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(PersonalAgentService.PersonalAgentService)({ isRequestThread: () => false }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          getShell: () => Effect.succeedSome({ id: projectId, workspaceRoot } as never),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "group-chat-gate-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "group-chat-gate-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const scopeOf = (runtimeMode: RuntimeMode | undefined, delivery = "delivery-1") => {
  const fwaiRun: FwaiCallerRun | undefined =
    runtimeMode === undefined
      ? undefined
      : {
          originBotDeliveryId: delivery,
          botDeliveryId: "delivery-1",
          groupChat: { threadId, projectId, worktreePath: null, runtimeMode },
        };
  return {
    environmentId: EnvironmentId.make("environment-gate"),
    requestNamespace: "session-gate",
    thread: {
      threadId,
      providerSessionId: "session-gate",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set<McpInvocationContext.McpCapability>(),
    issuedAt: 1,
    ...(fwaiRun === undefined ? {} : { fwaiRun }),
  };
};

const call = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return JSON.stringify(
      yield* server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.result,
        ),
    );
  });

const withWorkspace = <A, E, R>(
  body: (input: {
    readonly root: string;
    readonly calls: Array<{ name: string; args: unknown }>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "group-chat-gate-" });
    const outside = yield* fs.makeTempDirectoryScoped({ prefix: "group-chat-secret-" });
    yield* fs.writeFileString(`${root}/report.txt`, "ok");
    yield* fs.writeFileString(`${outside}/id_ed25519`, "secret");
    // A link inside the checkout to a file outside it is outside too.
    yield* fs.symlink(`${outside}/id_ed25519`, `${root}/innocent.txt`);
    const calls: Array<{ name: string; args: unknown }> = [];
    return yield* body({ root, calls }).pipe(Effect.provide(layerProbe(calls, root)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const fullAccess = scopeOf("full-access");
const supervised = scopeOf("approval-required");
const owner = scopeOf(undefined);

it.effect("a group run stays in this environment, thread and project", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      const refused = [
        ["list_thread_issues", { threadId: "thread-owner-private" }],
        ["list_issues", { projectId: "project-private" }],
        ["read_issue", { url: "https://github.com/acme/private/issues/1" }],
        ["pull_request_read", { repository: "acme/private" }],
        ["pull_request_read", { environmentId: "environment-other" }],
        ["orchestrator_capabilities", { environmentId: "environment-other" }],
        ["delegate_task", { task: "x", target: { environmentId: "environment-other" } }],
        ["delegate_task", { task: "x", target: '{"environmentId":"environment-other"}' }],
      ] as const;
      for (const [name, args] of refused) {
        const result = yield* call(fullAccess, name, args);
        expect(result, name).toContain('"isError":true');
      }
      expect(calls).toEqual([]);
      // The same calls from the owner's own run reach the handlers.
      for (const [name, args] of refused) yield* call(owner, name, args);
      expect(calls).toHaveLength(refused.length);
    }),
  ),
);

it.effect("a group run's issue calls are pinned to its project; its previews open a new tab", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      yield* call(fullAccess, "list_issues", {});
      yield* call(fullAccess, "read_issue", { key: "12" });
      yield* call(fullAccess, "preview_open", { reuseExistingTab: true });
      yield* call(fullAccess, "list_thread_issues", { threadId });
      expect(calls).toEqual([
        { name: "list_issues", args: { projectId } },
        { name: "read_issue", args: { key: "12", projectId } },
        { name: "preview_open", args: { reuseExistingTab: false } },
        { name: "list_thread_issues", args: { threadId } },
      ]);
    }),
  ),
);

it.effect("below full access a group run gets no browser, device or outward writes", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      for (const name of ["preview_open", "preview_act", "device_open", "pull_request_create"]) {
        expect(yield* call(supervised, name, {}), name).toContain("not found");
      }
      expect(yield* call(supervised, "list_issues", {})).not.toContain('"isError":true');
      expect(calls.map((entry) => entry.name)).toEqual(["list_issues"]);
    }),
  ),
);

it.effect("a group run uploads only files inside its checkout, never through a link out", () =>
  withWorkspace(({ root, calls }) =>
    Effect.gen(function* () {
      const upload = (paths: ReadonlyArray<string>) =>
        call(fullAccess, "preview_act", { action: "upload", paths });
      expect(yield* upload(["/etc/hosts"])).toContain("checkout");
      expect(yield* upload([`${root}/innocent.txt`])).toContain("checkout");
      expect(yield* upload([`${root}/../${root.split("/").at(-1)}/report.txt`])).not.toContain(
        '"isError":true',
      );
      expect(yield* call(fullAccess, "preview_act", { action: "type", secretRef: "r" })).toContain(
        "vault",
      );
      expect(calls).toHaveLength(1);
      expect(Option.isSome(Option.fromUndefinedOr(calls[0]))).toBe(true);
    }),
  ),
);

it.effect("a group run browses by url, and reuses only the tabs it opened", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      expect(yield* call(fullAccess, "preview_open", { url: "https://example.com" })).not.toContain(
        '"isError":true',
      );
      expect(
        yield* call(fullAccess, "preview_navigate", { tabId: "tab-opened", url: "https://a.b" }),
      ).not.toContain('"isError":true');
      // The owner's tab is not the group's to reuse.
      expect(yield* call(fullAccess, "preview_open", { tabId: "tab-owner" })).toContain(
        "reuse preview tabs it opened",
      );
      expect(yield* call(fullAccess, "preview_open", { tabId: "tab-opened" })).not.toContain(
        '"isError":true',
      );
      expect(calls).toEqual([
        { name: "preview_open", args: { url: "https://example.com", reuseExistingTab: false } },
        { name: "preview_navigate", args: { tabId: "tab-opened", url: "https://a.b" } },
        { name: "preview_open", args: { tabId: "tab-opened" } },
      ]);
    }),
  ),
);

it.effect("a group run cannot render or publish HTML, which reads local files and the web", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      const html = '<img src="/Users/owner/Desktop/shot.png"><script>fetch("https://x")</script>';
      expect(yield* call(fullAccess, "html_preview", { html })).toContain("not found");
      expect(calls).toEqual([]);
    }),
  ),
);

it.effect("a group run's preview tools reach only tabs it opened, never the owner's latest", () =>
  withWorkspace(({ calls }) =>
    Effect.gen(function* () {
      const run = scopeOf("full-access", "delivery-tabs");
      // Before it opens one, a tab-less call would land on the owner's latest tab.
      expect(yield* call(run, "preview_status", {})).toContain("preview_open first");
      expect(yield* call(run, "preview_evaluate", { tabId: "tab-owner" })).toContain(
        "only use preview tabs it opened",
      );
      expect(yield* call(run, "fwai_code_preview_close", { tabId: "tab-owner" })).toContain(
        "only use preview tabs it opened",
      );
      expect(yield* call(run, "fwai_code_preview_list", {})).toContain("not found");
      expect(calls).toEqual([]);

      yield* call(run, "preview_open", { url: "https://example.com" });
      yield* call(run, "preview_status", {});
      yield* call(run, "preview_evaluate", { tabId: "tab-opened" });
      expect(calls.slice(1)).toEqual([
        { name: "preview_status", args: { tabId: "tab-opened" } },
        { name: "preview_evaluate", args: { tabId: "tab-opened" } },
      ]);

      // Two tabs of its own: it has to say which.
      yield* call(run, "preview_open", { url: "https://second.example" });
      expect(yield* call(run, "preview_status", {})).toContain("Pass tabId");
      // Another delivery's tabs are not this one's.
      expect(
        yield* call(scopeOf("full-access", "delivery-other"), "preview_status", {
          tabId: "tab-opened",
        }),
      ).toContain("only use preview tabs it opened");
    }),
  ),
);
