import {
  AuthSessionId,
  type FwaiDiagnosticsToolResult,
  type FwaiNotificationsToolInput,
  type FwaiServerUpdateToolResult,
  type FwaiNotificationRpcError,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as FwaiDeviceHosts from "../../../fwai/ops/deviceHosts.ts";
import * as FwaiDiagnostics from "../../../fwai/ops/diagnostics.ts";
import * as FwaiServerUpdate from "../../../fwai/ops/serverUpdate.ts";
import * as FwaiSpeechModels from "../../../fwai/ops/speechModels.ts";
import * as FwaiStorage from "../../../fwai/ops/storage.ts";
import * as FwaiNotificationCenter from "../../../fwai/notifications/FwaiNotificationCenter.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { OPS_READ_ACTIONS, OpsToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);

const isRead = (tool: keyof typeof OPS_READ_ACTIONS) => (input: { readonly action: string }) =>
  OPS_READ_ACTIONS[tool]?.has(input.action) === true;

/** One handler for a tool's reads and its changes, each under its own access rule. */
const readsOrWrites = <P extends { readonly action: string }, A, E, R>(
  tool: keyof typeof OPS_READ_ACTIONS,
  handle: (input: P) => Effect.Effect<A, E, R>,
) =>
  McpToolAccess.either(
    isRead(tool),
    McpToolAccess.reads(handle),
    McpToolAccess.writesEnvironment((input: P) => handle(input)),
  );

const notificationFailure = (error: FwaiNotificationRpcError) =>
  new OrchestratorMcpFailure({
    code: error.code === "not_found" ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

/** The owner's own call: collaborators' runs never get this far (collaboratorGate.ts). */
const notifications = Effect.fn("FwaiOpsTools.notifications")(function* (
  input: FwaiNotificationsToolInput,
) {
  const center = yield* FwaiNotificationCenter.FwaiNotificationCenter;
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const caller = { sessionId: AuthSessionId.make(scope.requestNamespace) };
  if (input.action === "mark_read") {
    yield* center.markRead(caller, { items: yield* required(input.items, "items") });
  } else if (input.action === "clear") {
    yield* center.clear(caller, { items: yield* required(input.items, "items") });
  } else if (input.action === "act") {
    const item = yield* required(input.item, "item");
    yield* center.act(caller, { ...item, action: yield* required(input.act, "act") });
  }
  return { center: yield* center.snapshot(caller) };
});

export const layer = McpToolAccess.toLayer(OpsToolkit, {
  fwai_notifications: readsOrWrites("fwai_notifications", (input) =>
    notifications(input).pipe(
      Effect.catchTags({
        FwaiNotificationRpcError: (error) => Effect.fail(notificationFailure(error)),
      }),
    ),
  ),
  fwai_storage: readsOrWrites("fwai_storage", (input) =>
    input.action === "status"
      ? FwaiStorage.status()
      : input.action === "cleanup"
        ? FwaiStorage.cleanup()
        : FwaiStorage.reclaimDatabase(),
  ),
  fwai_device_hosts: readsOrWrites("fwai_device_hosts", (input) =>
    Effect.gen(function* () {
      switch (input.action) {
        case "list":
          return yield* FwaiDeviceHosts.list();
        case "save":
          return yield* FwaiDeviceHosts.save(
            yield* required(input.kind, "kind"),
            yield* required(input.host, "host"),
          );
        case "remove":
          return yield* FwaiDeviceHosts.remove(yield* required(input.hostId, "hostId"), input.kind);
        case "test":
          return yield* FwaiDeviceHosts.test({
            hostId: input.hostId,
            kind: input.kind,
            fields: input.host,
          });
        case "configure":
          return yield* FwaiDeviceHosts.configure(input);
      }
    }),
  ),
  fwai_server_update: readsOrWrites("fwai_server_update", (input) =>
    Effect.gen(function* () {
      const result: FwaiServerUpdateToolResult =
        input.action === "check"
          ? yield* FwaiServerUpdate.check()
          : yield* FwaiServerUpdate.update(input.targetVersion);
      return result;
    }),
  ),
  fwai_diagnostics: readsOrWrites("fwai_diagnostics", (input) =>
    Effect.gen(function* () {
      const result: FwaiDiagnosticsToolResult =
        input.action === "processes"
          ? yield* FwaiDiagnostics.processes()
          : input.action === "resources"
            ? yield* FwaiDiagnostics.resources(input.windowMinutes)
            : input.action === "traces"
              ? yield* FwaiDiagnostics.traces()
              : input.action === "retry_telemetry"
                ? yield* FwaiDiagnostics.retryTelemetry()
                : yield* FwaiDiagnostics.signal(
                    input,
                    (yield* McpInvocationContext.McpInvocationContext).thread?.threadId,
                  );
      return result;
    }),
  ),
  fwai_speech_models: readsOrWrites("fwai_speech_models", FwaiSpeechModels.run),
});
