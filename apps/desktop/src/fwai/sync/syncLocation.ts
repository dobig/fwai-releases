// oxlint-disable effecttsgo/node-builtin-import -- Resolves the bundled Mutagen binary on disk.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * Where cloud sync runs: this main process (`FwaiSync`) or the local fwai server, never both, as
 * they share Mutagen's data. The server syncs on macOS, Linux and Windows, so it is the default
 * there; `T3CODE_FWAI_SYNC_IN_SERVER=1` (or `0`) in the app's environment overrides it.
 */
const FWAI_SYNC_IN_SERVER_ENV = "T3CODE_FWAI_SYNC_IN_SERVER";

/**
 * Overrides the Mutagen CLI; otherwise the packaged `Resources/mutagen/mutagen` (`mutagen.exe` on
 * Windows, with fwai's `ssh.exe` beside it), or `mutagen` on PATH in dev.
 */
export const FWAI_MUTAGEN_PATH_ENV = "T3CODE_FWAI_MUTAGEN_PATH";

export const syncRunsInServer = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean => {
  const value = env[FWAI_SYNC_IN_SERVER_ENV];
  return value === "1"
    ? true
    : value === "0"
      ? false
      : platform === "darwin" || platform === "linux" || platform === "win32";
};

const which = (command: string, env: NodeJS.ProcessEnv) => {
  for (const directory of (env.PATH ?? "").split(NodePath.delimiter)) {
    const candidate = NodePath.join(directory, command);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
};

export const resolveMutagenBinary = (input: {
  readonly platform: NodeJS.Platform;
  readonly override: string | undefined;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | null => {
  if (input.override) return NodeFS.existsSync(input.override) ? input.override : null;
  const name = input.platform === "win32" ? "mutagen.exe" : "mutagen";
  const packaged = NodePath.join(input.resourcesPath, "mutagen", name);
  if (NodeFS.existsSync(packaged)) return packaged;
  // Official builds carry SSPL code, so a release only uses the one we build and bundle.
  return input.isPackaged ? null : which(name, input.env ?? process.env);
};

/**
 * The local server's share of the switch: always set, so a value inherited from the app's own
 * environment never turns sync on in both places.
 */
export const fwaiSyncBackendEnv = (
  app: {
    readonly platform: NodeJS.Platform;
    readonly isPackaged: boolean;
    readonly resourcesPath: string;
  },
  env: NodeJS.ProcessEnv,
): Record<string, string | undefined> => {
  // Not special-cased by platform: turned on where the server cannot sync yet, it says why.
  if (!syncRunsInServer(env, app.platform)) {
    return { [FWAI_SYNC_IN_SERVER_ENV]: "0", [FWAI_MUTAGEN_PATH_ENV]: undefined };
  }
  return {
    [FWAI_SYNC_IN_SERVER_ENV]: "1",
    [FWAI_MUTAGEN_PATH_ENV]:
      resolveMutagenBinary({
        platform: app.platform,
        override: env[FWAI_MUTAGEN_PATH_ENV],
        isPackaged: app.isPackaged,
        resourcesPath: app.resourcesPath,
        env,
      }) ?? undefined,
  };
};
