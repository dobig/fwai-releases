import { FWAI_PERMISSIONS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { FWAI_PERMISSION_DESCRIPTIONS } from "./fwaiPermissionsCopy.ts";

describe("FWAI_PERMISSION_DESCRIPTIONS", () => {
  it("says in English what the catalog says", () => {
    expect(FWAI_PERMISSION_DESCRIPTIONS).toEqual(
      Object.fromEntries(
        Object.entries(FWAI_PERMISSIONS).map(([id, spec]) => [id, spec.description]),
      ),
    );
  });
});
