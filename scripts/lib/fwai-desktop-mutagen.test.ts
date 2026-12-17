import { assert, describe, it } from "@effect/vitest";

import { fwaiDesktopMutagenResources } from "./fwai-desktop-mutagen.ts";

describe("fwaiDesktopMutagenResources", () => {
  it("ships nothing unless the experimental build passed a Mutagen directory", () => {
    assert.deepStrictEqual(fwaiDesktopMutagenResources({}), []);
    assert.deepStrictEqual(fwaiDesktopMutagenResources({ T3CODE_FWAI_MUTAGEN_DIR: "" }), []);
  });

  it("copies that directory to Resources/mutagen", () => {
    assert.deepStrictEqual(
      fwaiDesktopMutagenResources({ T3CODE_FWAI_MUTAGEN_DIR: "/tmp/m/mutagen" }),
      [{ from: "/tmp/m/mutagen", to: "mutagen" }],
    );
  });
});
