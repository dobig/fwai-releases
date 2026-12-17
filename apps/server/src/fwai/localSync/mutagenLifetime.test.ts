// oxlint-disable effecttsgo/node-builtin-import -- A stand-in `mutagen` script on disk plays the daemon.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { fwaiHoldForServerLifetime } from "../../process/windowsJob.ts";
import { makeMutagenEngine, startMutagenDaemon } from "./mutagenEngine.ts";
import { syncPlatformFor } from "./platform.ts";

const FAKE_MUTAGEN = `#!${process.execPath}
const args = process.argv.slice(2).join(" ");
if (args === "daemon run" || args.startsWith("sync monitor")) setInterval(() => {}, 1000);
else if (args.startsWith("sync list")) process.stdout.write("0");
`;

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const fakeMutagen = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fwai-mutagen-lifetime-"));
  dirs.push(dir);
  const binary = NodePath.join(dir, "mutagen");
  NodeFS.writeFileSync(binary, FAKE_MUTAGEN, { mode: 0o755 });
  return { dir, binary };
};

describe("Mutagen's lifetime", () => {
  it("is tied to the server only on Windows", () => {
    const platforms = (["win32", "darwin", "linux"] as const).map((platform) => {
      const resolved = syncPlatformFor({ platform, env: {}, kernelRelease: "6.8.0" });
      if (!resolved.supported) throw new Error(`${platform} should sync`);
      return resolved.sync.holdForServerLifetime;
    });
    expect(platforms).toEqual([fwaiHoldForServerLifetime, undefined, undefined]);
  });

  // The stand-in daemon is a shebang script, which Windows cannot run by name.
  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "holds the daemon and each monitor by the PID they run as",
    async () => {
      const { dir, binary } = fakeMutagen();
      const held: Array<number> = [];
      const cli = {
        binary,
        env: process.env,
        holdForServerLifetime: (pid: number) => held.push(pid),
      };
      const daemon = await startMutagenDaemon({ cli, logPath: NodePath.join(dir, "daemon.log") });
      expect(held).toEqual([daemon.pid]);

      const stopMonitor = makeMutagenEngine(cli, "test").monitor(
        "binding",
        () => undefined,
        () => undefined,
      );
      stopMonitor();
      await daemon.stop();
      expect(held).toHaveLength(2);
      expect(held[1]).not.toBe(daemon.pid);
    },
  );
});
