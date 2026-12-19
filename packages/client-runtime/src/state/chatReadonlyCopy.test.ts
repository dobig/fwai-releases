import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { createOrganizationStore } from "../sharing/organizationDirectory.ts";
import {
  chatFailureText,
  chatFailureTextWithOrganization,
  chatOwnOrganization,
  chatReadonlyText,
} from "./chat.ts";

const organizationState = (allowExternalSharing: boolean | undefined, name = "fwai") =>
  ({
    status: "ready",
    response: {
      organization: {
        id: "org-1",
        name,
        role: "member",
        ...(allowExternalSharing === undefined
          ? {}
          : { allow_external_sharing: allowExternalSharing }),
      },
      projects: [],
    },
  }) as const;

describe("external_not_allowed copy", () => {
  const text = (context: Parameters<typeof chatReadonlyText>[2]) =>
    chatReadonlyText("external_not_allowed", undefined, context);

  it("names the viewer's own organization when it is the one that does not allow it", () => {
    const ownOrganization = chatOwnOrganization(organizationState(false));
    expect(text({ kind: "dm", ownOrganization })).toBe(
      "Your organization fwai does not allow chatting with people outside it. Ask an admin to turn this on.",
    );
    // A group turns read-only for the members of an organization that stopped outside chat.
    expect(text({ kind: "group", ownOrganization })).toBe(
      "Your organization fwai does not allow chatting with people outside it. Ask an admin to turn this on.",
    );
  });

  it("reads a gateway without the switch as not allowed, and leaves out a missing name", () => {
    const ownOrganization = chatOwnOrganization(organizationState(undefined, " "));
    expect(ownOrganization).toEqual({ name: null, allowsExternal: false });
    expect(text({ kind: "dm", ownOrganization })).toBe(
      "Your organization does not allow chatting with people outside it. Ask an admin to turn this on.",
    );
  });

  it("blames the other side of a direct conversation when the viewer's organization allows it", () => {
    const allowing = chatOwnOrganization(organizationState(true));
    expect(text({ kind: "dm", ownOrganization: allowing })).toBe(
      "Their organization does not allow chatting with people outside it.",
    );
    expect(text({ kind: "dm", ownOrganization: chatOwnOrganization({ status: "none" }) })).toBe(
      "Their organization does not allow chatting with people outside it.",
    );
  });

  it("stays general in groups, and while the viewer's organization is unknown", () => {
    const general = "An organization here does not allow messages outside it.";
    expect(
      text({ kind: "group", ownOrganization: chatOwnOrganization(organizationState(true)) }),
    ).toBe(general);
    expect(text({ kind: "dm", ownOrganization: chatOwnOrganization({ status: "loading" }) })).toBe(
      general,
    );
    expect(text(undefined)).toBe(general);
    expect(chatFailureText("external_not_allowed")).toBe(general);
  });

  it("names the organization in a refusal the same way", () => {
    const ownOrganization = chatOwnOrganization(organizationState(false));
    // A refusal before any conversation exists (an invite link) knows no kind.
    expect(chatFailureText("external_not_allowed", undefined, { ownOrganization })).toBe(
      "Your organization fwai does not allow chatting with people outside it. Ask an admin to turn this on.",
    );
    expect(
      chatFailureText("external_not_allowed", undefined, {
        kind: "dm",
        ownOrganization: chatOwnOrganization(organizationState(true)),
      }),
    ).toBe("Their organization does not allow chatting with people outside it.");
  });

  it("reads the organization again before naming it in a refusal just received", async () => {
    const answers = [organizationState(true).response, organizationState(false).response];
    const store = createOrganizationStore(async () => answers.shift()!);
    await store.load();
    // Opening a DM: the switch was turned off after the store first read it.
    await expect(
      chatFailureTextWithOrganization("external_not_allowed", mSource, store, "dm"),
    ).resolves.toBe(
      "Your organization fwai does not allow chatting with people outside it. Ask an admin to turn this on.",
    );
    await expect(
      chatFailureTextWithOrganization("external_not_allowed", mSource, null, "dm"),
    ).resolves.toBe("An organization here does not allow messages outside it.");
  });
});
