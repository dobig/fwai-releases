// fwai: each provider instance's answer to "can `generateUntrustedText` run here now". Claude and
// Antigravity can (Antigravity only while its global hooks and MCP config are empty), Codex from
// 0.179 with a sign-in a private CODEX_HOME can use; every other driver leaves it unset (false).
import type { CodexSettings, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isAntigravityTextGenerationAvailable } from "../AntigravityTextGeneration.ts";
import { codexSupportsUntrustedText } from "./untrustedCodex.ts";

export const claudeUntrustedSupport = Effect.succeed(true);

export const codexUntrustedSupport = Effect.fn("UntrustedSupport.codex")(function* (
  snapshot: Effect.Effect<Pick<ServerProvider, "version" | "installedVersion">>,
  config: Pick<CodexSettings, "homePath">,
  environment: NodeJS.ProcessEnv,
) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  return codexSupportsUntrustedText({ snapshot, config, environment }).pipe(
    Effect.provide(services),
    Effect.orElseSucceed(() => false),
  );
});

export const antigravityUntrustedSupport = (
  profileDirectory: string,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) =>
  isAntigravityTextGenerationAvailable(profileDirectory).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.orElseSucceed(() => false),
  );
