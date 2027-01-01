// Whom the invite to turn fwai Bot on reaches, and what its button does.
import {
  EnvironmentId,
  type PersonalAgentState,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { ConnectionTransientError } from "../../connection/model.ts";
import { EMPTY_RELAY_PERSONAL_AGENT_STATE } from "../../relay/personalAgent.ts";
import { createFeatureGuideController } from "./featureGuideController.ts";
import { type FeatureGuideMarks, NO_FEATURE_GUIDE_MARKS } from "./featureGuideMarks.ts";
import { FEATURE_GUIDES } from "./featureGuides.ts";
import { isFwaiBotInvitable } from "./fwaiBotInvite.ts";
import {
  type FwaiBotComputer,
  fwaiBotInviteNote,
  turnOnFwaiBot,
  type TurnOnFwaiBotPorts,
} from "./turnOnFwaiBot.ts";

const LAPTOP = EnvironmentId.make("laptop");
const DESKTOP = EnvironmentId.make("desktop");

const OFF = { ...EMPTY_RELAY_PERSONAL_AGENT_STATE, loaded: true, turnedOff: false };
const ON = {
  ...OFF,
  agent: { environmentId: LAPTOP, threadId: "t", enabledAt: "2026-01-01T00:00:00.000Z" } as never,
};
const NEVER_ON = { state: OFF, hadConversation: false, turningOnByItself: false };

describe("who is invited", () => {
  it.each([
    ["off, and never turned off", {}, true],
    ["on", { state: ON }, false],
    ["not loaded yet", { state: EMPTY_RELAY_PERSONAL_AGENT_STATE }, false],
    [
      "could not be read again",
      {
        state: {
          ...OFF,
          error: Option.some(new ConnectionTransientError({ reason: "network", detail: "down" })),
        },
      },
      false,
    ],
    ["turned off by the owner", { state: { ...OFF, turnedOff: true } }, false],
    ["an older relay, which cannot say", { state: { ...OFF, turnedOff: undefined } }, false],
    ["off, with its old conversation still there", { hadConversation: true }, false],
    ["it may still turn on by itself", { turningOnByItself: true }, false],
  ] as const)("%s: %j", (_name, change, invited) => {
    expect(isFwaiBotInvitable({ ...NEVER_ON, ...change })).toBe(invited);
  });
});

/** The app's real guides on one device; `confirm` is what the relay says when asked again. */
function openApp(confirm: () => Promise<boolean> = async () => true) {
  let marks: FeatureGuideMarks = NO_FEATURE_GUIDE_MARKS;
  const guides = createFeatureGuideController({
    guides: FEATURE_GUIDES,
    end: "computer",
    store: {
      read: async () => marks,
      update: async (change) => {
        const next = change(marks);
        marks = next ?? marks;
        return next !== null;
      },
    },
    relay: { list: async () => [], mark: async () => true },
    prepare: async () => {},
    confirm: async ({ id }) => id !== "fwai-bot-invite" || confirm(),
  });
  const look = async (context: { agentOn: boolean; agentInvitable: boolean; agentJobs: "off" }) => {
    guides.setConditions({ account: { id: "alice" }, context, clear: true });
    await guides.check();
    await guides.onScreen();
    const showing = guides.getSnapshot();
    return showing?.shown === true ? showing.guide.id : null;
  };
  return { guides, look };
}
const INVITABLE = { agentOn: false, agentInvitable: true, agentJobs: "off" } as const;
const TURNED_ON = { agentOn: true, agentInvitable: false, agentJobs: "off" } as const;

describe("the invite and fwai Bot's own guide", () => {
  it("maybe later: never again", async () => {
    const { guides, look } = openApp();
    expect(await look(INVITABLE)).toBe("fwai-bot-invite");
    guides.close();
    expect(await look(INVITABLE)).toBeNull();
  });

  it("turned on from it: its own guide follows by itself", async () => {
    const { guides, look } = openApp();
    expect(await look(INVITABLE)).toBe("fwai-bot-invite");
    expect(await look(TURNED_ON)).toBe("fwai-bot-invite");
    guides.close();
    await expect.poll(() => guides.getSnapshot()?.guide.id).toBe("fwai-bot");
  });

  it("does not show, nor count as seen, when it turned on meanwhile", async () => {
    let invitable = false;
    const { look } = openApp(async () => invitable);
    expect(await look(INVITABLE)).toBeNull();
    invitable = true;
    expect(await look(INVITABLE)).toBe("fwai-bot-invite");
  });
});

const provider = (driver: string, change: object = {}) =>
  ({
    instanceId: ProviderInstanceId.make(driver),
    driver,
    enabled: true,
    installed: true,
    models: [{ slug: "small" }, { slug: "usual", isDefault: true }],
    ...change,
  }) as unknown as ServerProvider;
const stateOf = (change: Partial<PersonalAgentState> = {}) =>
  AsyncResult.success({
    enabled: false,
    relayLinked: true,
    providerInstanceId: null,
    modelSelection: null,
    ...change,
  } as PersonalAgentState);
const failure = (error: unknown) => AsyncResult.failure<never, unknown>(Cause.fail(error));
const laptop: FwaiBotComputer = { environmentId: LAPTOP, connected: true, denied: false };
const desktop: FwaiBotComputer = { ...laptop, environmentId: DESKTOP };

async function press(change: Partial<TurnOnFwaiBotPorts> = {}) {
  const enabled: Array<unknown> = [];
  const outcome = await turnOnFwaiBot({
    signedIn: () => true,
    computers: () => [laptop],
    here: () => null,
    providers: () => [provider("cursor"), provider("claudeAgent")],
    refresh: async () => {},
    isOn: () => false,
    getState: async () => stateOf(),
    ...change,
    enable: async (environmentId, model) => {
      enabled.push([environmentId, model.instanceId, model.model]);
      return change.enable?.(environmentId, model) ?? stateOf({ enabled: true });
    },
  });
  return { outcome, enabled };
}

describe("what the invite says of the provider it would use", () => {
  const ready = { status: "ready", auth: { status: "authenticated" } };
  const claude = provider("claudeAgent", ready);
  const codex = provider("codex", ready);
  const signedOut = provider("claudeAgent", { status: "error", auth: { status: "unknown" } });
  const savedCodex = stateOf({ providerInstanceId: ProviderInstanceId.make("codex") });
  it.each([
    ["Claude", {}, false],
    ["Codex alone", { providers: () => [codex] }, true],
    ["Codex, as Claude cannot run", { providers: () => [signedOut, codex] }, true],
    ["Codex, saved for the Bot", { getState: async () => savedCodex }, true],
    ["nothing that runs it", { providers: () => [provider("cursor", ready)] }, false],
    ["a computer to choose first", { computers: () => [laptop, desktop] }, false],
    ["no answer about what is saved", { getState: async () => failure("down") }, false],
  ] as const)("%s", async (_label, change, said) => {
    const note = await fwaiBotInviteNote({
      computers: () => [laptop],
      here: () => null,
      providers: () => [codex, claude],
      getState: async () => stateOf(),
      ...change,
    });
    expect(note !== null).toBe(said);
  });
});

describe("turn on", () => {
  it("turns it on with a provider that may run it and its default model", async () => {
    expect(await press()).toEqual({
      outcome: { _tag: "On" },
      enabled: [[LAPTOP, "claudeAgent", "usual"]],
    });
  });

  it("uses this computer among several", async () => {
    const { enabled } = await press({ computers: () => [laptop, desktop], here: () => DESKTOP });
    expect(enabled).toEqual([[DESKTOP, "claudeAgent", "usual"]]);
  });

  it("does not move one that was turned on elsewhere meanwhile", async () => {
    let on = false;
    const pressed = await press({ refresh: async () => void (on = true), isOn: () => on });
    expect(pressed).toEqual({ outcome: { _tag: "On" }, enabled: [] });
  });

  it.each([
    ["signedOut", { signedIn: () => false }],
    ["noComputer", { computers: () => [] }],
    ["severalComputers", { computers: () => [laptop, desktop] }],
    ["offline", { computers: () => [{ ...laptop, connected: false }] }],
    ["notAllowed", { computers: () => [{ ...laptop, denied: true }] }],
    ["notLinked", { getState: async () => stateOf({ relayLinked: false }) }],
    ["noProvider", { providers: () => [provider("cursor")] }],
    ["noProvider", { providers: () => [provider("codex", { installed: false })] }],
  ] as const)("leads to the set-up, enabling nothing: %s", async (obstacle, change) => {
    expect(await press(change)).toEqual({ outcome: { _tag: "SetUp", obstacle }, enabled: [] });
  });

  it("says why it failed", async () => {
    const error = new Error("no answer");
    expect((await press({ getState: async () => failure(error) })).outcome).toEqual({
      _tag: "Failed",
      error,
    });
    expect((await press({ enable: async () => failure(error) })).outcome).toEqual({
      _tag: "Failed",
      error,
    });
    // Answered, but still off.
    expect((await press({ enable: async () => stateOf() })).outcome).toEqual({
      _tag: "Failed",
      error: null,
    });
  });
});
