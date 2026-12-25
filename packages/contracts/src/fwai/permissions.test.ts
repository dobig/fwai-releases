import { describe, expect, it } from "vite-plus/test";

import {
  FWAI_PERMISSION_DOMAINS,
  FWAI_PERMISSION_IDS,
  type FwaiPermissionId,
  fwaiPermissionDomain,
  fwaiPermissionSpec as spec,
} from "./permissions.ts";

const where = (matches: (id: FwaiPermissionId) => boolean) =>
  FWAI_PERMISSION_IDS.filter(matches).toSorted();

describe("the permission catalog", () => {
  it("names each permission domain.resource.action in a known domain", () => {
    for (const id of FWAI_PERMISSION_IDS) {
      expect(id, id).toMatch(/^[a-z]+(\.[a-zA-Z]+)+$/);
      expect(FWAI_PERMISSION_DOMAINS, id).toContain(fwaiPermissionDomain(id));
    }
  });

  it("never lets a bot hold the owner's account or client", () => {
    for (const id of FWAI_PERMISSION_IDS) {
      const domain = fwaiPermissionDomain(id);
      if (domain === "account" || domain === "client") {
        expect(spec(id).bot, id).toBe("never");
      }
    }
  });

  it("never lets a bot hold what persists, issues an identity or cuts itself off", () => {
    for (const id of FWAI_PERMISSION_IDS) {
      const { persistent, identity, selfCutoff, bot } = spec(id);
      if (persistent || identity || selfCutoff) expect(bot, id).toBe("never");
    }
  });

  it("puts only what a bot may hold in the standard preset", () => {
    for (const id of FWAI_PERMISSION_IDS) {
      const { standard, bot } = spec(id);
      if (standard) expect(bot, id).not.toBe("never");
      if (bot === "always") expect(standard, id).toBe(true);
    }
    expect(where((id) => spec(id).bot === "always")).toEqual(["chat.messages.read"]);
    expect(where((id) => spec(id).native === true && spec(id).standard === true)).toEqual([]);
  });

  it("marks the sensitive reads", () => {
    expect(where((id) => spec(id).sensitiveRead === true)).toEqual([
      "account.chat.read",
      "fwai.agentSessions.read",
      "fwai.credentials.read",
      "fwai.groupAi.read",
      "fwai.plugins.data.read",
      "fwai.vault.read",
    ]);
    expect(where((id) => spec(id).sensitiveAtScopeAll === true)).toEqual(["fwai.threads.read"]);
  });
});
