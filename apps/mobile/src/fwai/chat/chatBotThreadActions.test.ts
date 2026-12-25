import { describe, expect, it } from "vite-plus/test";

import { chatBotBarItems, parseChatBotBarAction } from "./chatBotThreadActions";

describe("the group AI thread bar's menu", () => {
  it("lists one binding flat and several as a section per group", () => {
    expect(chatBotBarItems([{ id: "b1", status: "active" }], ["Launch"], true)).toEqual([
      { id: "open:b1", title: "Launch" },
      { id: "pause:b1", title: "Pause" },
      { id: "unbind:b1", title: "Unbind", destructive: true },
    ]);
    const groups = chatBotBarItems(
      [
        { id: "b1", status: "active" },
        { id: "b4", status: "paused" },
      ],
      ["Launch", "Ops"],
      false,
    );
    expect(groups.map(({ id, title, subtitle }) => ({ id, title, subtitle }))).toEqual([
      { id: "group:b1", title: "Launch", subtitle: undefined },
      { id: "group:b4", title: "Ops", subtitle: "Paused" },
    ]);
    expect(groups[1]!.subactions).toEqual([
      { id: "open:b4", title: "Open group" },
      { id: "resume:b4", title: "Resume" },
    ]);
  });

  it("reads the action and binding back from a menu id", () => {
    expect(parseChatBotBarAction("resume:b4")).toEqual({ action: "resume", botId: "b4" });
    expect(parseChatBotBarAction("group:b4")).toBeNull();
    expect(parseChatBotBarAction("unbind")).toBeNull();
  });
});
