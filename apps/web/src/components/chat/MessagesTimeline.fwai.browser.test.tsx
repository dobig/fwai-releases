import { EnvironmentId, MessageId } from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import { createRef, Profiler, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";
import { MessagesTimeline } from "./MessagesTimeline";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

const CREATED_AT = "2026-03-17T19:12:28.000Z";

function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: EnvironmentId.make("environment-local"),
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function reply(text: string, id: string): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
    },
  };
}
// Rows far shorter than their estimate mount one per synchronous layout pass; enough of them used to
// pass React's nested update limit (error 185).
it("scrolls to the end of a long thread that ends in many short replies", async () => {
  const props = baseProps();
  const list = reply("- item\n".repeat(200), "list");
  const tall = reply("a\n\n".repeat(6000), "tall");
  const replies = Array.from({ length: 580 }, (_, index) =>
    reply(`Done ${index}.`, `reply-${index}`),
  );
  let nestedCommits = 0;
  let maxNestedCommits = 0;
  const onRender = (_id: string, phase: string) => {
    nestedCommits = phase === "nested-update" ? nestedCommits + 1 : 0;
    maxNestedCommits = Math.max(maxNestedCommits, nestedCommits);
  };
  const timeline = (entries: Entry[]) => (
    <Profiler id="timeline" onRender={onRender}>
      <MessagesTimeline {...props} timelineEntries={entries} />
    </Profiler>
  );
  const container = document.createElement("div");
  container.style.cssText = "height: 2560px; width: 900px; display: flex; flex-direction: column;";
  await using screen = await render(timeline([list, tall]), { container });
  await vi.waitFor(() =>
    expect(props.listRef.current?.getState().sizeAtIndex(0)).toBeGreaterThan(1_000),
  );
  const viewport = props.listRef.current!.getScrollableNode()!;
  await act(() => {
    viewport.scrollTop = 0;
    viewport.dispatchEvent(new Event("scroll"));
  });
  await screen.rerender(timeline([list, tall, ...replies]));
  await act(() => {
    viewport.scrollTop = viewport.scrollHeight;
    viewport.dispatchEvent(new Event("scroll"));
  });
  await vi.waitFor(() => expect(container.textContent).toContain("Done 579."));
  expect(maxNestedCommits).toBeLessThan(20);
});
