import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  EMPTY_GROUP_BOT_THREAD_KEYS,
  type GroupBotThreadKeys,
} from "@t3tools/client-runtime/state/chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import Sidebar from "../../components/Sidebar";
import { SidebarProvider } from "../../components/ui/sidebar";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { readLocalApi } from "../../localApi";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import {
  readEnvironmentServerConfigLoaded,
  useProjects,
  useQuietThreadShells,
  useServerConfigs,
} from "../../state/entities";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";

// The "Group bot" folder below Settled: a live group AI's thread lists only there, a retired one
// in Settled, and neither offers pin, settle or snooze.

const keysAtom = vi.hoisted(() => ({ current: null as unknown }));
// Set by the first-frame test: the real keys, filed from what the last run remembered.
const realKeys = vi.hoisted(() => ({ enabled: false }));
const accountSession = vi.hoisted(() => ({ current: null as unknown }));

vi.mock(import("../../fwaiAccount/session"), async (original) => ({
  ...(await original()),
  getFwaiAccountSession: () => accountSession.current as never,
}));
vi.mock(import("../../state/chat"), async (original) => {
  const actual = await original();
  const { Atom: A } = await import("effect/reactivity");
  const { EMPTY_GROUP_BOT_THREAD_KEYS: EMPTY } = await import("@t3tools/client-runtime/state/chat");
  const atom = A.make(EMPTY).pipe(A.keepAlive);
  keysAtom.current = atom;
  return {
    ...actual,
    chatBotsState: {
      ...actual.chatBotsState,
      groupBotKeysAtom: (environmentsKey: string) =>
        realKeys.enabled ? actual.chatBotsState.groupBotKeysAtom(environmentsKey) : atom,
    },
  };
});
vi.mock("../../state/entities", { spy: true });
vi.mock("../../hooks/useHandleNewThread", { spy: true });
vi.mock("../../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("../../localApi", { spy: true });
vi.mock("../../state/use-orchestration-command", { spy: true });
vi.mock("../../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("../../components/sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("project");

const project: Project = {
  id: projectId,
  environmentId,
  title: "project",
  workspaceRoot: "/projects/project",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};

function thread(id: string, title: string, extra: Partial<EnvironmentThreadShell> = {}) {
  return makeThreadFixture({
    environmentId,
    id: ThreadId.make(id),
    projectId,
    title,
    ...extra,
  });
}

const key = (id: string) => `${environmentId}:${id}`;

/** Group AIs for one test; they and the folder's stored open state go when it ends. */
function groupBots(live: ReadonlyArray<string>, retired: ReadonlyArray<string> = []) {
  setKeys(live, retired);
  return {
    [Symbol.dispose]() {
      setKeys([]);
      localStorage.clear();
    },
  };
}

function setKeys(live: ReadonlyArray<string>, retired: ReadonlyArray<string> = []) {
  const next: GroupBotThreadKeys =
    live.length + retired.length === 0
      ? EMPTY_GROUP_BOT_THREAD_KEYS
      : {
          live: new Set(live.map(key)),
          retired: new Set(retired.map(key)),
          signature: `${live.join(",")}|${retired.join(",")}`,
        };
  appAtomRegistry.set(keysAtom.current as Atom.Writable<GroupBotThreadKeys>, next);
}

const BOT = "thread-bot";
const RETIRED = "thread-retired";
const threads = [
  thread(BOT, "Group bot thread", { pinnedAt: "2026-01-02T00:00:00.000Z" }),
  thread("thread-plain", "Plain thread"),
  thread("thread-settled", "Settled thread", { settledOverride: "settled" }),
  thread(RETIRED, "Retired bot thread"),
];

async function renderSidebar(routeThreadId = "thread-plain") {
  const routeThreadRef: ScopedThreadRef = {
    environmentId,
    threadId: ThreadId.make(routeThreadId),
  };
  vi.mocked(readEnvironmentScope).mockReturnValue(true);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
  vi.mocked(useProjects).mockReturnValue([project]);
  vi.mocked(useQuietThreadShells).mockReturnValue(threads);
  vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
  vi.mocked(useServerConfigs).mockReturnValue(
    new Map([
      [
        environmentId,
        {
          scratchWorkspaceRoot: null,
          environment: { capabilities: {} },
        } as unknown as EnvironmentServerConfig,
      ],
    ]),
  );
  vi.mocked(useHandleNewThread).mockReturnValue({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: { environmentId, projectId },
    defaultProjectFallbackReady: true,
    handleNewThread: vi.fn().mockResolvedValue(null),
    routeDraftId: null,
    routeThreadRef,
  });
  return render(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </AppAtomRegistryProvider>,
    { router: `/local/${routeThreadId}` },
  );
}

const rowOf = (title: string) =>
  [...document.querySelectorAll("[data-sidebar-row]")].find((row) =>
    row.textContent?.includes(title),
  );
const rowKeys = () =>
  [...document.querySelectorAll("[data-sidebar-row]")].map((row) =>
    row.getAttribute("data-sidebar-row"),
  );

describe("Group bot folder", () => {
  it("lists a live group AI's thread only in the folder, below Settled, collapsed by default", async () => {
    using _bots = groupBots([BOT], [RETIRED]);
    await using screen = await renderSidebar();
    const toggle = screen.getByTestId("sidebar-group-bot-shelf-toggle");
    await expect.element(toggle).toHaveTextContent("Group bot1");
    expect(rowOf("Group bot thread")).toBeUndefined();
    await expect
      .element(screen.getByTestId("sidebar-settled-shelf-toggle"))
      .toHaveTextContent("Settled2");

    await toggle.click();
    await vi.waitFor(() => expect(rowOf("Group bot thread")).toBeDefined());
    const rows = rowKeys();
    expect(rows.indexOf("shelf:group-bot")).toBeGreaterThan(rows.indexOf("shelf:settled"));
    expect(rows.indexOf(key(BOT))).toBeGreaterThan(rows.indexOf("shelf:group-bot"));
    expect(rowOf("Group bot thread")?.getAttribute("data-sidebar-parent")).toBe("shelf:group-bot");
    expect(localStorage.getItem("fwai:sidebar:group-bot-expanded")).toBe("true");
  });

  it("keeps the open thread's row while the folder is collapsed", async () => {
    using _bots = groupBots([BOT]);
    await using _screen = await renderSidebar(BOT);
    await vi.waitFor(() => expect(rowOf("Group bot thread")).toBeDefined());
  });

  it("offers no pin, settle or snooze on a group AI's thread, in the folder or in Settled", async () => {
    using _bots = groupBots([BOT], [RETIRED]);
    localStorage.setItem("fwai:sidebar:group-bot-expanded", "true");
    localStorage.setItem("t3code:sidebar:settled-expanded", "true");
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as never);
    await using _screen = await renderSidebar();
    for (const title of ["Group bot thread", "Retired bot thread"]) {
      await vi.waitFor(() => expect(rowOf(title)).toBeDefined());
      show.mockClear();
      await act(() => {
        rowOf(title)!.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 5,
            clientY: 5,
          }),
        );
      });
      await vi.waitFor(() => expect(show).toHaveBeenCalled());
      const ids = (show.mock.calls[0]![0] as ReadonlyArray<{ readonly id: string }>).map(
        (item) => item.id,
      );
      expect(ids).toContain("rename");
      for (const id of ["pin", "unpin", "settle", "unsettle", "snooze", "auto-settle"]) {
        expect(ids).not.toContain(id);
      }
    }
  });

  it("renames a folder row from its context menu", async () => {
    using _bots = groupBots([BOT]);
    localStorage.setItem("fwai:sidebar:group-bot-expanded", "true");
    const command = vi.fn().mockResolvedValue({ _tag: "Success", value: undefined });
    vi.mocked(useOrchestrationCommand).mockReturnValue(command);
    vi.mocked(readLocalApi).mockReturnValue({
      contextMenu: { show: vi.fn().mockResolvedValue("rename") },
    } as never);
    await using screen = await renderSidebar();
    await vi.waitFor(() => expect(rowOf("Group bot thread")).toBeDefined());
    await act(() => {
      rowOf("Group bot thread")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
      );
    });
    const input = screen.getByRole("textbox");
    await userEvent.fill(input, "Renamed bot");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(command).toHaveBeenCalledWith(
        expect.objectContaining({
          environmentId,
          input: { threadId: ThreadId.make(BOT), title: "Renamed bot" },
        }),
      ),
    );
    vi.mocked(useOrchestrationCommand).mockRestore();
  });

  it("moves a retired group AI's thread to Settled, whatever its own state", async () => {
    using _bots = groupBots([BOT]);
    localStorage.setItem("t3code:sidebar:settled-expanded", "true");
    await using screen = await renderSidebar();
    await expect
      .element(screen.getByTestId("sidebar-settled-shelf-toggle"))
      .toHaveTextContent("Settled1");
    await act(() => setKeys([], [BOT, RETIRED]));
    await vi.waitFor(() => expect(rowOf("Group bot thread")).toBeDefined());
    expect(rowOf("Group bot thread")?.getAttribute("data-sidebar-parent")).toBe("shelf:settled");
    await expect
      .element(screen.getByTestId("sidebar-settled-shelf-toggle"))
      .toHaveTextContent("Settled3");
    expect(document.querySelector('[data-testid="sidebar-group-bot-shelf-toggle"]')).toBeNull();
  });

  it("finds a group AI's thread in search", async () => {
    using _bots = groupBots([BOT]);
    await using screen = await renderSidebar();
    await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "Group bot");
    await expect
      .element(screen.getByRole("listbox", { name: "Thread search results" }).getByRole("option"))
      .toHaveLength(1);
  });

  it("files a remembered group AI's thread from the first frame, never under Active", async () => {
    // What the last run left: the account's switch and its group AI threads.
    localStorage.setItem("fwai.chat.enabled.account-1", "1");
    localStorage.setItem(
      "fwai.chat.groupBots",
      JSON.stringify({
        accountId: "account-1",
        environments: { [environmentId]: { live: [BOT], retired: [RETIRED] } },
      }),
    );
    const account = { status: "signedIn", user: { id: "account-1" }, access: "granted" };
    accountSession.current = {
      getState: () => account,
      subscribe: () => () => undefined,
      getAccessToken: async () => null,
    };
    realKeys.enabled = true;
    const unfiled: Array<string | null> = [];
    const observer = new MutationObserver(() => {
      const row = rowOf("Group bot thread");
      if (row !== undefined) unfiled.push(row.getAttribute("data-sidebar-parent"));
    });
    observer.observe(document.body, { childList: true, subtree: true });
    try {
      await using screen = await renderSidebar();
      await expect
        .element(screen.getByTestId("sidebar-group-bot-shelf-toggle"))
        .toHaveTextContent("Group bot1");
      await expect
        .element(screen.getByTestId("sidebar-settled-shelf-toggle"))
        .toHaveTextContent("Settled2");
      expect(unfiled).toEqual([]);
    } finally {
      observer.disconnect();
      realKeys.enabled = false;
      accountSession.current = null;
      localStorage.clear();
    }
  });
});
