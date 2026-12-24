// fwai: Settings → Diagnostics for agents: the server's process tree with the thread each agent
// process works for, resource history, traces, and signals to the server's own processes.
import {
  type FwaiDiagnosticsProcess,
  type FwaiDiagnosticsToolResult,
  OrchestratorMcpFailure,
  type ServerProcessDiagnosticsEntry,
  type ResourceTelemetryProcessCategory,
  type ServerProcessSignal,
  ThreadId,
} from "@t3tools/contracts";
import { AgentScope, type AgentProcess } from "@t3tools/shared/AgentScope";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../../config.ts";
import * as ProcessDiagnostics from "../../diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "../../diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "../../diagnostics/TraceDiagnostics.ts";
import * as ResourceTelemetry from "../../resourceTelemetry/ResourceTelemetry.ts";
import { selfCutoffText } from "../../mcp/fwai/permissions/selfProtection.ts";

const DEFAULT_WINDOW_MINUTES = 30;
const HISTORY_BUCKETS = 6;
const MAX_ANCESTRY = 64;

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

interface Owner {
  readonly agent: string;
  readonly threadId?: string | undefined;
}

/** macOS: an agent's tree is known by its root PID, registered when the agent started. */
const ownersFromRoots = (
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>,
  roots: ReadonlyMap<number, AgentProcess>,
) => {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const owners = new Map<number, Owner>();
  for (const entry of processes) {
    let current: ServerProcessDiagnosticsEntry | undefined = entry;
    for (let depth = 0; current !== undefined && depth < MAX_ANCESTRY; depth++) {
      const root = roots.get(current.pid);
      // A reused PID started after the agent registered is someone else's.
      if (root !== undefined && current.startTimeMs <= root.registeredAt) {
        owners.set(entry.pid, root);
        break;
      }
      current = byPid.get(current.ppid);
    }
  }
  return owners;
};

/** Linux: each agent runs in its own cgroup scope, which /proc/<pid>/cgroup names. */
const ownersFromControlGroups = Effect.fn("FwaiDiagnostics.ownersFromControlGroups")(function* (
  processes: ReadonlyArray<ServerProcessDiagnosticsEntry>,
  scopes: ReadonlyArray<{
    readonly path: string;
    readonly agent: string;
    readonly threadId?: string | undefined;
  }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const owners = new Map<number, Owner>();
  for (const entry of processes) {
    const text = yield* fs
      .readFileString(`/proc/${entry.pid}/cgroup`)
      .pipe(Effect.orElseSucceed(() => ""));
    const path = text
      .split("\n")
      .find((line) => line.startsWith("0::"))
      ?.slice(3)
      .trim();
    if (path === undefined || path === "") continue;
    const scope = scopes.find(
      (candidate) => path === candidate.path || path.startsWith(`${candidate.path}/`),
    );
    if (scope !== undefined) owners.set(entry.pid, scope);
  }
  return owners;
});

/** The server's processes, each with the thread whose agent runs it, where one does. */
/** The server's processes with their owners, and whether this platform attributes them at all. */
const ownedProcesses = Effect.fn("FwaiDiagnostics.ownedProcesses")(function* () {
  const result = yield* (yield* ProcessDiagnostics.ProcessDiagnostics).read;
  const agentScope = yield* AgentScope;
  const roots = agentScope.processes?.roots;
  const groups = roots === undefined ? yield* agentScope.controlGroups : undefined;
  const owners =
    roots !== undefined
      ? ownersFromRoots(result.processes, roots)
      : groups === undefined
        ? new Map<number, Owner>()
        : yield* ownersFromControlGroups(result.processes, groups.scopes);
  return {
    attributed: roots !== undefined || groups !== undefined,
    processes: {
      ...result,
      processes: result.processes.map((entry): FwaiDiagnosticsProcess => {
        const owner = owners.get(entry.pid);
        if (owner === undefined) return entry;
        return {
          ...entry,
          agent: owner.agent,
          ...(owner.threadId === undefined ? {} : { threadId: ThreadId.make(owner.threadId) }),
        };
      }),
    },
  };
});

export const processes = Effect.fn("FwaiDiagnostics.processes")(function* () {
  const { processes } = yield* ownedProcesses();
  return { processes } satisfies FwaiDiagnosticsToolResult;
});

/** CPU, memory and I/O over the last `windowMinutes`, in six buckets. */
export const resources = Effect.fn("FwaiDiagnostics.resources")(function* (
  windowMinutes = DEFAULT_WINDOW_MINUTES,
) {
  const windowMs = windowMinutes * 60_000;
  const input = { windowMs, bucketMs: Math.floor(windowMs / HISTORY_BUCKETS) };
  const processHistory = yield* (yield* ProcessResourceMonitor.ProcessResourceMonitor).readHistory(
    input,
  );
  const telemetryHistory = yield* (yield* ResourceTelemetry.ResourceTelemetry).readHistory(input);
  return { processHistory, telemetryHistory } satisfies FwaiDiagnosticsToolResult;
});

export const traces = Effect.fn("FwaiDiagnostics.traces")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  return {
    traces: yield* TraceDiagnostics.readTraceDiagnostics({
      traceFilePath: config.serverTracePath,
      maxFiles: config.traceMaxFiles,
    }),
  } satisfies FwaiDiagnosticsToolResult;
});

/** Restarts resource telemetry after its monitor failed. */
export const retryTelemetry = Effect.fn("FwaiDiagnostics.retryTelemetry")(function* () {
  return {
    telemetryRetry: yield* (yield* ResourceTelemetry.ResourceTelemetry).retry,
  } satisfies FwaiDiagnosticsToolResult;
});

/**
 * Why a thread may not signal `target` (§6a item 6): its own agent's process, or a provider
 * process every thread on that provider shares, would end the caller. Where the platform cannot
 * tell whose a process is, only a terminal is signalled. `undefined` when it may.
 */
export const threadSignalRefusal = (input: {
  readonly callerThreadId: string;
  readonly target: Pick<FwaiDiagnosticsProcess, "agent" | "threadId"> | undefined;
  readonly attributed: boolean;
  readonly category: ResourceTelemetryProcessCategory | undefined;
}) => {
  if (!input.attributed) {
    return input.category === "terminal-root"
      ? undefined
      : "a process whose owner this platform cannot tell (it may be this run's own agent)";
  }
  if (input.target?.threadId === input.callerThreadId) return "this thread's own agent";
  if (input.target?.agent !== undefined && input.target.threadId === undefined) {
    return "a provider process every thread on that provider shares, this run's too";
  }
  return undefined;
};

/** Signals one of the server's own processes; the server refuses itself and any other. */
export const signal = Effect.fn("FwaiDiagnostics.signal")(function* (
  input: {
    readonly pid?: number | undefined;
    readonly startTimeMs?: number | undefined;
    readonly signal?: ServerProcessSignal | undefined;
  },
  callerThreadId?: ThreadId | undefined,
) {
  if (input.pid === undefined || input.startTimeMs === undefined || input.signal === undefined) {
    return yield* invalid("signal needs `pid`, `startTimeMs` and `signal`, from processes.");
  }
  if (callerThreadId !== undefined) {
    const same = (pid: number, startTimeMs: number) =>
      pid === input.pid && startTimeMs === input.startTimeMs;
    const owned = yield* ownedProcesses();
    const target = owned.processes.processes.find((entry) => same(entry.pid, entry.startTimeMs));
    const category = owned.attributed
      ? undefined
      : (yield* (yield* ResourceTelemetry.ResourceTelemetry).latest).processes.find((entry) =>
          same(entry.identity.pid, entry.identity.startTimeMs),
        )?.category;
    const refusal = threadSignalRefusal({
      callerThreadId,
      target,
      attributed: owned.attributed,
      category,
    });
    if (refusal !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: selfCutoffText(`Signalling process ${input.pid}`, refusal),
      });
    }
  }
  return {
    signal: yield* (yield* ProcessDiagnostics.ProcessDiagnostics).signal({
      pid: input.pid,
      startTimeMs: input.startTimeMs,
      signal: input.signal,
    }),
  } satisfies FwaiDiagnosticsToolResult;
});
