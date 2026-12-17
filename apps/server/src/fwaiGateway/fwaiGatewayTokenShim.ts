import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

const SHIM_DIR = "fwai-gateway";
const SHIM_NAME = "fwai-gateway-token.cmd";

// Inside a batch file `%` starts a variable reference; double it to keep it literal.
const quoteBatch = (value: string) => `"${value.replaceAll('"', '""').replaceAll("%", "%%")}"`;

/** cmd.exe cannot parse `VAR=1 command`, so on Windows the env assignment lives in a batch file. */
const fwaiGatewayTokenShimSource = (command: string, args: ReadonlyArray<string>) =>
  [
    "@echo off",
    "setlocal EnableExtensions DisableDelayedExpansion",
    'set "ELECTRON_RUN_AS_NODE=1"',
    [command, ...args].map(quoteBatch).join(" "),
    "",
  ].join("\r\n");

/**
 * Writes the Windows key-helper shim under the server's state dir and returns its path. Rewrites
 * only when the content changed, through a rename so a helper running meanwhile never reads a
 * half-written file.
 */
export const ensureFwaiGatewayTokenShim = Effect.fn("FwaiGatewayTokenShim.ensure")(function* (
  command: string,
  args: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const dir = path.join(stateDir, SHIM_DIR);
  const shimPath = path.join(dir, SHIM_NAME);
  const source = fwaiGatewayTokenShimSource(command, args);
  const current = yield* fs.readFileString(shimPath).pipe(Effect.orElseSucceed(() => ""));
  if (current === source) return shimPath;
  yield* fs.makeDirectory(dir, { recursive: true });
  const temporary = `${shimPath}.${process.pid}.tmp`;
  yield* fs.writeFileString(temporary, source);
  yield* fs.rename(temporary, shimPath);
  return shimPath;
});
