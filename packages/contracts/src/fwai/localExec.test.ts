import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { OrchestrationV2Command } from "../orchestrationV2.ts";
import {
  FWAI_LOCAL_EXEC_APPROVAL_TIMEOUT_MS,
  FWAI_LOCAL_EXEC_LOG_MAX_BYTES,
  FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS,
  FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS,
  FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS,
  FwaiLocalDeviceInfo,
  FwaiLocalExecCard,
  FwaiLocalExecReport,
  FwaiLocalExecServerMessage,
  FwaiRunOnLocalError,
  FwaiRunOnLocalInput,
} from "./localExec.ts";
import {
  FWAI_LOCAL_DEVICE_RPCS,
  FWAI_LOCAL_EXEC_AUDIT_RPCS,
  FWAI_LOCAL_EXEC_CARD_RPCS,
  FWAI_LOCAL_EXEC_CHANNEL_RPCS,
  FWAI_LOCAL_EXEC_COLLABORATOR_METHODS,
  FWAI_LOCAL_EXEC_RPC_SCOPES,
  FWAI_LOCAL_EXEC_WS_METHODS,
} from "./localExecRpc.ts";
import { FWAI_WS_METHODS } from "./rpc.ts";

const deviceId = "0f8fad5b-d9cb-469f-a165-70867728950e";
const decodeCommand = Schema.decodeSync(OrchestrationV2Command);
const ok = <S extends Schema.Top>(schema: S, value: unknown) =>
  Schema.decodeUnknownExit(schema as never)(value)._tag === "Success";

describe("run_on_local input", () => {
  const decode = Schema.decodeUnknownSync(FwaiRunOnLocalInput);

  it("takes a command, and a cwd that may be relative, ~ or absolute on any platform", () => {
    expect(decode({ command: "pnpm test" })).toEqual({ command: "pnpm test" });
    for (const cwd of ["packages/web", "~/code", "/Users/me/项目 a", "C:\\Users\\me"]) {
      expect(decode({ command: "ls", cwd }).cwd).toBe(cwd);
    }
  });

  it("defaults sit inside the limits, and the approval wait is its own", () => {
    expect(FWAI_RUN_ON_LOCAL_DEFAULT_TIMEOUT_MS).toBeLessThan(FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS);
    expect(FWAI_LOCAL_EXEC_APPROVAL_TIMEOUT_MS).toBe(10 * 60 * 1000);
    expect(FWAI_LOCAL_EXEC_OUTPUT_TAIL_MAX_CHARS).toBeLessThan(FWAI_LOCAL_EXEC_LOG_MAX_BYTES);
  });

  it("refuses an empty command and a timeout past the ceiling", () => {
    expect(ok(FwaiRunOnLocalInput, { command: "  " })).toBe(false);
    expect(ok(FwaiRunOnLocalInput, { command: "ls", timeoutMs: 0 })).toBe(false);
    expect(
      ok(FwaiRunOnLocalInput, { command: "ls", timeoutMs: FWAI_RUN_ON_LOCAL_MAX_TIMEOUT_MS + 1 }),
    ).toBe(false);
  });
});

describe("devices", () => {
  const mac = {
    deviceId,
    name: "Zoe's MacBook Pro",
    platform: "macos",
    osVersion: "15.2",
    arch: "arm64",
    shell: "zsh",
  };

  it("describes macOS now and Windows and Linux already", () => {
    expect(ok(FwaiLocalDeviceInfo, mac)).toBe(true);
    expect(
      ok(FwaiLocalDeviceInfo, {
        ...mac,
        platform: "windows",
        osVersion: "10.0.26100",
        arch: "x64",
        shell: "pwsh",
      }),
    ).toBe(true);
    expect(ok(FwaiLocalDeviceInfo, { ...mac, platform: "linux", shell: "bash" })).toBe(true);
    expect(ok(FwaiLocalDeviceInfo, { ...mac, platform: "freebsd" })).toBe(false);
  });

  it("names a device by a UUID only", () => {
    expect(ok(FwaiLocalDeviceInfo, { ...mac, deviceId: "my-mac" })).toBe(false);
  });
});

describe("the execution channel", () => {
  it("pushes requests with a resolution base, and cancellations", () => {
    const request = {
      executionId: "exec-1",
      threadId: "thread-1",
      runId: "run-1",
      command: "pnpm test",
      cwd: "packages/web",
      base: { type: "binding", bindingId: "abcd1234", subPath: "" },
      timeoutMs: 120_000,
    };
    expect(ok(FwaiLocalExecServerMessage, { type: "execute", request })).toBe(true);
    expect(
      ok(FwaiLocalExecServerMessage, {
        type: "execute",
        request: { ...request, base: { type: "home" } },
      }),
    ).toBe(true);
    expect(ok(FwaiLocalExecServerMessage, { type: "cancel", executionId: "exec-1" })).toBe(true);
  });

  it("reports start, output and an exit or a failure the computer decided", () => {
    const exec = { executionId: "exec-1" };
    expect(
      ok(FwaiLocalExecReport, {
        ...exec,
        type: "started",
        cwd: "/Users/me/app",
        startedAt: "2026-12-14T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      ok(FwaiLocalExecReport, { ...exec, type: "output", seq: 0, stream: "stderr", data: "x" }),
    ).toBe(true);
    const finished = (outcome: unknown) => ({ ...exec, type: "finished", outcome, durationMs: 5 });
    expect(ok(FwaiLocalExecReport, finished({ type: "exited", exitCode: 1, signal: null }))).toBe(
      true,
    );
    expect(
      ok(
        FwaiLocalExecReport,
        finished({ type: "failed", code: "unsupported_platform", reason: "wsl-only", message: "" }),
      ),
    ).toBe(true);
    // Only the cloud decides these.
    expect(ok(FwaiLocalExecReport, finished({ type: "failed", code: "denied", message: "" }))).toBe(
      false,
    );
  });
});

describe("results and cards", () => {
  it("a barrier failure carries its reason", () => {
    const error = new FwaiRunOnLocalError({
      code: "sync_barrier_failed",
      reason: "git-local",
      message: "A git command is running in the local repository.",
    });
    expect(error._tag).toBe("FwaiRunOnLocalError");
    expect(error.reason).toBe("git-local");
  });

  it("a card awaiting approval on a computer that does not sync the folder", () => {
    expect(
      ok(FwaiLocalExecCard, {
        executionId: "exec-1",
        threadId: "thread-1",
        runId: "run-1",
        device: { deviceId, name: "Mac" },
        command: "rm -rf build",
        cwd: null,
        resolvedCwd: null,
        unsynced: true,
        status: "awaiting-approval",
        approval: {
          status: "pending",
          requestedAt: "2026-12-14T00:00:00.000Z",
          expiresAt: "2026-12-14T00:10:00.000Z",
          decidedAt: null,
        },
        exitCode: null,
        failure: null,
        outputTail: "",
        truncated: false,
        log: null,
        syncWarnings: [],
        createdAt: "2026-12-14T00:00:00.000Z",
        startedAt: null,
        finishedAt: null,
        durationMs: null,
      }),
    ).toBe(true);
  });
});

describe("orchestration fields", () => {
  it("a message names its turn's computer, and a metadata update the thread's", () => {
    const base = { commandId: "command-1", threadId: "thread-1" };
    const dispatch = decodeCommand({
      ...base,
      type: "message.dispatch",
      messageId: "message-1",
      text: "hi",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      localTarget: deviceId,
    });
    expect(dispatch.type === "message.dispatch" && dispatch.localTarget).toBe(deviceId);
    const update = decodeCommand({
      ...base,
      type: "thread.metadata.update",
      fwaiLocalTarget: null,
    });
    expect(update.type === "thread.metadata.update" && update.fwaiLocalTarget).toBeNull();
  });
});

describe("RPCs", () => {
  it("every method has a scope, and none clashes with fwai's existing ones", () => {
    const methods = Object.values(FWAI_LOCAL_EXEC_WS_METHODS);
    expect(Object.keys(FWAI_LOCAL_EXEC_RPC_SCOPES).toSorted()).toEqual(methods.toSorted());
    const existing = new Set<string>(Object.values(FWAI_WS_METHODS));
    const joined = new Set<string>(
      [
        ...FWAI_LOCAL_DEVICE_RPCS,
        ...FWAI_LOCAL_EXEC_AUDIT_RPCS,
        ...FWAI_LOCAL_EXEC_CARD_RPCS,
        ...FWAI_LOCAL_EXEC_CHANNEL_RPCS,
      ].map((rpc) => rpc._tag),
    );
    expect(methods.filter((method) => existing.has(method) && !joined.has(method))).toEqual([]);
    expect([...joined].filter((method) => !existing.has(method))).toEqual([]);
    const defined = [
      ...FWAI_LOCAL_DEVICE_RPCS,
      ...FWAI_LOCAL_EXEC_AUDIT_RPCS,
      ...FWAI_LOCAL_EXEC_CHANNEL_RPCS,
      ...FWAI_LOCAL_EXEC_CARD_RPCS,
    ].map((rpc) => rpc._tag);
    expect(defined.toSorted()).toEqual(methods.toSorted());
  });

  it("collaborators may follow cards but never decide or abort", () => {
    const allowed = new Set<string>(FWAI_LOCAL_EXEC_COLLABORATOR_METHODS);
    expect(allowed.has(FWAI_LOCAL_EXEC_WS_METHODS.localExecDecide)).toBe(false);
    expect(allowed.has(FWAI_LOCAL_EXEC_WS_METHODS.localExecAbort)).toBe(false);
    for (const method of allowed) {
      expect(FWAI_LOCAL_EXEC_RPC_SCOPES[method as keyof typeof FWAI_LOCAL_EXEC_RPC_SCOPES]).toBe(
        "orchestration:read",
      );
    }
  });
});
