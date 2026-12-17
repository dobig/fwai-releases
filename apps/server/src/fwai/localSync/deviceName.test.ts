import { describe, expect, it } from "vite-plus/test";

import { deviceLabel } from "./conflictResolver.ts";
import { computerName, type DeviceNameSources } from "./deviceName.ts";

const sources = (overrides: Partial<DeviceNameSources>): DeviceNameSources => ({
  platform: "darwin",
  hostname: () => "Mac.attlocal.net",
  env: {},
  run: () => {
    throw new Error("not available");
  },
  readFile: () => {
    throw new Error("missing");
  },
  ...overrides,
});

describe("computerName", () => {
  it("uses the macOS computer name, not the network host name", () => {
    const name = computerName(
      sources({
        run: (command, args) => {
          expect([command, ...args]).toEqual(["scutil", "--get", "ComputerName"]);
          return "Zoe’s MacBook Pro\n";
        },
      }),
    );
    expect(name).toBe("Zoe’s MacBook Pro");
    expect(deviceLabel(name)).toBe("Zoe-s-MacBook-Pro");
  });

  it("falls back to the host name without its network domain", () => {
    expect(deviceLabel(computerName(sources({})))).toBe("Mac");
    expect(computerName(sources({ run: () => "  \n" }))).toBe("Mac");
  });

  it("reads Windows' COMPUTERNAME and Linux's pretty host name", () => {
    expect(computerName(sources({ platform: "win32", env: { COMPUTERNAME: "DESKTOP-42" } }))).toBe(
      "DESKTOP-42",
    );
    expect(
      computerName(
        sources({
          platform: "linux",
          hostname: () => "box.lan",
          readFile: () => 'CHASSIS=laptop\nPRETTY_HOSTNAME="Zoe\'s Laptop"\n',
        }),
      ),
    ).toBe("Zoe's Laptop");
    expect(computerName(sources({ platform: "linux", hostname: () => "box.lan" }))).toBe("box");
  });
});

describe("deviceLabel", () => {
  it("keeps letters of any script and makes the rest file-safe", () => {
    expect(deviceLabel("张三的 MacBook Pro")).toBe("张三的-MacBook-Pro");
    expect(deviceLabel("a/b:c*d?")).toBe("a-b-c-d");
    expect(deviceLabel("")).toBe("device");
    expect(deviceLabel(`${"x".repeat(39)} y`)).toBe("x".repeat(39));
  });
});
