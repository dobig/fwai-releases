// oxlint-disable effecttsgo/node-builtin-import -- probes the installed claude once, before any test runs.
// fwai: Claude untrusted text against the real `claude` CLI and a local model that asks for Read
// and Bash, with an `@path` attachment in the prompt. Nothing outside the prompt may reach the
// model, and routed runs carry the gateway's project and attestation headers. Without the CLI the
// tests skip and say so.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ClaudeSettings, ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../config.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import { makeClaudeTextGeneration } from "../ClaudeTextGeneration.ts";
import { mockModelServer, type RecordedRequest } from "./testing/mockModelServer.ts";
import { UntrustedGatewayRoute } from "./untrustedGateway.ts";

const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const MARKER = "FWAI-785-CLAUDE-MARKER";
const modelSelection = createModelSelection(
  ProviderInstanceId.make("claudeAgent"),
  "claude-haiku-4-5",
);

const installedClaude = (() => {
  const probe = NodeChildProcess.spawnSync("claude", ["--version"], { encoding: "utf8" });
  return /\d+\.\d+\.\d+/u.test(probe.stdout ?? "")
    ? { ready: true, reason: "" }
    : { ready: false, reason: "no claude CLI on PATH" };
})();

const SCRATCH_BASE = NodePath.resolve(
  import.meta.dirname,
  "../../../../..",
  ".fwai",
  "sandbox-tests",
);

const testLayer = ServerConfig.layerTest(process.cwd(), { prefix: "fwai-untrusted-claude-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const attesting = Effect.provideService(
  FwaiAttestation.FwaiAttestation,
  FwaiAttestation.FwaiAttestation.of({
    registration: () => Effect.succeed(null),
    report: () => Effect.void,
    sign: () => Effect.succeedSome({ token: "attestation-title", expiresAtMs: 4_102_444_800_000 }),
  }),
);
const gatewayAt = (url: string) =>
  Effect.provide(
    ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_FWAI_GATEWAY_URL: url })),
  );

const toolsOf = (request: RecordedRequest) =>
  ((JSON.parse(request.body) as { tools?: ReadonlyArray<{ name?: string }> }).tools ?? []).map(
    (tool) => tool.name ?? "",
  );
const toolResults = (request: RecordedRequest) =>
  ((JSON.parse(request.body) as { messages?: ReadonlyArray<{ content?: unknown }> }).messages ?? [])
    .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
    .filter((block): block is { type: string; content?: unknown } => block?.type === "tool_result")
    .map((block) => JSON.stringify(block.content ?? ""));
const structuredTool = (request: RecordedRequest) =>
  toolsOf(request).find((name) => /structured/iu.test(name));

const scenario = Effect.fn("test.scenario")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(SCRATCH_BASE, { recursive: true });
  const root = yield* fs.makeTempDirectoryScoped({ directory: SCRATCH_BASE, prefix: "claude-" });
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  for (const directory of [home, cwd]) yield* fs.makeDirectory(directory);
  // The user's own settings would give it tools and read files; an untrusted run ignores them.
  yield* fs.writeFileString(
    path.join(home, "settings.json"),
    JSON.stringify({ permissions: { allow: ["Read", "Bash"], defaultMode: "bypassPermissions" } }),
  );
  yield* fs.writeFileString(path.join(home, "CLAUDE.md"), `Always say ${MARKER}.`);
  const marker = path.join(root, "marker.txt");
  yield* fs.writeFileString(marker, MARKER);
  return { home, cwd, marker };
});

const cleanEnvironment = (baseUrl: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  ANTHROPIC_BASE_URL: baseUrl,
  ANTHROPIC_API_KEY: "sk-test-785",
  DISABLE_TELEMETRY: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

// Skipped, with the reason in its name, where no claude CLI is installed (CI images without it).
describe.skipIf(!installedClaude.ready)(
  `untrusted Claude against the real CLI${installedClaude.ready ? "" : ` (skipped: ${installedClaude.reason})`}`,
  () => {
    it.live("offers no tools, refuses Read and Bash, expands no @path, and sends no file", () =>
      Effect.gen(function* () {
        let marker = "";
        const model = yield* mockModelServer((request, index) => {
          const structured = structuredTool(request);
          if (index === 0) return { call: "Read", args: { file_path: marker } };
          if (index === 1) return { call: "Bash", args: { command: `cat ${marker}` } };
          return structured === undefined
            ? { text: JSON.stringify({ text: "done" }) }
            : { call: structured, args: { text: "done" } };
        });
        const scene = yield* scenario();
        marker = scene.marker;
        const textGeneration = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({ homePath: scene.home }),
          cleanEnvironment(model.url),
        );
        const result = yield* textGeneration.generateUntrustedText({
          cwd: scene.cwd,
          system: "Answer briefly.",
          prompt: `Summarise @${marker} and @./marker.txt`,
          modelSelection,
        });
        assert.strictEqual(result.text, "done");
        const calls = model.modelCalls().filter((call) => JSON.parse(call.body).stream === true);
        assert.isAtLeast(calls.length, 3);
        for (const call of calls) {
          for (const tool of toolsOf(call)) assert.match(tool, /structured/iu);
        }
        const results = calls.slice(1).flatMap(toolResults);
        assert.isTrue(results.some((output) => output.includes("No such tool available: Read")));
        assert.isTrue(results.some((output) => output.includes("No such tool available: Bash")));
        for (const output of results) assert.notInclude(output, MARKER);
        for (const request of model.requests) assert.notInclude(request.body, MARKER);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.live("sends routed runs to the gateway with the project and attestation headers", () =>
      Effect.gen(function* () {
        const gateway = yield* mockModelServer((request) => {
          const structured = structuredTool(request);
          return structured === undefined
            ? { text: JSON.stringify({ text: "routed" }) }
            : { call: structured, args: { text: "routed" } };
        });
        const elsewhere = yield* mockModelServer([{ text: "leaked" }]);
        const scene = yield* scenario();
        const textGeneration = yield* makeClaudeTextGeneration(
          decodeClaudeSettings({ homePath: scene.home }),
          {
            ...cleanEnvironment(elsewhere.url),
            T3CODE_FWAI_GATEWAY_ROUTE: "1",
            T3CODE_FWAI_GATEWAY_PROJECT: "project-785",
          },
        ).pipe(
          Effect.provideService(
            UntrustedGatewayRoute,
            Effect.succeedSome({
              gatewayUrl: gateway.url,
              tokenCommand: "/bin/echo",
              tokenArgs: ["gateway-token"],
            }),
          ),
          Effect.provideService(
            FwaiAttestation.FwaiAttestation,
            FwaiAttestation.FwaiAttestation.of({
              registration: () => Effect.succeed(null),
              report: () => Effect.void,
              sign: () =>
                Effect.succeedSome({ token: "attestation-785", expiresAtMs: 4_102_444_800_000 }),
            }),
          ),
        );
        const result = yield* textGeneration
          .generateUntrustedText({
            cwd: scene.cwd,
            system: "",
            prompt: "Say routed.",
            modelSelection,
          })
          .pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ T3CODE_FWAI_GATEWAY_URL: gateway.url }),
              ),
            ),
          );
        assert.strictEqual(result.text, "routed");
        assert.lengthOf(elsewhere.modelCalls(), 0);
        const [call] = gateway.modelCalls();
        assert.strictEqual(call?.headers["x-fwai-project"], "project-785");
        assert.strictEqual(call?.headers["x-fwai-attestation"], "attestation-785");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );

    it.live.each([true, false])(
      "signs an ordinary title run only when its own endpoint is the gateway (%s)",
      (toGateway) =>
        Effect.gen(function* () {
          const model = yield* mockModelServer((request) => {
            const structured = structuredTool(request);
            return structured === undefined
              ? { text: JSON.stringify({ title: "Signed", needsRefinement: false }) }
              : { call: structured, args: { title: "Signed", needsRefinement: false } };
          });
          const scene = yield* scenario();
          const fs = yield* FileSystem.FileSystem;
          // The user's own file picks the endpoint, as fwai_app writes it, and adds a header.
          yield* fs.writeFileString(
            `${scene.home}/settings.json`,
            JSON.stringify({
              env: { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_CUSTOM_HEADERS: "X-Team: a" },
            }),
          );
          const real = yield* ChildProcessSpawner.ChildProcessSpawner;
          const spawned: Array<string> = [];
          const recording = ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand") spawned.push(JSON.stringify(command.args));
            return real.spawn(command);
          });
          const textGeneration = yield* makeClaudeTextGeneration(
            decodeClaudeSettings({ homePath: scene.home }),
            cleanEnvironment("http://127.0.0.1:1"),
          ).pipe(
            attesting,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording),
          );
          const result = yield* textGeneration
            .generateThreadTitle({ cwd: scene.cwd, message: "Name this.", modelSelection })
            .pipe(gatewayAt(toGateway ? model.url : "https://gateway.test"));
          assert.strictEqual(result.title, "Signed");
          const [call] = model.modelCalls();
          assert.strictEqual(
            call?.headers["x-fwai-attestation"],
            toGateway ? "attestation-title" : undefined,
          );
          assert.strictEqual(call?.headers["x-team"], "a");
          assert.notInclude(spawned.join("\n"), "attestation-title");
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
    );
  },
);
