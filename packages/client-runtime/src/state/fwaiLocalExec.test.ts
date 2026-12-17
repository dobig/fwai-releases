import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type FwaiLocalExecCard,
  type OrchestrationV2ProjectedTurnItem,
  RunId,
  TurnItemId,
} from "@t3tools/contracts";

import {
  applyFwaiLocalExecCardEvent,
  applyFwaiLocalExecTurnItems,
  fwaiLocalExecApprovalAccess,
  fwaiLocalExecFailureText,
  fwaiLocalExecPendingApproval,
  fwaiLocalExecRequestId,
  fwaiLocalExecutionIdOf,
  isFwaiRunOnLocalToolName,
  linkFwaiLocalExecItems,
} from "./fwaiLocalExec.ts";
import { v2MessageRow, v2Now, v2ThreadId } from "./orchestrationV2TestFixtures.ts";

const runId = RunId.make("run-1");

const card = (
  executionId: string,
  createdAt: string,
  overrides: Partial<FwaiLocalExecCard> = {},
): FwaiLocalExecCard =>
  ({
    executionId,
    threadId: v2ThreadId,
    runId,
    device: { deviceId: "mac", name: "zr33's Mac" },
    command: "pnpm test",
    cwd: null,
    resolvedCwd: null,
    unsynced: false,
    createdAt,
    status: "running",
    approval: null,
    exitCode: null,
    failure: null,
    outputTail: "",
    truncated: false,
    log: null,
    syncWarnings: [],
    ...overrides,
  }) as unknown as FwaiLocalExecCard;

const call = (
  id: string,
  ordinal: number,
  input: unknown = { command: "pnpm test" },
  toolName = "mcp__fwai-code__run_on_local",
): OrchestrationV2ProjectedTurnItem => {
  const row = v2MessageRow(id, ordinal);
  return {
    ...row,
    item: {
      id: TurnItemId.make(id),
      threadId: v2ThreadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "running",
      title: "Run a command on the user's computer",
      startedAt: v2Now,
      completedAt: null,
      updatedAt: v2Now,
      type: "dynamic_tool",
      toolName,
      input,
    },
  };
};

describe("a thread's local command cards", () => {
  it("starts over from each snapshot, oldest first", () => {
    const stale = [card("old", "2026-12-14T09:00:00.000Z")];
    const cards = applyFwaiLocalExecCardEvent(stale, {
      type: "snapshot",
      cards: [card("b", "2026-12-14T10:02:00.000Z"), card("a", "2026-12-14T10:01:00.000Z")],
    });
    expect(cards.map((entry) => entry.executionId)).toEqual(["a", "b"]);
  });

  it("replaces a card in place and adds a new one in time order", () => {
    const cards = [card("a", "2026-12-14T10:01:00.000Z"), card("c", "2026-12-14T10:03:00.000Z")];
    const updated = applyFwaiLocalExecCardEvent(cards, {
      type: "upsert",
      card: card("a", "2026-12-14T10:01:00.000Z", { status: "succeeded" }),
    });
    expect(updated.map((entry) => entry.status)).toEqual(["succeeded", "running"]);
    const added = applyFwaiLocalExecCardEvent(updated, {
      type: "upsert",
      card: card("b", "2026-12-14T10:02:00.000Z"),
    });
    expect(added.map((entry) => entry.executionId)).toEqual(["a", "b", "c"]);
  });

  it("names why it failed by code and reason", () => {
    expect(
      fwaiLocalExecFailureText({ code: "timeout", reason: "approval-expired", message: "" }),
    ).toBe("No one approved it in time.");
    expect(fwaiLocalExecFailureText({ code: "aborted", reason: "turn-ended", message: "" })).toBe(
      "The command stopped when its turn ended.",
    );
  });
});

describe("run_on_local calls in the timeline", () => {
  it("knows the tool under each provider's naming", () => {
    expect(isFwaiRunOnLocalToolName("mcp__fwai-code__run_on_local")).toBe(true);
    expect(isFwaiRunOnLocalToolName("fwai-code/run_on_local")).toBe(true);
    expect(isFwaiRunOnLocalToolName("run_on_local")).toBe(true);
    expect(isFwaiRunOnLocalToolName("mcp__other__not_run_on_local_x")).toBe(false);
    expect(isFwaiRunOnLocalToolName(null)).toBe(false);
  });

  it("pairs calls and cards with the same run, command and folder in order", () => {
    const rows = [
      call("first", 1),
      call("other", 2, { command: "ls", cwd: "web" }),
      call("second", 3, JSON.stringify({ command: "pnpm test" })),
    ];
    const cards = [
      card("e1", "2026-12-14T10:01:00.000Z"),
      card("e2", "2026-12-14T10:02:00.000Z", { command: "ls", cwd: "web" as never }),
      card("e3", "2026-12-14T10:03:00.000Z"),
    ];
    const links = linkFwaiLocalExecItems(rows, cards);
    expect([...links].map(([itemId, linked]) => [itemId, linked.executionId])).toEqual([
      ["first", "e1"],
      ["other", "e2"],
      ["second", "e3"],
    ]);
  });

  it("keeps the pairing's identity while new rows pair the same way", () => {
    const cards = [card("e1", "2026-12-14T10:01:00.000Z")];
    const first = linkFwaiLocalExecItems([call("first", 1)], cards);
    expect(linkFwaiLocalExecItems([call("first", 1), call("x", 2, {})], cards)).toBe(first);
  });

  it("leaves rows alone without cards, and other tools alone always", () => {
    const rows = [call("first", 1), call("tool", 2, { command: "pnpm test" }, "mcp__x__shell")];
    expect(applyFwaiLocalExecTurnItems(rows, [])).toBe(rows);
    const next = applyFwaiLocalExecTurnItems(rows, [card("e1", "2026-12-14T10:01:00.000Z")]);
    expect(next[1]).toBe(rows[1]);
  });

  it("reads a waiting call as a command approval answered by its execution", () => {
    const [row] = applyFwaiLocalExecTurnItems(
      [call("first", 1)],
      [card("e1", "2026-12-14T10:01:00.000Z", { status: "awaiting-approval" })],
    );
    expect(row?.item).toMatchObject({
      id: "first",
      type: "approval_request",
      requestKind: "command",
      prompt: "pnpm test",
      requestId: fwaiLocalExecRequestId("e1" as never),
    });
    expect(fwaiLocalExecutionIdOf(fwaiLocalExecRequestId("e1" as never))).toBe("e1");
    expect(fwaiLocalExecutionIdOf("provider-request")).toBeNull();
  });

  it("reads a call as a command with its output, exit code and outcome", () => {
    const rows = [call("ok", 1), call("down", 2), call("no", 3)];
    const [ok, down, no] = applyFwaiLocalExecTurnItems(rows, [
      card("e1", "2026-12-14T10:01:00.000Z", {
        status: "succeeded",
        exitCode: 1,
        outputTail: "1 failed",
      }),
      card("e2", "2026-12-14T10:02:00.000Z", {
        status: "failed",
        failure: { code: "offline", message: "zr33's Mac is not connected." },
      }),
      card("e3", "2026-12-14T10:03:00.000Z", {
        status: "failed",
        failure: { code: "denied", message: "" },
      }),
    ]);
    expect(ok?.item).toMatchObject({
      type: "command_execution",
      status: "completed",
      input: "pnpm test",
      output: "1 failed",
      exitCode: 1,
      title: null,
    });
    expect(ok?.item).not.toHaveProperty("toolName");
    expect(down?.item).toMatchObject({
      type: "command_execution",
      status: "failed",
      output: "The computer was offline. zr33's Mac is not connected.",
      outputIndicatesFailure: true,
    });
    expect(no?.item).toMatchObject({ status: "cancelled", toolNonExecutionKind: "declined" });
  });

  it("asks for approval naming the computer, the folder and an unsynced project", () => {
    const approval = fwaiLocalExecPendingApproval(
      card("e1", "2026-12-14T10:01:00.000Z", {
        status: "awaiting-approval",
        resolvedCwd: "/Users/zr33/app",
        unsynced: true,
      }),
    );
    expect(approval).toMatchObject({
      requestKind: "command",
      detail: "pnpm test",
      reason: "Runs on zr33's Mac in /Users/zr33/app. This computer does not sync this project.",
      responseCapability: "live",
    });
    expect(approval.options?.map((option) => option.decision)).toEqual(["decline", "accept"]);
  });

  it("names the computer as this client names its local environment", () => {
    const mac = card("e1", "2026-12-14T10:01:00.000Z", { status: "awaiting-approval" });
    const withEnvironment = {
      ...mac,
      device: { ...mac.device, environmentId: EnvironmentId.make("mac-env") },
    };
    const lookup = (id: EnvironmentId) => (id === "mac-env" ? "Studio" : undefined);
    expect(fwaiLocalExecPendingApproval(withEnvironment, undefined, lookup).reason).toBe(
      "Runs on Studio.",
    );
    expect(fwaiLocalExecPendingApproval(mac, undefined, lookup).reason).toBe("Runs on zr33's Mac.");
  });

  it("leaves the approval to the owner, even for a collaborator who answers the agent's own", () => {
    expect(
      fwaiLocalExecApprovalAccess({ canOperate: true, canDecide: true, sharedEnvironment: false }),
    ).toEqual({ canRespond: true, waitingForOwner: false });
    expect(
      fwaiLocalExecApprovalAccess({ canOperate: true, canDecide: true, sharedEnvironment: true }),
    ).toEqual({ canRespond: false, waitingForOwner: true });
    expect(
      fwaiLocalExecApprovalAccess({ canOperate: true, canDecide: false, sharedEnvironment: false }),
    ).toEqual({ canRespond: false, waitingForOwner: true });
  });
});
