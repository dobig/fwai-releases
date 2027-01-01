import { type OrchestrationV2TurnItem, ScheduledTaskId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { hiddenInBotWindow, jobsGoLive } from "./jobsLive.ts";

const WINDOW = "personal-agent-00000000-0000-4000-8000-000000000001";
const message = (more: object) =>
  ({ type: "user_message", text: "look", createdBy: "user", ...more }) as OrchestrationV2TurnItem;
const PROMPT = message({ scheduledTaskId: ScheduledTaskId.make("morning") });

it("find in the Bot's window passes over what no person wrote there, and elsewhere over nothing", () => {
  expect(hiddenInBotWindow(WINDOW, PROMPT)).toBe(false);
  const off = jobsGoLive();
  expect(hiddenInBotWindow(WINDOW, PROMPT)).toBe(true);
  expect(hiddenInBotWindow(WINDOW, message({ createdBy: "agent" }))).toBe(true);
  expect(hiddenInBotWindow(WINDOW, message({}))).toBe(false);
  expect(hiddenInBotWindow("plain", PROMPT)).toBe(false);
  off();
});
