import {
  type FwaiDesktopCall,
  type FwaiDesktopCallOrigin,
  type FwaiDesktopToolInput,
  type FwaiDesktopToolResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as FwaiDesktopCalls from "../../../fwai/desktop/FwaiDesktopCalls.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FwaiDesktopToolkit } from "./tools.ts";

// Reconciling the WSL backend or listing distros spawns wsl.exe, which can take a while.
const NETWORK_TIMEOUT = Duration.seconds(60);

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const needsEnabled = (input: FwaiDesktopToolInput) =>
  input.enabled === undefined
    ? Effect.fail(invalid(`\`${input.action}\` needs \`enabled\`.`))
    : Effect.succeed(input.enabled);

/** The desktop call a network action makes, checked before anything reaches the desktop. */
const networkCall = Effect.fn("fwai.mcp.desktopNetworkCall")(function* (
  input: FwaiDesktopToolInput,
) {
  switch (input.action) {
    case "set_exposure":
      if (input.mode === undefined) return yield* invalid("`set_exposure` needs `mode`.");
      return { action: "set_exposure", mode: input.mode } satisfies FwaiDesktopCall;
    case "set_tailscale_serve":
      return {
        action: "set_tailscale_serve",
        enabled: yield* needsEnabled(input),
        ...(input.port === undefined ? {} : { port: input.port }),
      } satisfies FwaiDesktopCall;
    case "set_local_environment":
    case "set_wsl_backend":
    case "set_wsl_only":
      return {
        action: input.action,
        enabled: yield* needsEnabled(input),
      } satisfies FwaiDesktopCall;
    case "set_wsl_distro":
      if (input.distro === undefined) {
        return yield* invalid("`set_wsl_distro` needs `distro` (null for the default).");
      }
      return { action: "set_wsl_distro", distro: input.distro } satisfies FwaiDesktopCall;
    default:
      return { action: "network" } satisfies FwaiDesktopCall;
  }
});

/** Who is asking, for the desktop to log beside each call. */
const origin = McpInvocationContext.McpInvocationContext.pipe(
  Effect.map((scope): FwaiDesktopCallOrigin =>
    scope.thread === undefined
      ? {
          caller: "client",
          ...(scope.client === undefined ? {} : { clientLabel: scope.client.label }),
        }
      : {
          caller: "thread",
          threadId: scope.thread.threadId,
          startedBy: scope.fwaiRun?.originClientSessionId === undefined ? "automation" : "message",
        },
  ),
);

const run = Effect.fn("fwai.mcp.desktopTool")(function* (input: FwaiDesktopToolInput) {
  const desktop = yield* FwaiDesktopCalls.FwaiDesktopCalls;
  const asked = yield* origin;
  if (input.action === "read") {
    const result = yield* desktop.call({ action: "read" }, { origin: asked });
    if (result.action !== "read") return yield* invalid("The desktop answered another call.");
    const answer: FwaiDesktopToolResult = { desktop: result.desktop };
    return answer;
  }
  const result = yield* desktop.call(yield* networkCall(input), {
    timeout: NETWORK_TIMEOUT,
    origin: asked,
  });
  if (result.action !== "network") return yield* invalid("The desktop answered another call.");
  const answer: FwaiDesktopToolResult = {
    network: result.network,
    relaunching: result.relaunching,
  };
  return answer;
});

export const layer = McpToolAccess.toLayer(FwaiDesktopToolkit, {
  fwai_desktop: McpToolAccess.either(
    (input) => input.action === "read" || input.action === "network",
    McpToolAccess.reads(run),
    McpToolAccess.writesEnvironment((input) => run(input)),
  ),
});
