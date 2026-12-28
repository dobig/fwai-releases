import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { AtomRegistry } from "effect/reactivity";
import { mSource } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { CommandPaletteActionItem } from "../../components/CommandPalette.logic";
import { RightPanelTabs, type RightPanelTabsProps } from "../../components/RightPanelTabs";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { type RightPanelSurface, useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { EffortDisplayDescription } from "../EffortDisplayDescription";
import { ArchivedSection } from "./ArchivedSection";
import { assistantThreadTitle } from "./assistantThread";
import { useGeneralModePaletteActions } from "./generalModePalette";
import { groupSidebarThreadsByProject } from "../../components/Sidebar.logic";
import {
  folderProjectGroups,
  useModeProjectGroups,
  useWithoutAssistantGroups,
} from "./generalModeSidebar";

const OWN = EnvironmentId.make("own");
const noop = () => {};
const PANEL = {
  mode: "inline",
  open: true,
  keybindings: [],
  getShortcutContext: () => ({
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: false,
    previewOpen: false,
    isWeb: true,
    isDesktop: false,
  }),
  environmentId: OWN,
  pendingSurfaceIds: new Set(),
  previewSessions: {},
  desktopByTabId: {},
  terminalLabelsById: new Map(),
  onActivate: noop,
  onCloseSurface: noop,
  onCloseSelectedSurfaces: noop,
  onCloseOtherSurfaces: noop,
  onCloseSurfacesToRight: noop,
  onCloseAllSurfaces: noop,
  onCopyFilePath: noop,
  onAddBrowser: noop,
  onAddBrowserInProfile: noop,
  onAddTerminal: noop,
  onAddDiff: noop,
  onAddFiles: noop,
  onAddPullRequest: noop,
  onAddPullRequests: noop,
  onAddDevice: noop,
  onAddSubagents: noop,
  onAddSideChat: noop,
  browserAvailable: true,
  terminalAvailable: true,
  diffAvailable: true,
  filesAvailable: true,
  pullRequestAvailable: true,
  pullRequestsAvailable: true,
  deviceAvailable: true,
  subagentsAvailable: true,
  sideChatAvailable: true,
  children: <div />,
} satisfies Omit<RightPanelTabsProps, "surfaces" | "activeSurfaceId">;

it.each([
  { locale: "en", launch: "Open a surface", diff: "Diff", add: "Add panel surface" },
  { locale: "zh", launch: "打开面板", diff: "差异", add: "添加面板" },
])(
  "offers only the browser, files and side chat, and keeps a diff that is already open ($locale)",
  async ({ locale, launch, diff, add }) => {
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    const onAddDiff = vi.fn();
    const onAddFiles = vi.fn();
    const panel = (surfaces: RightPanelSurface[]) => (
      <RegistryContext value={appAtomRegistry}>
        <RightPanelTabs
          {...PANEL}
          surfaces={surfaces}
          activeSurfaceId={surfaces[0]?.id ?? null}
          onAddDiff={onAddDiff}
          onAddFiles={onAddFiles}
        />
      </RegistryContext>
    );
    await using screen = await render(panel([]), { locale });
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode: false });
    const launcher = screen.getByLabelText(launch);
    await expect.element(launcher).toHaveAttribute("data-surface-launcher-keys", "BFS");
    await userEvent.keyboard("d");
    await userEvent.keyboard("f");
    await vi.waitFor(() => expect(onAddFiles).toHaveBeenCalledTimes(1));
    expect(onAddDiff).not.toHaveBeenCalled();

    await screen.rerender(panel([{ id: "diff", kind: "diff" }]));
    await expect.element(screen.getByRole("button", { name: diff, exact: true })).toBeVisible();
    await screen.getByRole("button", { name: add }).click();
    await expect.element(page.getByRole("menuitem").first()).toBeVisible();
    expect(page.getByRole("menuitem").elements()).toHaveLength(3);
  },
);

it("lists a thread's closed side chats, and a click opens one again", async () => {
  using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
  const parent = scopeThreadRef(OWN, ThreadId.make("parent"));
  using _panel = {
    [Symbol.dispose]: () => useRightPanelStore.getState().removeThread(parent),
  };
  const chat = (id: string, title: string, hour: number) => ({
    id: ThreadId.make(id),
    environmentId: OWN,
    title,
    archivedAt: null,
    latestUserMessageAt: `2026-01-01T0${hour}:00:00.000Z`,
    latestRun: null,
  });
  const chats = [chat("old", "Side chat", 1), chat("open", "Open", 2), chat("new", "Prices", 3)];
  const registry = AtomRegistry.make({
    initialValues: [[environmentThreadShells.sideChatsAtom(parent), chats]],
  });
  // An initial value lasts only while something reads it.
  registry.mount(environmentThreadShells.sideChatsAtom(parent));
  const panel = (surfaces: RightPanelSurface[], selectionScope?: string) => (
    <RegistryContext value={registry}>
      <RightPanelTabs
        {...PANEL}
        {...(selectionScope === undefined ? {} : { selectionScope })}
        surfaces={surfaces}
        activeSurfaceId={surfaces[0]?.id ?? null}
      />
    </RegistryContext>
  );
  const scope = scopedThreadKey(parent);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode: false });
  await using screen = await render(panel([], scope), { locale: "zh" });
  const list = screen.getByRole("region", { name: "历史侧边会话" });
  await expect.element(list).toBeVisible();
  const rows = list.getByRole("button").elements();
  expect(rows.map((row) => row.querySelector("[dir]")?.textContent)).toEqual([
    "Prices",
    "Open",
    "侧边对话",
  ]);
  rows[0]?.focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(document.activeElement).toBe(rows[1]);

  const openTab = { id: "thread:open", kind: "thread", threadId: ThreadId.make("open") } as const;
  await screen.rerender(panel([openTab], scope));
  await screen.getByRole("button", { name: "添加面板" }).click();
  const group = page.getByRole("group", { name: "历史侧边会话" });
  await expect.element(group.getByRole("menuitem", { name: "Prices" })).toBeVisible();
  expect(group.getByRole("menuitem").elements()).toHaveLength(2);
  await group.getByRole("menuitem", { name: "Prices" }).click();
  expect(useRightPanelStore.getState().byThreadKey[scope]).toMatchObject({
    isOpen: true,
    surfaces: [{ kind: "thread", threadId: "new" }],
  });

  // The pull request and issue pages have no thread.
  await screen.rerender(panel([]));
  await expect.element(screen.getByLabelText("打开面板")).toBeVisible();
  expect(list.elements()).toHaveLength(0);

  await screen.rerender(panel([], scope));
  await expect.element(list).toBeVisible();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode: true });
  await screen.rerender(panel([], scope));
  await expect.element(list).not.toBeInTheDocument();
});

it("names no project over archived chats without one", async () => {
  using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode: false });
  // As in an archived snapshot: nothing marks the scratch project but its folder.
  const project = (title: string, workspaceRoot: string) => ({
    id: ProjectId.make(title),
    environmentId: OWN,
    title,
    workspaceRoot,
  });
  const registry = AtomRegistry.make({
    initialValues: [
      [
        environmentPresentations.serverConfigsAtom,
        new Map([[OWN, { scratchWorkspaceRoot: "/scratch" }]]),
      ],
    ],
  });
  registry.mount(environmentPresentations.serverConfigsAtom);
  const sections = (
    <RegistryContext value={registry}>
      {/* With several computers the page translates the title. */}
      <ArchivedSection title="无项目" project={project("No project", "/scratch")}>
        <p>chat</p>
      </ArchivedSection>
      <ArchivedSection title="Plans" project={project("Plans", "/plans")}>
        <p>chat</p>
      </ArchivedSection>
    </RegistryContext>
  );
  await using screen = await render(sections, { locale: "zh" });
  await expect.element(screen.getByText("Plans")).toBeVisible();
  expect(screen.getByText("无项目").elements()).toHaveLength(0);
});

it("leaves a thread's subagents and pull requests out of the palette", async () => {
  using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode: false });
  const action = (value: string): CommandPaletteActionItem => ({
    kind: "action",
    value,
    searchTerms: [],
    title: value,
    icon: null,
    run: async () => {},
  });
  function Palette() {
    const trim = useGeneralModePaletteActions();
    const items = [
      action("action:open-thread-subagents"),
      action("action:open-thread-pull-requests"),
      action("action:settings"),
    ];
    trim(items, false);
    return <output>{items.map((item) => item.value).join()}</output>;
  }
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <Palette />
    </RegistryContext>,
  );
  expect(screen.getByRole("status").element().textContent).toBe("action:settings");
});

const WINDOW = "personal-agent-0b0e7b1c-1111-4222-8333-444455556666";
const LIVE = { archived: false, pinned: false };

it.each([
  { professional: false, projects: "mine", folders: "", actions: "action:new-thread-in" },
  {
    professional: true,
    // The sidebar's folder stays while work runs in it; nothing starts there.
    projects: "assistant,mine",
    folders: "work",
    actions: "action:new-thread-in",
  },
])(
  "does not offer the folder of an assistant that is off (professional: $professional)",
  async ({ professional, ...shown }) => {
    using _settings = { [Symbol.dispose]: __resetClientSettingsPersistenceForTests };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      fwaiProfessionalMode: professional,
    });
    const threads = [
      { id: WINDOW, environmentId: OWN, projectId: "assistant" },
      { id: "mine", environmentId: OWN, projectId: "mine" },
    ];
    const registry = AtomRegistry.make({
      initialValues: [[environmentThreadShells.threadShellsAtom, threads]],
    });
    const project = (id: string) => ({ environmentId: OWN, projectId: ProjectId.make(id) });
    function Lists() {
      const groups = useModeProjectGroups([
        { ...LIVE, displayName: "assistant", memberProjectRefs: [project("assistant")] },
        { ...LIVE, displayName: "mine", memberProjectRefs: [project("mine")] },
      ]);
      const actions = ["action:new-thread", "action:new-thread-in"].map(
        (value): CommandPaletteActionItem => ({
          kind: "action",
          value,
          searchTerms: [],
          title: value,
          icon: null,
          run: async () => {},
        }),
      );
      const pickable = useWithoutAssistantGroups(groups);
      // Work in the assistant's folder keeps its folder; without any there is none.
      const folders = [["work"], []].map((ids) =>
        groupSidebarThreadsByProject(
          folderProjectGroups(groups),
          ids.map((id) => ({ id, ...project("assistant") })),
          () => false,
        ).flatMap((folder) => folder.threads.map((thread) => thread.id)),
      );
      useGeneralModePaletteActions()(actions, false, project("assistant"));
      return (
        <>
          <output aria-label="projects">{groups.map((group) => group.displayName).join()}</output>
          <output aria-label="folders">{folders.flat().join()}</output>
          <output aria-label="pickable">{pickable.map((group) => group.displayName).join()}</output>
          <output aria-label="actions">{actions.map((item) => item.value).join()}</output>
        </>
      );
    }
    await using screen = await render(
      <RegistryContext value={registry}>
        <Lists />
      </RegistryContext>,
    );
    for (const [name, text] of Object.entries({ ...shown, pickable: "mine" })) {
      expect(screen.getByRole("status", { name }).element().textContent).toBe(text);
    }
  },
);

it("names the assistant's chat by its id, so also while it is off", () => {
  const named = (id: string, title: string) => assistantThreadTitle({ id, title }, mSource);
  expect(named(WINDOW, "Personal agent")).toBe("fwai Bot");
  expect(named(WINDOW, "fwai Bot")).toBe("fwai Bot");
  expect(named(WINDOW, "Renamed")).toBe("Renamed");
  expect(named("mine", "Personal agent")).toBe("Personal agent");
});

it.each([
  ["en", "such as High,"],
  ["zh", "“高”"],
  ["ja", "(高 など)"],
])("names the reasoning level as the composer does (%s)", async (locale, text) => {
  await using screen = await render(<EffortDisplayDescription />, { locale });
  expect(screen.container.textContent).toContain(text);
});
