import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, type ResolvedKeybindingsConfig, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { Atom } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { createOpenFolderFlow } from "./generalModePalette";
import { newChatComputer } from "./newChatComputer";
import { generalModeKeybindings } from "./professionalModeAtom";

afterEach(__resetClientSettingsPersistenceForTests);

describe("generalModeKeybindings", () => {
  it("drops the shortcuts to hidden controls while professional mode is off", () => {
    const all = [
      { command: "terminal.toggle" },
      { command: "chat.new" },
    ] as unknown as ResolvedKeybindingsConfig;
    const shown = generalModeKeybindings(Atom.make(all));
    const setMode = (fwaiProfessionalMode: boolean) =>
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode });

    setMode(false);
    expect(appAtomRegistry.get(shown).map((binding) => binding.command)).toEqual(["chat.new"]);
    setMode(true);
    expect(appAtomRegistry.get(shown)).toEqual(all);
  });
});

describe("terminals left open in professional mode", () => {
  const ref = scopeThreadRef(EnvironmentId.make("computer"), ThreadId.make("thread"));
  const store = () => useRightPanelStore.getState();
  const panel = () => selectThreadRightPanelState(store().byThreadKey, ref);
  const tabs = () => panel().surfaces.map((surface) => surface.id);
  const setMode = (fwaiProfessionalMode: boolean) =>
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode });

  afterEach(() => store().removeThread(ref));

  it("come back selected, open and as large, also after the launcher was used", () => {
    setMode(true);
    store().openTerminal(ref, "term-1");
    store().setMaximized(ref, true);
    const before = panel();

    setMode(false);
    expect(panel()).toMatchObject({ isOpen: false, activeSurfaceId: null, surfaces: [] });
    store().toggleVisibility(ref);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: null });
    expect(panel().maximized).toBeUndefined();
    setMode(true);
    expect(panel()).toEqual(before);

    setMode(false);
    store().toggleVisibility(ref);
    store().close(ref);
    setMode(true);
    expect(panel()).toEqual(before);
  });

  it("come back behind a tab the user opened meanwhile", () => {
    setMode(true);
    store().openTerminal(ref, "term-1");
    store().setMaximized(ref, true);
    setMode(false);
    store().open(ref, "files");
    setMode(true);
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "files" });
    expect(panel().maximized).toBeUndefined();
    expect(tabs()).toEqual(["files", "terminal:term-1"]);
  });

  it("are selected when general mode closed every other tab", () => {
    setMode(true);
    store().openTerminal(ref, "term-1");
    store().open(ref, "files");
    setMode(false);
    store().closeSurface(ref, "files");
    setMode(true);
    expect(panel()).toMatchObject({ isOpen: false, activeSurfaceId: "terminal:term-1" });
  });

  it("do not open the panel for a browser an agent opens", () => {
    setMode(true);
    store().openTerminal(ref, "term-1");
    store().setMaximized(ref, true);
    setMode(false);
    store().reconcileBrowserSurfaces(ref, ["agent"]);
    expect(panel().isOpen).toBe(false);
    expect(panel().maximized).toBeUndefined();
    setMode(true);
    expect(panel()).toMatchObject({
      isOpen: true,
      activeSurfaceId: "terminal:term-1",
      maximized: true,
    });
    expect(tabs()).toEqual(["browser:agent", "terminal:term-1"]);
  });

  it("leave the side chat shown in their place alone when tabs join or move", () => {
    setMode(true);
    store().openThread(ref, ThreadId.make("side"));
    store().openTerminal(ref, "term-1");
    setMode(false);
    store().openProactive(
      ref,
      { kind: "subagents", key: "child" },
      store().getUserActionRevision(ref),
    );
    expect(panel()).toMatchObject({ isOpen: true, activeSurfaceId: "thread:side" });
    store().moveSurfaces(ref, ["thread:side"], "subagents");
    expect(tabs()).toEqual(["subagents", "thread:side"]);
    expect(panel().activeSurfaceId).toBe("thread:side");
  });

  it("stay as stored until the mode is known, across a reload and a migration", async () => {
    const { storage, name, migrate, partialize } = useRightPanelStore.persist.getOptions();
    const reload = async () => {
      const saved = (await storage!.getItem(name!))!;
      __resetClientSettingsPersistenceForTests();
      useRightPanelStore.setState(useRightPanelStore.getInitialState());
      await storage!.setItem(name!, saved);
      await useRightPanelStore.persist.rehydrate();
    };
    setMode(true);
    store().openTerminal(ref, "term-1");
    const before = panel();
    await reload();
    expect(panel()).toEqual(before);

    setMode(false);
    const parked = panel();
    expect(parked.surfaces).toEqual([]);
    const migrated = (await migrate!(partialize!(store()), 0)) as ReturnType<typeof store>;
    expect(selectThreadRightPanelState(migrated.byThreadKey, ref)).toEqual(before);
    await reload();
    expect(panel()).toEqual(parked);
    setMode(true);
    expect(panel()).toEqual(before);
  });

  it("do not come back once their session ended", () => {
    setMode(true);
    store().openTerminal(ref, "ends");
    store().openTerminal(ref, "runs");
    store().reconcileTerminalSurfaces(ref, ["ends", "runs"], "snapshot");
    setMode(false);
    store().reconcileTerminalSurfaces(ref, ["ends", "runs"], "snapshot");
    store().reconcileTerminalSurfaces(ref, ["runs"], "snapshot");
    setMode(true);
    expect(tabs()).toEqual(["terminal:runs"]);
    setMode(false);
    store().reconcileTerminalSurfaces(ref, [], "snapshot");
    setMode(true);
    expect(tabs()).toEqual([]);
  });

  it("keep a drawer open for professional mode while general mode updates it", () => {
    const drawers = () => useTerminalUiStateStore.getState();
    const drawer = () => selectThreadTerminalUiState(drawers().terminalUiStateByThreadKey, ref);
    setMode(true);
    drawers().setTerminalOpen(ref, true);
    drawers().ensureTerminal(ref, "term-2");
    setMode(false);
    expect(drawer().terminalOpen).toBe(false);
    drawers().closeTerminal(ref, "term-2");
    drawers().setTerminalHeight(ref, 333);
    expect(drawer().terminalOpen).toBe(false);
    setMode(true);
    expect(drawer()).toMatchObject({ terminalOpen: true, terminalHeight: 333 });
    expect(drawer().terminalIds).toHaveLength(1);
    drawers().removeTerminalUiState(ref);
  });
});

describe("the computer for a new chat without a project", () => {
  type Computer = Parameters<typeof newChatComputer>[0]["computers"][number];
  const computer = (id: string, phase: Computer["connection"]["phase"], shared = false) =>
    ({
      environmentId: EnvironmentId.make(id),
      entry: { target: { _tag: "RelayConnectionTarget", shared } },
      connection: { phase, error: null, traceId: null },
      serverConfig: phase === "connected" ? { scratchWorkspaceRoot: "/chats" } : null,
    }) as unknown as Computer;
  const pick = (computers: Computer[], options: { failed?: string[]; waited?: boolean } = {}) => {
    const result = newChatComputer({
      computers,
      primaryId: EnvironmentId.make("primary"),
      failed: new Set((options.failed ?? []).map((id) => EnvironmentId.make(id))),
      waited: options.waited ?? false,
    });
    return typeof result === "string" ? result : result.open;
  };

  it("is never one a colleague shared", () => {
    const shared = computer("shared", "connected", true);
    expect(pick([shared, computer("own", "connected")])).toBe("own");
    expect(pick([shared])).toBe("none");
  });

  it("is this one, waited for while it connects, and another once it failed or took too long", () => {
    const remote = computer("remote", "connected");
    expect(pick([remote, computer("primary", "connecting")])).toBe("wait");
    expect(pick([remote, computer("primary", "connecting")], { waited: true })).toBe("remote");
    expect(pick([remote, computer("primary", "connected")])).toBe("primary");
    expect(pick([remote, computer("primary", "connected")], { failed: ["primary"] })).toBe(
      "remote",
    );
  });

  it("is given up at once when none can still connect", () => {
    expect(pick([computer("primary", "error"), computer("remote", "offline")])).toBe("none");
  });
});

describe("Open folder…", () => {
  const thread = { settledOverride: null };
  const computer = EnvironmentId.make("computer");
  const setup = (ownComputer: boolean, pickNative: () => Promise<void> = async () => {}) => {
    const flow = createOpenFolderFlow();
    const handler = {
      ownComputer,
      entry: { kind: "choose-source", environmentId: computer } as const,
      pickNative,
      // The palette resets the flow at the start of every browse.
      browse: vi.fn(async () => void flow.reset()),
      chooseEnvironment: vi.fn(),
      connectEnvironment: vi.fn(),
    };
    flow.setHandler(handler);
    return flow;
  };

  it("starts a new chat in a folder that already is a project, only while it is picked", async () => {
    const seen: boolean[] = [];
    const flow = setup(true, async () => {
      seen.push(flow.opensLatestThread(thread));
    });
    await flow.open();
    // The system dialog was cancelled or done: adding a project by hand is upstream's flow again.
    expect([...seen, flow.opensLatestThread(thread)]).toEqual([false, true]);
  });

  it("ignores a second click while the system dialog is open", async () => {
    let close = () => {};
    const pick = vi.fn(() => new Promise<void>((resolve) => (close = resolve)));
    const flow = setup(true, pick);
    const first = flow.open();
    await flow.open();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(flow.opensLatestThread(thread)).toBe(false);
    close();
    await first;
  });

  it("does the same in the folder browser until the user leaves it", async () => {
    const flow = setup(false);
    await flow.open();
    expect(flow.opensLatestThread(thread)).toBe(false);
    flow.reset();
    expect(flow.opensLatestThread(thread)).toBe(true);
  });
});
