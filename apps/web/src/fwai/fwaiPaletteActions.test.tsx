import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFwaiPaletteActions,
  type FwaiPaletteAccess,
  removeFwaiHiddenPaletteActions,
} from "./fwaiPaletteActions";

// GT's testing entry renders the English source with no provider and no React.
const { m } = await import("gt-react/testing");

const thread = {
  environmentId: EnvironmentId.make("env-1"),
  id: ThreadId.make("thread-1"),
  lineage: { relationshipToParent: null },
} as unknown as Parameters<typeof buildFwaiPaletteActions>[0]["activeThread"];

const allowed: FwaiPaletteAccess = {
  canShareWithOrganization: true,
  canAskPersonalAgent: true,
  isShared: false,
  canOpenPersonalAgent: true,
  canLink: true,
  professionalMode: true,
  canOpenMessages: false,
};

const values = (
  activeThread: Parameters<typeof buildFwaiPaletteActions>[0]["activeThread"],
  access: Partial<FwaiPaletteAccess> = {},
) => {
  const actions = buildFwaiPaletteActions({
    activeThread,
    access: { ...allowed, ...access },
    m,
    navigate: (() => Promise.resolve()) as never,
  });
  return {
    sharing: actions.sharing.map((item) => item.value),
    links: actions.links.map((item) => item.value),
    personalAgent: actions.personalAgent.map((item) => item.value),
  };
};

describe("buildFwaiPaletteActions", () => {
  it("lists open and search messages only while messages and group chats are on", () => {
    expect(values(null).personalAgent).toEqual(["action:personal-agent"]);
    expect(values(null, { canOpenMessages: true }).personalAgent).toEqual([
      "action:personal-agent",
      "action:open-messages",
      "action:search-messages",
      "action:add-contact",
    ]);
  });

  it("lists share, team, ask, link and personal agent when everything is allowed", () => {
    expect(values(thread)).toEqual({
      sharing: [
        "action:share-thread-with-organization",
        "action:toggle-team-panel",
        "action:ask-colleague-agent",
      ],
      links: ["action:link-threads"],
      personalAgent: ["action:personal-agent"],
    });
  });

  it("hides /ask inside a shared environment and without the permission", () => {
    expect(values(thread, { isShared: true }).sharing).not.toContain("action:ask-colleague-agent");
    expect(values(thread, { canAskPersonalAgent: false }).sharing).not.toContain(
      "action:ask-colleague-agent",
    );
  });

  it.each([
    [true, "Open personal agent"],
    [false, "Open personal assistant"],
  ])("names the agent as the mode does (professional: %s)", (professionalMode, title) => {
    const { personalAgent } = buildFwaiPaletteActions({
      activeThread: null,
      access: { ...allowed, professionalMode },
      m,
      navigate: (() => Promise.resolve()) as never,
    });
    expect(personalAgent[0]?.title).toBe(title);
  });

  it("does not offer linking for subagent threads", () => {
    const subagent = { ...thread!, lineage: { relationshipToParent: "subagent" } } as typeof thread;
    expect(values(subagent).links).toEqual([]);
    expect(values(thread, { canLink: false }).links).toEqual([]);
  });

  it("offers only the personal agent without an active thread", () => {
    expect(values(null)).toEqual({
      sharing: [],
      links: [],
      personalAgent: ["action:personal-agent"],
    });
    expect(values(null, { canOpenPersonalAgent: false }).personalAgent).toEqual([]);
  });
});

describe("removeFwaiHiddenPaletteActions", () => {
  it("drops Use in another app while Connect MCP access is off", () => {
    const items = [{ value: "action:a" }, { value: "action:use-in-another-app" }];
    removeFwaiHiddenPaletteActions(items, true, false);
    expect(items).toEqual([{ value: "action:a" }]);
    const kept = [{ value: "action:use-in-another-app" }];
    removeFwaiHiddenPaletteActions(kept, true, true);
    expect(kept).toHaveLength(1);
  });

  it("drops Project settings in general mode only", () => {
    const items = [{ value: "action:a" }, { value: "action:project-settings" }];
    removeFwaiHiddenPaletteActions(items, true);
    expect(items).toHaveLength(2);
    removeFwaiHiddenPaletteActions(items, false);
    expect(items).toEqual([{ value: "action:a" }]);
  });
});
