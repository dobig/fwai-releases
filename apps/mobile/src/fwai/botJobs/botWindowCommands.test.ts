import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mSource } from "gt-react-native";
import { expect, it } from "vite-plus/test";

import { botWindowCopyTarget, withoutCodeInBotWindow } from "./botWindowCommands";

it("leads nowhere near code from the Bot's window, whatever is linked to it", () => {
  const thread = {
    threadRef: {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("personal-agent-1"),
    },
    title: "fwai Bot",
    pullRequests: [],
    linkedPullRequestUrl: "https://github.com/shop/web/pull/7",
  };
  const copied = (isWindow: boolean) =>
    JSON.stringify(botWindowCopyTarget(thread, mSource, isWindow));
  expect(copied(false)).toContain("pull/7");
  expect(copied(true)).not.toContain("pull/7");
  const commands = [
    ["agents", "Agents", []],
    ["terminal", "Open terminal", []],
    ["review", "Review changes", []],
    ["copyThreadReference", "Copy PR link or thread", []],
  ] as const;
  const titles = { copyThreadReference: "Copy thread", agents: "Jobs" };
  expect(withoutCodeInBotWindow(commands, titles).map(([, title]) => title)).toEqual([
    "Jobs",
    "Copy thread",
  ]);
});
