import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveChatCanvasModel } from "../components/chat/canvasStore";

const threadRef = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
};
const source = { width: 1280, height: 800 };

describe("Comfortable chat beside an inline details card", () => {
  it.each([
    ["default", { key: "preview", width: null, position: null, source }],
    ["dragged", { key: "preview", width: null, position: { x: 700, y: 300 }, source }],
    ["480px wide", { key: "preview", width: 480, position: null, source }],
  ] as const)("moves beside a %s mini player instead of under it", (_name, preview) => {
    const { layout, detailsCardMode } = resolveChatCanvasModel({
      measurements: {
        width: 1600,
        height: 900,
        padding: 48,
        maxChatWidth: 0.85 * 1600,
        maxHtmlPreviewWidth: 0.85 * 1600,
        minChatWidth: 640,
        detailsCardWidth: 280,
        composerHeight: 140,
        timelineGutter: 0,
        findBar: null,
      },
      detailsCardMeasurement: { threadRef, width: 280, fullContentHeight: 400 },
      threadRef,
      preview,
      detailsCardInlineOpen: true,
    });
    expect(detailsCardMode).toBe("inline");
    expect(layout.overlapsChat).toBe(false);
    expect(layout.chat.left + layout.chat.width).toBeLessThanOrEqual(layout.frame!.x - 12);
  });
});
