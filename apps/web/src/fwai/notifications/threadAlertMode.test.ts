import { expect, it } from "vite-plus/test";

import { threadAlertMode } from "./threadAlertMode";

it("keeps finished turns quiet only when a thread needs you", () => {
  const mode = "notifications-and-sound";
  expect(
    threadAlertMode({ notificationMode: mode, notificationsOnlyWhenNeeded: true }, "completion"),
  ).toBe("off");
  // Approvals, questions and failures all alert as "input".
  expect(
    threadAlertMode({ notificationMode: mode, notificationsOnlyWhenNeeded: true }, "input"),
  ).toBe(mode);
  expect(
    threadAlertMode({ notificationMode: mode, notificationsOnlyWhenNeeded: false }, "completion"),
  ).toBe(mode);
  expect(
    threadAlertMode({ notificationMode: "sound", notificationsOnlyWhenNeeded: false }, "input"),
  ).toBe("sound");
});
