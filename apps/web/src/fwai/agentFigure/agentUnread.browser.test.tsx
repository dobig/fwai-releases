import { expect, it } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AgentUnreadIcon } from "./AgentUnreadIcon";

const icon = (arriving: number) => <AgentUnreadIcon mood="awake" sign={{ lit: true, arriving }} />;
const reduceMotion = async (value: "reduce" | "") => {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value }],
  });
};

it("moves the icon only while something arrives, for each anew, and never with reduced motion", async () => {
  await using screen = await render(icon(0));
  const moving = () => screen.container.getAnimations({ subtree: true });
  expect(moving()).toEqual([]);
  await screen.rerender(icon(1));
  const first = moving();
  // The hop and two rings, none of which goes on for ever.
  expect(first).toHaveLength(3);
  expect(first.every((motion) => Number(motion.effect?.getComputedTiming().endTime) < 4_000)).toBe(
    true,
  );
  await screen.rerender(icon(2));
  expect(moving()).toHaveLength(3);
  expect(moving().some((motion) => first.includes(motion))).toBe(false);
  await reduceMotion("reduce");
  try {
    await screen.rerender(icon(3));
    expect(moving()).toEqual([]);
    expect(screen.container.querySelector("[data-fwai-agent-unread]")).not.toBeNull();
  } finally {
    await reduceMotion("");
  }
});
