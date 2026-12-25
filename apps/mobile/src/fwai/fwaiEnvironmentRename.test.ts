import { ENVIRONMENT_NAME_MAX_LENGTH, type ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { environmentRenameState } from "./fwaiEnvironmentRenameState";

const config = (environmentName: boolean | undefined) =>
  ({
    environment: { capabilities: environmentName === undefined ? {} : { environmentName } },
  }) as unknown as Pick<ServerConfig, "environment">;

const ready = {
  connected: true,
  serverConfig: config(true),
  canWriteSettings: true,
  label: "Studio",
  name: "Build box",
  saving: false,
};

describe("environmentRenameState", () => {
  it("saves a changed name on a connected, current environment the session may configure", () => {
    expect(environmentRenameState(ready)).toEqual({ block: null, canSave: true });
    expect(environmentRenameState({ ...ready, name: "" }).canSave).toBe(true);
  });

  it("needs a connection", () => {
    expect(environmentRenameState({ ...ready, connected: false })).toEqual({
      block: "disconnected",
      canSave: false,
    });
    expect(environmentRenameState({ ...ready, serverConfig: null }).block).toBe("disconnected");
  });

  it("needs a server that takes environmentName", () => {
    expect(environmentRenameState({ ...ready, serverConfig: config(undefined) })).toEqual({
      block: "outdated",
      canSave: false,
    });
    expect(environmentRenameState({ ...ready, serverConfig: config(false) }).block).toBe(
      "outdated",
    );
  });

  it("needs the settings write scope", () => {
    expect(environmentRenameState({ ...ready, canWriteSettings: false })).toEqual({
      block: "readOnly",
      canSave: false,
    });
  });

  it("does not save an unchanged, too long or in-flight name", () => {
    expect(environmentRenameState({ ...ready, name: "  Studio " })).toEqual({
      block: null,
      canSave: false,
    });
    expect(
      environmentRenameState({ ...ready, name: "x".repeat(ENVIRONMENT_NAME_MAX_LENGTH + 1) })
        .canSave,
    ).toBe(false);
    expect(
      environmentRenameState({ ...ready, name: "x".repeat(ENVIRONMENT_NAME_MAX_LENGTH) }).canSave,
    ).toBe(true);
    expect(environmentRenameState({ ...ready, saving: true }).canSave).toBe(false);
  });
});
