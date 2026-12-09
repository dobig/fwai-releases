// fwai-brand-ignore-file: the cases spell upstream's names on purpose.
import { describe, expect, it } from "vite-plus/test";

import { fwaiBrandCopy } from "./fwai-brand-copy.ts";

const identity = { identity: true } as const;

describe("fwaiBrandCopy", () => {
  it("renames the product in copy everywhere", () => {
    expect(fwaiBrandCopy("Restart T3 Code. Sign in to T3 Connect or T3 Account.")).toBe(
      "Restart fwai. Sign in to fwai Connect or fwai Account.",
    );
    expect(fwaiBrandCopy("T3 Chat")).toBe("Classic");
  });

  it("points upstream's installers at fwai's", () => {
    expect(fwaiBrandCopy("curl -fsSL https://t3.codes/install.sh | sh")).toBe(
      "curl -fsSL https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.sh | sh",
    );
    expect(fwaiBrandCopy("irm https://t3.codes/install.ps1 | iex")).toBe(
      "irm https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.ps1 | iex",
    );
  });

  it("leaves identity names alone without the identity rules", () => {
    for (const text of ["t3 connect", "~/.t3", "t3code://x", "a T3 thread"]) {
      expect(fwaiBrandCopy(text)).toBe(text);
    }
  });

  it("renames the command, data directory, scheme and ids with the identity rules", () => {
    expect(fwaiBrandCopy("Run `t3 connect`, then `t3 service restart`.", identity)).toBe(
      "Run `fwai connect`, then `fwai service restart`.",
    );
    expect(fwaiBrandCopy("$HOME/.t3/wsl-runtime", identity)).toBe("$HOME/.fwai/wsl-runtime");
    expect(fwaiBrandCopy("C:\\\\Users\\\\me\\\\.t3\\\\userdata", identity)).toBe(
      "C:\\\\Users\\\\me\\\\.fwai\\\\userdata",
    );
    expect(fwaiBrandCopy("t3@1.2.3", identity)).toBe("fwai@1.2.3");
    expect(fwaiBrandCopy("t3-", identity)).toBe("fwai-");
    expect(fwaiBrandCopy("bin/t3", identity)).toBe("bin/fwai");
    expect(fwaiBrandCopy("t3.exe", identity)).toBe("fwai.exe");
    expect(fwaiBrandCopy("t3code-dev://pair", identity)).toBe("fwai-dev://pair");
    expect(fwaiBrandCopy("com.t3tools.t3code.dev", identity)).toBe("com.fwaii.code.dev");
    expect(fwaiBrandCopy("com.t3tools.T3Code.desktop", identity)).toBe("com.fwaii.Code.desktop");
    expect(fwaiBrandCopy("T3's browser in a T3 thread", identity)).toBe(
      "fwai's browser in a fwai thread",
    );
    expect(fwaiBrandCopy("pingdotgg/t3code", identity)).toBe("dobig/fwai-releases");
  });

  it("points the custom frontend picker at fwai's guide and license", () => {
    expect(fwaiBrandCopy("https://t3.codes/docs/custom-frontends")).toBe(
      "https://github.com/dobig/fwai-releases/blob/prod/docs/user/custom-frontends.md",
    );
    expect(fwaiBrandCopy("https://t3.codes/terms-of-service#liability")).toBe(
      "https://github.com/dobig/fwai-releases/blob/prod/LICENSE",
    );
    expect(fwaiBrandCopy("Use at your own risk. T3 Tools’ liability is limited.")).toBe(
      "Use at your own risk. fwai’s liability is limited.",
    );
  });

  it("never touches ids that keep upstream's spelling", () => {
    for (const text of [
      "@t3tools/shared",
      "T3CODE_HOME",
      "T3_SSH_AUTH_SECRET",
      "t3_thread_read",
      "t3-chat",
      "t3-code",
      "t3code:theme",
      "t3/cloud/ConnectReachability",
      "refs/t3/checkpoints/1",
      "/.well-known/t3/environment",
      "[T3.Env]::SendMessageTimeout",
      "T3CodeDev.app",
      "npm uninstall -g t3",
      "new-t3",
    ]) {
      expect(fwaiBrandCopy(text, identity)).toBe(text);
    }
  });
});
