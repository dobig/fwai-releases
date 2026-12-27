import { describe, expect, it } from "vite-plus/test";

import { cliReleaseChannelOf, crossesReleaseTrack } from "./cliRelease.ts";

import {
  FWAI_DESKTOP_SCHEMES,
  fwaiDesktopIdentity,
  type FwaiStage,
  parseFwaiStage,
} from "./fwaiDesktopIdentity.ts";

describe("fwai desktop identity", () => {
  it("treats an unset or empty stage as prod so unstaged builds keep today's names", () => {
    expect(parseFwaiStage(undefined)).toBe("prod");
    expect(parseFwaiStage("  ")).toBe("prod");
    expect(parseFwaiStage("prod")).toBe("prod");
    expect(parseFwaiStage(" staging ")).toBe("staging");
    expect(parseFwaiStage("dev")).toBe("dev");
    expect(() => parseFwaiStage("Staging")).toThrow(/T3CODE_FWAI_STAGE/u);
  });

  it("refuses a stage it does not know instead of falling back to prod's", () => {
    expect(() => fwaiDesktopIdentity("qa" as FwaiStage)).toThrow(/No desktop identity/u);
  });

  it("keeps prod's installed names", () => {
    const prod = fwaiDesktopIdentity("prod");
    expect(prod.appId).toBe("com.fwaii.code");
    expect(prod.productName).toBeUndefined();
    expect(prod.scheme).toBe("fwai");
    expect(prod.packagedSchemes).toEqual(["fwai", "fwai-dev"]);
    expect(prod.homeDirName).toBe(".fwai");
    expect(prod.userDataDirName).toBe("fwai");
    expect(prod.commandName).toBe("fwai");
    expect(prod.linuxDesktopEntryName).toBe("com.fwaii.Code.desktop");
  });

  it("gives staging a name of its own everywhere prod has one", () => {
    const prod = fwaiDesktopIdentity("prod");
    const staging = fwaiDesktopIdentity("staging");
    expect(staging).toEqual({
      stage: "staging",
      appId: "com.fwaii.code.staging",
      productName: "fwai Staging",
      stageLabel: "Staging",
      scheme: "fwai-staging",
      packagedSchemes: ["fwai-staging"],
      homeDirName: ".fwai-staging",
      userDataDirName: "fwai-staging",
      commandName: "fwai-staging",
      linuxDesktopEntryName: "com.fwaii.Code.Staging.desktop",
    });
    for (const key of [
      "appId",
      "scheme",
      "homeDirName",
      "userDataDirName",
      "commandName",
      "linuxDesktopEntryName",
    ] as const) {
      expect(staging[key]).not.toBe(prod[key]);
    }
    expect(staging.packagedSchemes.some((scheme) => prod.packagedSchemes.includes(scheme))).toBe(
      false,
    );
  });

  it("gives dev its own names, apart from the local dev build's fwai-dev", () => {
    const dev = fwaiDesktopIdentity("dev");
    expect(dev).toEqual({
      stage: "dev",
      appId: "com.fwaii.code.devstage",
      productName: "fwai Dev",
      stageLabel: "Dev",
      scheme: "fwai-devstage",
      packagedSchemes: ["fwai-devstage"],
      homeDirName: ".fwai-devstage",
      userDataDirName: "fwai-devstage",
      commandName: "fwai-devstage",
      linuxDesktopEntryName: "com.fwaii.Code.Devstage.desktop",
    });
    expect(FWAI_DESKTOP_SCHEMES).toEqual(["fwai", "fwai-staging", "fwai-devstage"]);
  });

  it("shares no installed name between prod, staging and dev", () => {
    const identities = (["prod", "staging", "dev"] as const).map(fwaiDesktopIdentity);
    for (const key of [
      "appId",
      "productName",
      "scheme",
      "homeDirName",
      "userDataDirName",
      "commandName",
      "linuxDesktopEntryName",
    ] as const) {
      expect(new Set(identities.map((identity) => identity[key])).size, key).toBe(3);
    }
    const schemes = identities.flatMap((identity) => identity.packagedSchemes);
    expect(new Set(schemes).size).toBe(schemes.length);
    // fwai-dev is the local dev build's: only prod's installer registers it, as before.
    expect(identities.filter((identity) => identity.packagedSchemes.includes("fwai-dev"))).toEqual([
      identities[0],
    ]);
  });

  it("reads a dev build's version as a preview: no update track, no CLI update offer", () => {
    expect(cliReleaseChannelOf("1.0.35-dev.20261226.4")).toBe("preview");
    expect(crossesReleaseTrack("1.0.35-dev.20261226.4", "1.0.35")).toBe(false);
    expect(cliReleaseChannelOf("1.0.35")).toBe("stable");
  });
});
