import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Command,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import { liveThreadShell } from "../McpToolAccess.testkit.ts";
import { pendingWrite } from "./threadToolActions.ts";

const CALLER = ThreadId.make("window");
const TASK = ThreadId.make("task");
const requestId = RuntimeRequestId.make("request-1");
const FEEDBACK = "Push to a branch instead.";

/** Denies `request-1` with feedback; `refuses` names the sends the thread turns down. */
const deny = (world: {
  readonly supportsFeedback?: boolean;
  readonly otherPending?: boolean;
  readonly refuses?: ReadonlyArray<string>;
}) => {
  const steps: Array<string> = [];
  const sent: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  const pending = (id: string) => ({
    id,
    kind: "command",
    status: "pending",
    responseCapability: { type: "live", supportsFeedback: world.supportsFeedback === true },
  });
  const threads = {
    getThreadShell: (id: ThreadId) => Effect.succeed(liveThreadShell(id)),
    getProjectThreadRecords: () =>
      Effect.succeed({
        thread: liveThreadShell(TASK),
        runtimeRequests: [
          pending("request-1"),
          ...(world.otherPending === true ? [pending("request-2")] : []),
        ],
      }),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        steps.push(
          command.type === "runtime-request.respond"
            ? `${command.decision}:${command.feedback ?? "no feedback"}`
            : command.type,
        );
        return { sequence: 7, storedEvents: [] };
      }),
    sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
      Effect.suspend(() => {
        steps.push(`send:${input.mode}`);
        if (world.refuses?.includes(input.mode) === true) return Effect.fail("refused");
        sent.push(input);
        return Effect.succeed({});
      }),
  } as unknown as ThreadManagementService.ThreadManagementService["Service"];
  return pendingWrite({ action: "deny", threadId: TASK, requestId, feedback: FEEDBACK }).pipe(
    Effect.map((result) => ({ result, steps, sent })),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment-1"),
      requestNamespace: "session-1",
      thread: {
        threadId: CALLER,
        providerSessionId: "session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 1,
    }),
    Effect.provide(NodeCrypto.layer),
  );
};

it.effect("a denial's feedback reaches every provider, and never undoes the denial", () =>
  Effect.gen(function* () {
    const native = yield* deny({ supportsFeedback: true });
    expect(native.steps).toEqual([`decline:${FEEDBACK}`]);

    const message = yield* deny({});
    expect(message.steps).toEqual(["decline:no feedback", "send:auto"]);
    expect(message.sent[0]).toMatchObject({
      threadId: TASK,
      senderThreadId: CALLER,
      text: FEEDBACK,
      createdBy: "agent",
      creationSource: "mcp",
    });
    expect(message.result).toEqual({ sequence: 7 });

    // Steering now would answer a turn another request still holds.
    expect((yield* deny({ otherPending: true })).steps).toEqual([
      "decline:no feedback",
      "send:queue",
    ]);
    expect((yield* deny({ refuses: ["auto"] })).steps.at(-1)).toBe("send:queue");

    const lost = yield* deny({ refuses: ["auto", "queue"] });
    expect(lost.result).toMatchObject({ sequence: 7, feedbackNotSent: expect.any(String) });
  }),
);
