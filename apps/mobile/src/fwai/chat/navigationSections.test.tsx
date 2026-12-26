import { RegistryContext } from "@effect/atom-react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fixture = vi.hoisted(() => ({
  chatEnabled: undefined as unknown,
  preferences: undefined as unknown,
}));

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
// A stage with cloud environments; without one (prod for now) Inbox hides.
vi.mock("expo-constants", () => ({
  default: { expoConfig: { extra: { fwai: { cloudUrl: "https://cloud.example.test" } } } },
}));
vi.mock("../../state/chat", async () => {
  const { Atom } = await import("effect/reactivity");
  const enabledAtom = Atom.make(false).pipe(Atom.keepAlive);
  fixture.chatEnabled = enabledAtom;
  return { chat: { enabledAtom } };
});
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const mobilePreferencesAtom = Atom.make(AsyncResult.initial(true)).pipe(Atom.keepAlive);
  fixture.preferences = mobilePreferencesAtom;
  return { mobilePreferencesAtom };
});
vi.mock("../../features/voice-mode/availability", () => ({ voiceModeAvailable: () => true }));
vi.mock("../plugins/pluginState", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    fwaiPluginTabIdsAtom: Atom.make([]),
    useFwaiPluginTabIds: () => [],
    useFwaiPluginTabs: () => [],
  };
});
// No group AI waits for approval: the Inbox shows as the stage's cloud environment says.
vi.mock("../confirmCards/confirmCardsState", async () => {
  const { Atom } = await import("effect/reactivity");
  const { fwaiCloudConfigured } = await import("../fwaiCloud");
  return { fwaiInboxOfferedAtom: Atom.make(() => fwaiCloudConfigured()) };
});
vi.mock("../../features/layout/workspace/WorkspaceTabsContext", () => ({
  useWorkspaceTabsSelector: () => undefined,
}));

const { countNavigationSections } = await import("./chatTab");
const { useEnabledNavigationTabs, useNavigationTabOrder } =
  await import("../../features/layout/workspace/navigation-tabs");
const { fwaiNavigationCustomizable, useListedNavigationTabs, useNavigationSectionCount } =
  await import("./navigationSections");

function Probe() {
  const sections = useNavigationSectionCount();
  const order = useNavigationTabOrder();
  const enabled = useEnabledNavigationTabs();
  const listed = useListedNavigationTabs();
  return (
    <p>
      {JSON.stringify({
        customizable: fwaiNavigationCustomizable(sections),
        order: order[0],
        enabled,
        listed,
      })}
    </p>
  );
}

const roots: Array<() => void> = [];
afterEach(() => {
  for (const unmount of roots.splice(0)) unmount();
});

function render(registry: AtomRegistry.AtomRegistry) {
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() =>
    root.render(
      <RegistryContext value={registry}>
        <Probe />
      </RegistryContext>,
    ),
  );
  roots.push(() => act(() => root.unmount()));
  return () =>
    JSON.parse(container.textContent ?? "{}") as {
      customizable: boolean;
      order: string;
      enabled: string[];
      listed: string[];
    };
}

function setPreferences(
  registry: AtomRegistry.AtomRegistry,
  value: Record<string, unknown>,
  chat: boolean,
) {
  const chatEnabled = fixture.chatEnabled as Atom.Writable<boolean>;
  const preferences = fixture.preferences as Atom.Writable<
    AsyncResult.AsyncResult<Record<string, unknown>>
  >;
  act(() => {
    registry.set(preferences, AsyncResult.success(value));
    registry.set(chatEnabled, chat);
  });
}

describe("navigation sections", () => {
  it("stay customizable whichever of Voice and Messages is on, so hidden tabs can be shown", () => {
    for (const voiceEnabled of [false, true]) {
      for (const chatEnabled of [false, true]) {
        const sections = countNavigationSections({ voiceEnabled, chatEnabled });
        expect(fwaiNavigationCustomizable(sections)).toBe(true);
      }
    }
  });

  it("follows Voice and Messages turned on after the first render", () => {
    const registry = AtomRegistry.make();
    const chatEnabled = fixture.chatEnabled as Atom.Writable<boolean>;
    // Cold start: nothing loaded yet, both off, Pull requests, Issues and Usage hidden by default.
    const read = render(registry);
    expect(read()).toMatchObject({ customizable: true, order: "threads" });
    expect(read().enabled).toEqual(["threads", "inbox"]);
    expect(read().listed).toEqual(["threads", "inbox", "pullRequests", "issues", "usage"]);

    setPreferences(registry, { voiceModeEnabled: true }, true);
    expect(read().enabled).toEqual(["threads", "messages", "inbox", "voice"]);
    expect(read().listed).toEqual([
      "threads",
      "messages",
      "inbox",
      "pullRequests",
      "issues",
      "usage",
      "voice",
    ]);

    act(() => registry.set(chatEnabled, false));
    expect(read().enabled).toEqual(["threads", "inbox", "voice"]);
    expect(read().listed).not.toContain("messages");
  });

  it("follows a saved order, with Inbox after Messages when an older version saved it", () => {
    const registry = AtomRegistry.make();
    setPreferences(
      registry,
      {
        voiceModeEnabled: true,
        navigationTabOrder: ["voice", "messages", "usage", "pullRequests", "issues", "threads"],
      },
      true,
    );
    const read = render(registry);
    expect(read().order).toBe("voice");
    expect(read().enabled).toEqual(["voice", "messages", "inbox", "threads"]);
  });

  it("keeps an older version's hidden tabs hidden, and Pull requests, Issues and Usage too", () => {
    const registry = AtomRegistry.make();
    setPreferences(
      registry,
      { voiceModeEnabled: true, hiddenNavigationTabs: ["voice"], sharedSlotTab: "issues" },
      true,
    );
    const read = render(registry);
    expect(read().enabled).toEqual(["threads", "messages", "inbox"]);
  });

  it("shows the tabs the user showed again, Pull requests and Issues sharing their slot", () => {
    const registry = AtomRegistry.make();
    setPreferences(
      registry,
      {
        voiceModeEnabled: true,
        hiddenNavigationTabs: ["messages"],
        sharedSlotTab: "issues",
        fwaiNavigationTabsVersion: 1,
      },
      true,
    );
    const read = render(registry);
    expect(read().enabled).toEqual(["threads", "inbox", "issues", "usage", "voice"]);
  });

  it("keeps Threads when everything the bar could show is hidden", () => {
    const registry = AtomRegistry.make();
    setPreferences(
      registry,
      { hiddenNavigationTabs: ["threads", "inbox"], fwaiNavigationTabsVersion: 0 },
      false,
    );
    const read = render(registry);
    expect(read().enabled).toEqual(["threads"]);
  });
});
