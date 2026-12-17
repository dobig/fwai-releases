// oxlint-disable-next-line effecttsgo/node-builtin-import -- one short D-Bus query through the system's own CLI
import * as NodeChildProcess from "node:child_process";

import { type FwaiTraySupport, parseNameHasOwner } from "./trayDecision.ts";

const WATCHER = "org.kde.StatusNotifierWatcher";
const QUERIES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  [
    "gdbus",
    [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.DBus",
      "--object-path",
      "/org/freedesktop/DBus",
      "--method",
      "org.freedesktop.DBus.NameHasOwner",
      WATCHER,
    ],
  ],
  [
    "dbus-send",
    [
      "--session",
      "--print-reply",
      "--dest=org.freedesktop.DBus",
      "/org/freedesktop/DBus",
      "org.freedesktop.DBus.NameHasOwner",
      `string:${WATCHER}`,
    ],
  ],
];

const run = (command: string, args: ReadonlyArray<string>) =>
  new Promise<string | null>((resolve) => {
    NodeChildProcess.execFile(command, [...args], { timeout: 1_500 }, (error, stdout) => {
      resolve(error ? null : String(stdout));
    });
  });

/**
 * Electron shows a Linux tray icon through a StatusNotifier host (KDE, GNOME with the AppIndicator
 * extension, most other panels). Without a watcher on the session bus the icon never appears.
 * Without `gdbus` or `dbus-send`, or without a session bus, the answer is `unknown`.
 */
export async function detectLinuxTraySupport(): Promise<FwaiTraySupport> {
  for (const [command, args] of QUERIES) {
    const output = await run(command, args);
    if (output === null) continue;
    const owned = parseNameHasOwner(output);
    if (owned !== null) return owned ? "available" : "unavailable";
  }
  return "unknown";
}
