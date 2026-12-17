import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { DEFAULT_FWAI_TRAY_PREFERENCES, type FwaiTrayPreferences } from "./trayDecision.ts";

// Our own file next to desktop-settings.json, so upstream's settings document stays untouched.
export const FWAI_TRAY_PREFERENCES_FILE = "fwai-tray.json";

const PreferencesJson = fromLenientJson(
  Schema.Struct({
    quitOnWindowClose: Schema.optionalKey(Schema.Boolean),
    closeNoticeShown: Schema.optionalKey(Schema.Boolean),
  }),
);
const decodePreferences = Schema.decodeEffect(PreferencesJson);
const encodePreferences = Schema.encodeEffect(PreferencesJson);

export const readTrayPreferences = Effect.fn("fwai.tray.readPreferences")(function* (
  filePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.flatMap(decodePreferences),
    Effect.map((parsed): FwaiTrayPreferences => ({
      quitOnWindowClose: parsed.quitOnWindowClose === true,
      closeNoticeShown: parsed.closeNoticeShown === true,
    })),
    Effect.orElseSucceed(() => DEFAULT_FWAI_TRAY_PREFERENCES),
  );
});

export const writeTrayPreferences = Effect.fn("fwai.tray.writePreferences")(function* (
  filePath: string,
  preferences: FwaiTrayPreferences,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const encoded = yield* encodePreferences(preferences);
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  yield* fileSystem.writeFileString(tempPath, `${encoded}\n`);
  yield* fileSystem.rename(tempPath, filePath);
});
