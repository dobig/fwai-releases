import {
  EnvironmentId,
  MessageId,
  RunId,
  ScheduledTaskId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { scopedThreadKey } from "../../environment/scoped.ts";
import { v2Now, v2Projection, v2ThreadId } from "../../state/orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadDetailAtoms } from "../../state/threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "../../state/threadState.ts";
import { inlineOptionsStatus } from "./inlineOptions.ts";
import { makeInlineOptionsTimelineAtom } from "./inlineOptionsTimeline.ts";

const ASKS = "Where?\n\n```options\nid: 1\nlabel: Storage\n- Local (recommended)\n- Cloud\n```\n";
const ASKS_AGAIN = "Ship?\n\n```options\nid: 1\nlabel: Ship it\n- Now\n- Later\n```\n";

const base = {
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  title: null,
  startedAt: v2Now,
  updatedAt: v2Now,
};

const reply = (id: string, ordinal: number, text: string, streaming = false) =>
  ({
    ...base,
    id: TurnItemId.make(id),
    ordinal,
    status: streaming ? "running" : "completed",
    completedAt: streaming ? null : v2Now,
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming,
  }) satisfies OrchestrationV2TurnItem;

const user = (id: string, ordinal: number, text: string) =>
  ({
    ...base,
    id: TurnItemId.make(id),
    ordinal,
    status: "completed",
    completedAt: v2Now,
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(id),
    inputIntent: "turn_start",
    text,
    attachments: [],
  }) satisfies OrchestrationV2TurnItem;

function projection(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  extra: Partial<OrchestrationV2ThreadProjection> = {},
): OrchestrationV2ThreadProjection {
  return {
    ...v2Projection,
    turnItems: [...items],
    visibleTurnItems: items.map((item, position) => ({
      position,
      visibility: "local" as const,
      sourceThreadId: v2ThreadId,
      sourceItemId: item.id,
      item,
    })),
    ...extra,
  };
}

function setup(initial: OrchestrationV2ThreadProjection) {
  const state = Atom.make(
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
  );
  const details = createEnvironmentThreadDetailAtoms(() => state);
  const ref = { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId };
  const timelineAtom = makeInlineOptionsTimelineAtom(() => details)(scopedThreadKey(ref));
  const registry = AtomRegistry.make();
  let changes = 0;
  const unsubscribe = registry.subscribe(timelineAtom, () => {
    changes += 1;
  });
  return {
    timeline: () => registry.get(timelineAtom),
    /** As the feed does while the thread is on screen. */
    showRows: () => registry.mount(details.visibleTurnItemsAtom(ref)),
    quietRows: () => registry.get(details.quietVisibleTurnItemsAtom(ref)),
    changes: () => changes,
    push: (next: OrchestrationV2ThreadProjection) =>
      registry.set(
        state,
        AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(next) }),
      ),
    [Symbol.dispose]: () => {
      unsubscribe();
      registry.dispose();
    },
  };
}

describe("makeInlineOptionsTimelineAtom", () => {
  it("closes a reply once a later one finishes asking, and holds through its streamed text", () => {
    const first = [user("u1", 1, "plan it"), reply("a1", 2, ASKS)];
    using thread = setup(projection([...first, reply("a2", 3, "Ship", true)]));
    // The quiet rows hold no reply text, so the timeline reads it elsewhere.
    expect(thread.quietRows().map((row) => "text" in row.item)).toEqual([true, false, false]);
    const streaming = thread.timeline();
    expect(inlineOptionsStatus(streaming, "a1")).toEqual({ kind: "answerable" });

    const changesBefore = thread.changes();
    thread.push(projection([...first, reply("a2", 3, "Ship?\n\n```options\nid: 1", true)]));
    thread.push(projection([...first, reply("a2", 3, ASKS_AGAIN.slice(0, -4), true)]));
    expect(thread.timeline()).toBe(streaming);
    expect(thread.changes()).toBe(changesBefore);

    thread.push(projection([...first, reply("a2", 3, ASKS_AGAIN)]));
    expect(inlineOptionsStatus(thread.timeline(), "a1")).toEqual({
      kind: "readonly",
      answer: null,
    });
    expect(inlineOptionsStatus(thread.timeline(), "a2")).toEqual({ kind: "answerable" });
  });

  it("has the latest reply while the feed shows the rows too", () => {
    const first = [user("u1", 1, "plan it"), reply("a1", 2, ASKS)];
    using thread = setup(projection(first));
    thread.showRows();
    thread.push(projection([...first, user("u2", 3, "Local"), reply("a2", 4, ASKS_AGAIN)]));
    expect(inlineOptionsStatus(thread.timeline(), "a2")).toEqual({ kind: "answerable" });
  });

  it("leaves a reply open after one that asks nothing", () => {
    using thread = setup(
      projection([
        user("u1", 1, "plan it"),
        reply("a1", 2, ASKS),
        reply("a2", 3, "Still checking."),
      ]),
    );
    expect(inlineOptionsStatus(thread.timeline(), "a1")).toEqual({ kind: "answerable" });
  });

  it("counts the user's own queued message as the answer, and not a scheduled task's", () => {
    const items = [user("u1", 1, "plan it"), reply("a1", 2, ASKS)];
    const queued = (id: string, source: Partial<OrchestrationV2ConversationMessage> = {}) => {
      const message: OrchestrationV2ConversationMessage = {
        id: MessageId.make(id),
        threadId: v2ThreadId,
        runId: RunId.make(`run-${id}`),
        nodeId: null,
        role: "user",
        text: "Storage: Cloud",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: v2Now,
        updatedAt: v2Now,
        ...source,
      };
      const run: OrchestrationV2Run = {
        id: RunId.make(`run-${id}`),
        threadId: v2ThreadId,
        ordinal: 2,
        providerInstanceId: v2Projection.thread.providerInstanceId,
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: message.id,
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued",
        requestedAt: v2Now,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };
      return { messages: [message], runs: [run] };
    };
    using scheduled = setup(
      projection(items, queued("s1", { scheduledTaskId: ScheduledTaskId.make("task-1") })),
    );
    expect(inlineOptionsStatus(scheduled.timeline(), "a1")).toEqual({ kind: "answerable" });
    using own = setup(projection(items, queued("q1")));
    expect(inlineOptionsStatus(own.timeline(), "a1")).toEqual({
      kind: "readonly",
      answer: "Storage: Cloud",
    });
  });
});
