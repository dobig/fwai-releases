// fwai: what the agent reads about the user's computer: the turn note, the environment
// line its `run_on_local` results start with, and the text of results and failures.
import type {
  FwaiLocalExecEnvironment,
  FwaiLocalExecFailure,
  FwaiLocalExecSyncWarning,
  FwaiLocalPlatform,
  FwaiLocalShell,
  FwaiRunOnLocalResult,
  FwaiSyncEvent,
} from "@t3tools/contracts";

import type { LocalExecOnlineDevice } from "./LocalExecChannel.ts";
import { syncEventLines } from "../sync/syncEventLines.ts";
import { warningLines } from "./syncBarrier.ts";

/** Conflicts sync settled around the command. */
const settledLines = (events: ReadonlyArray<FwaiSyncEvent> | undefined) => {
  const lines = syncEventLines(events ?? []);
  return lines.length === 0 ? [] : ["Sync around the command:", ...lines];
};

const PLATFORM_LABEL: Record<FwaiLocalPlatform, string> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
};

/** Names the turn note uses, so PowerShell commands are not written for a POSIX shell. */
const SHELL_LABEL: Partial<Record<FwaiLocalShell, string>> = {
  pwsh: "PowerShell 7 (pwsh)",
  powershell: "Windows PowerShell 5.1 (powershell.exe)",
};

/** `[macOS 15.2 arm64 · zsh · cwd=/Users/me/app]`, with `· unsynced` when the folder is not there. */
export const environmentLine = (environment: FwaiLocalExecEnvironment) =>
  `[${PLATFORM_LABEL[environment.platform]} ${environment.osVersion} ${environment.arch} · ${environment.shell} · cwd=${environment.cwd}${environment.unsynced ? " · unsynced" : ""}]`;

/** Where commands go this turn, as the turn note describes it. */
export type TurnTarget =
  | { readonly type: "none"; readonly anyOnline: boolean }
  | { readonly type: "offline"; readonly deviceId: string }
  | {
      readonly type: "online";
      readonly device: LocalExecOnlineDevice;
      /** The project's folder on that computer; null when it does not sync the thread's folder. */
      readonly localRoot: string | null;
    };

/** Changes exactly when the note would say something different. */
export const turnTargetKey = (target: TurnTarget) => {
  switch (target.type) {
    case "none":
      return `none:${target.anyOnline}`;
    case "offline":
      return `offline:${target.deviceId}`;
    case "online": {
      const { info, status } = target.device;
      return JSON.stringify([
        info.deviceId,
        info.name,
        info.platform,
        info.osVersion,
        info.arch,
        info.shell,
        status.enabled,
        target.localRoot,
      ]);
    }
  }
};

export const renderTurnNote = (target: TurnTarget) => {
  switch (target.type) {
    case "none":
      return target.anyOnline
        ? "run_on_local runs commands on the user's own computer, but no computer is chosen for this thread, so it fails with no_target until the user picks one. Work here in the cloud environment meanwhile."
        : "run_on_local runs commands on the user's own computer, but none is connected now, so it would fail. Work here in the cloud environment.";
    case "offline":
      return "The computer this thread runs local commands on is not connected now, so run_on_local fails with offline until it is. Work here in the cloud environment meanwhile.";
    case "online": {
      const { info, status } = target.device;
      const lines = [
        `run_on_local runs commands on the user's computer "${info.name}" (${PLATFORM_LABEL[info.platform]} ${info.osVersion} ${info.arch}, ${SHELL_LABEL[info.shell] ?? info.shell}), not in this cloud environment: write them for that system and shell.`,
        target.localRoot === null
          ? "That computer does not sync this thread's folder (unsynced): files here are not there, and a relative cwd starts at its home directory."
          : `This thread's folder is synced to ${target.localRoot} there; a relative cwd starts there.`,
      ];
      if (!status.enabled) {
        lines.push(
          "The user has turned off running commands on that computer, so run_on_local fails with disabled_on_device.",
        );
      }
      return lines.join("\n");
    }
  }
};

const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;

const logNote = (log: FwaiRunOnLocalResult["log"], truncated: boolean) =>
  truncated
    ? `(Output above is the tail; the full log (${log.bytes} bytes${log.capped ? ", capped" : ""}) is kept in the cloud as ${log.executionId}.)`
    : null;

/** The text an agent reads for a command that ran to its exit. */
export const resultText = (result: FwaiRunOnLocalResult) =>
  [
    environmentLine(result.environment),
    `exit ${result.exitCode}${result.signal === null ? "" : ` (${result.signal})`} · ${seconds(result.durationMs)}`,
    result.outputTail === "" ? "(no output)" : result.outputTail,
    logNote(result.log, result.truncated),
    ...warningLines(result.syncWarnings),
    ...settledLines(result.syncEvents),
  ]
    .filter((line) => line !== null)
    .join("\n");

/** The text of a failure: the environment line once known, the reason, then any output. */
export const failureText = (input: {
  readonly failure: FwaiLocalExecFailure;
  readonly environment?: FwaiLocalExecEnvironment | undefined;
  readonly outputTail?: string | undefined;
  readonly syncWarnings?: ReadonlyArray<FwaiLocalExecSyncWarning> | undefined;
  readonly syncEvents?: ReadonlyArray<FwaiSyncEvent> | undefined;
}) =>
  [
    input.environment === undefined ? null : environmentLine(input.environment),
    `${input.failure.code}${input.failure.reason === undefined ? "" : ` (${input.failure.reason})`}: ${input.failure.message}`,
    input.outputTail === undefined || input.outputTail === "" ? null : input.outputTail,
    ...warningLines(input.syncWarnings ?? []),
    ...settledLines(input.syncEvents),
  ]
    .filter((line) => line !== null)
    .join("\n");
