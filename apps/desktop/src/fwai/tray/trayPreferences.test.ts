import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { DEFAULT_FWAI_TRAY_PREFERENCES } from "./trayDecision.ts";
import { readTrayPreferences, writeTrayPreferences } from "./trayPreferences.ts";

describe("tray preferences", () => {
  it.effect("default when missing or unreadable, and round-trip when written", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const filePath = `${directory}/nested/fwai-tray.json`;
      expect(yield* readTrayPreferences(filePath)).toEqual(DEFAULT_FWAI_TRAY_PREFERENCES);

      const saved = { quitOnWindowClose: true, closeNoticeShown: true };
      yield* writeTrayPreferences(filePath, saved);
      expect(yield* readTrayPreferences(filePath)).toEqual(saved);

      yield* fileSystem.writeFileString(filePath, "{not json");
      expect(yield* readTrayPreferences(filePath)).toEqual(DEFAULT_FWAI_TRAY_PREFERENCES);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
