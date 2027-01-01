import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  finishThreadMessageJump,
  pendingThreadMessageJump,
} from "../../features/threads/threadMessageJump";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { attachThreadEnd, entersAtEnd, showInWindow } from "./windowPlace";

let landed: { readonly messageId: MessageId } | null = null;
let leave = () => {};

const botWindow = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("personal-agent-1"),
};
const key = scopedThreadKey(botWindow.environmentId, botWindow.threadId);
const card = MessageId.make("card");
const show = (messageId: MessageId | null) => showInWindow(botWindow, messageId, () => landed);
const pending = () => pendingThreadMessageJump(key);
/** The window comes on screen; returns what scrolls it to its end. */
const enter = () => {
  const toEnd = vi.fn();
  leave = attachThreadEnd(key, toEnd);
  return toEnd;
};

afterEach(() => {
  leave();
  finishThreadMessageJump(key);
  landed = null;
});

describe("a job's place in the Bot's window", () => {
  it("is the card that asked, and stays there once the jump landed", async () => {
    const toEnd = enter();
    show(card);
    expect(pending()).toBe(card);
    finishThreadMessageJump(key);
    landed = { messageId: card };
    await Promise.resolve();
    expect(toEnd).not.toHaveBeenCalled();
  });

  it("is the end where nothing was asked, or what was asked is gone, with no jump to a message", async () => {
    const toEnd = enter();
    show(null);
    expect(toEnd).toHaveBeenCalledTimes(1);
    expect(pending()).toBeNull();
    show(card);
    finishThreadMessageJump(key);
    await Promise.resolve();
    expect(toEnd).toHaveBeenCalledTimes(2);
    expect(pending()).toBeNull();
    // A click for the end calls off a jump that is still on its way.
    show(card);
    show(null);
    await Promise.resolve();
    expect(toEnd).toHaveBeenCalledTimes(3);
    expect(pending()).toBeNull();
  });

  it("is where a window that is about to open starts, once", () => {
    show(null);
    expect(entersAtEnd(key)).toBe(true);
    enter();
    leave();
    expect(entersAtEnd(key)).toBe(false);
  });

  it("moves nothing in a window that was left on the way and is opened again", async () => {
    enter();
    show(card);
    leave();
    finishThreadMessageJump(key);
    await Promise.resolve();
    expect(enter()).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });
});
