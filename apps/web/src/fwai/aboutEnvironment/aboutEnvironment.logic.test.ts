import { describe, expect, it } from "vite-plus/test";

import { fwaiAboutEnvironment } from "./aboutEnvironment.logic";

describe("fwaiAboutEnvironment", () => {
  it("names dev and staging with the running commit, and prod not at all", () => {
    const commit = "0123456789abcdef0123456789abcdef01234567";
    expect(fwaiAboutEnvironment("dev", commit)).toEqual({ label: "Dev", commit: "0123456" });
    expect(fwaiAboutEnvironment("staging", commit)).toEqual({
      label: "Staging",
      commit: "0123456",
    });
    expect(fwaiAboutEnvironment("prod", commit)).toBeNull();
    expect(fwaiAboutEnvironment("", commit)).toBeNull();
    expect(fwaiAboutEnvironment("qa", commit)).toBeNull();
  });

  it("shows the environment alone when the commit is unknown", () => {
    expect(fwaiAboutEnvironment("dev", "")).toEqual({ label: "Dev", commit: null });
    expect(fwaiAboutEnvironment("staging", null)).toEqual({ label: "Staging", commit: null });
  });
});
