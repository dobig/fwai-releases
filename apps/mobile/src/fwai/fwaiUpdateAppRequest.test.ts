import { expect, it } from "vite-plus/test";

import { fwaiUpdateAppRequest } from "./fwaiUpdateAppRequest";

it("reads the update request a prod update carries, and nothing else", () => {
  const manifest = (updateApp: unknown) => ({ extra: { expoClient: {}, fwai: { updateApp } } });
  expect(
    fwaiUpdateAppRequest(
      manifest({ minVersion: "1.0.32", url: "https://apps.apple.com/cn/app/id6839909870" }),
    ),
  ).toEqual({ minVersion: "1.0.32", url: "https://apps.apple.com/cn/app/id6839909870" });
  expect(fwaiUpdateAppRequest({ extra: { expoClient: {} } })).toBeNull();
  expect(fwaiUpdateAppRequest(manifest({ minVersion: "1.0", url: "https://x.test" }))).toBeNull();
  expect(fwaiUpdateAppRequest(manifest({ minVersion: "1.0.32", url: "javascript:x" }))).toBeNull();
  expect(fwaiUpdateAppRequest(null)).toBeNull();
});
