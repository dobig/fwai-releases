// oxlint-disable effecttsgo/node-builtin-import -- Asks the OS for the computer's name once, synchronously, when sync starts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

export interface DeviceNameSources {
  readonly platform: NodeJS.Platform;
  readonly hostname: () => string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly run: (command: string, args: ReadonlyArray<string>) => string;
  readonly readFile: (path: string) => string;
}

const attempt = (read: () => string | undefined) => {
  try {
    return read()?.trim() || undefined;
  } catch {
    return undefined;
  }
};

/**
 * The name the user gave this computer (macOS "Computer Name", Linux pretty host name), not the
 * network host name, which DHCP can turn into `Mac.attlocal.net`.
 */
export const computerName = (sources: DeviceNameSources): string => {
  const named =
    sources.platform === "darwin"
      ? attempt(() => sources.run("scutil", ["--get", "ComputerName"]))
      : sources.platform === "win32"
        ? attempt(() => sources.env.COMPUTERNAME)
        : attempt(
            () =>
              /^PRETTY_HOSTNAME=(["']?)(.*)\1\s*$/m.exec(
                sources.readFile("/etc/machine-info"),
              )?.[2],
          );
  return named ?? attempt(() => sources.hostname().split(".")[0]) ?? "";
};

export const systemComputerName = () =>
  computerName({
    // oxlint-disable-next-line t3code/no-global-process-runtime -- the sync runtime is plain Node, outside Effect.
    platform: process.platform,
    hostname: NodeOS.hostname,
    env: process.env,
    run: (command, args) =>
      NodeChildProcess.execFileSync(command, [...args], {
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      }),
    readFile: (path) => NodeFS.readFileSync(path, "utf8"),
  });
