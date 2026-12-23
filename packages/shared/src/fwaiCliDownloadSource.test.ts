import { describe, expect, it } from "@effect/vitest";

import {
  fwaiMirrorCliInstallCommand,
  normalizeFwaiCliMirrorBase,
  parseFwaiCliMirrorBase,
} from "./fwaiCliDownloadSource.ts";

describe("fwai CLI mirror base", () => {
  it("accepts plain http(s) URLs without their trailing slash", () => {
    expect(parseFwaiCliMirrorBase(" https://mirror.example.com/ ")).toBe(
      "https://mirror.example.com",
    );
    expect(parseFwaiCliMirrorBase("http://10.0.0.2:8080/cn/")).toBe("http://10.0.0.2:8080/cn");
  });

  it.each([
    "fwaii.com",
    "ftp://mirror.example.com",
    "https://user:secret@mirror.example.com",
    "https://mirror.example.com/?x=1",
    "https://mirror.example.com/#x",
    "https://mirror.example.com/$(touch pwned)",
    "https://mirror.example.com/a;b",
    "https://mirror.example.com/'a'",
  ])("refuses %s and falls back to fwaii.com", (value) => {
    expect(parseFwaiCliMirrorBase(value)).toBeNull();
    expect(normalizeFwaiCliMirrorBase(value)).toBe("https://fwaii.com");
  });

  it("never puts a refused base into an install command", () => {
    expect(fwaiMirrorCliInstallCommand("claudeAgent", "linux", "https://x.test/$(id)")).toBe(
      "curl -fsSL https://fwaii.com/fwai/cli/claude/install.sh | bash",
    );
  });
});
