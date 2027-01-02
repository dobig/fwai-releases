import { expect, it } from "vite-plus/test";

import { mayStillTurnOn } from "./fwaiBotInviteState";

it.each([
  ["waiting", false, true],
  ["wasOn", false, true],
  ["never", false, false],
  ["noProvider", false, false],
  ["noProvider", true, true],
] as const)("%s here, elsewhere %s: no invite yet is %s", (progress, elsewhere, waits) => {
  expect(mayStillTurnOn(progress, elsewhere)).toBe(waits);
});
