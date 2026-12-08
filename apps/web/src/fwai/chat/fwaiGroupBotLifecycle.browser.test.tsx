import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EMPTY_GROUP_BOT_THREAD_KEYS,
  type GroupBotThreadKeys,
} from "@t3tools/client-runtime/state/chat";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { useThreadLifecycle } from "../../components/chat/useThreadLifecycle";
import { makeThreadFixture } from "../../test-fixtures";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { setGroupBotThreadReader } from "./fwaiGroupBotThreads";

// A group AI's thread view shows no Settled, Snoozed or Woke line and offers no Un-settle, Wake
// or Dismiss: its place in the list comes from the group binding, not its own state.

const keysAtom = vi.hoisted(() => ({ current: null as unknown }));

vi.mock(import("../../state/chat"), async (original) => {
  const actual = await original();
  const { Atom: A } = await import("effect/reactivity");
  const { EMPTY_GROUP_BOT_THREAD_KEYS: EMPTY } = await import("@t3tools/client-runtime/state/chat");
  const atom = A.make(EMPTY).pipe(A.keepAlive);
  keysAtom.current = atom;
  return { ...actual, chatBotsState: { ...actual.chatBotsState, groupBotKeysAtom: () => atom } };
});
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: (() => true) as never,
  readEnvironmentScope: (() => true) as never,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => async () => ({ _tag: "Success" })) as never,
}));
vi.mock(import("../../hooks/useThreadActions"), async (importOriginal) => ({
  ...(await importOriginal()),
  useThreadActions: (() => ({})) as never,
  useAcknowledgeThreadWoke: (() => () => undefined) as never,
}));

const environmentId = EnvironmentId.make("environment:test");
const ref = scopeThreadRef(environmentId, ThreadId.make("bot"));
const shell = makeThreadFixture({
  environmentId,
  id: ref.threadId,
  title: "Bot",
  settledOverride: "settled",
  settledAt: "2026-01-01T00:00:00.000Z",
}) as EnvironmentThreadShell;

function setKeys(live: boolean) {
  setGroupBotThreadReader((threadRef) => live && threadRef.threadId === ref.threadId);
  const next: GroupBotThreadKeys = live
    ? { live: new Set([scopedThreadKey(ref)]), retired: new Set(), signature: "bot" }
    : EMPTY_GROUP_BOT_THREAD_KEYS;
  appAtomRegistry.set(keysAtom.current as Atom.Writable<GroupBotThreadKeys>, next);
  return {
    [Symbol.dispose]: () =>
      appAtomRegistry.set(keysAtom.current as never, EMPTY_GROUP_BOT_THREAD_KEYS),
  };
}

function Harness(props: { readonly onSettle: (result: unknown) => void }) {
  const lifecycle = useThreadLifecycle({
    routeThreadKey: scopedThreadKey(ref),
    activeThread: { id: ref.threadId, environmentId, branch: null, worktreePath: null } as never,
    activeThreadId: ref.threadId,
    activeThreadRef: ref,
    threadDetailRef: ref,
    activeThreadKey: scopedThreadKey(ref),
    localCheckoutBranchMismatch: null as never,
    environmentId,
    currentRouteThreadKeyRef: { current: scopedThreadKey(ref) },
    canOperateThread: true,
    clientSettingsHydrated: true,
    activeThreadShell: shell,
    threadDriver: null,
    limitRecoveryHoldsSnooze: false,
    activeLatestRun: null as never,
    activeProjectCwd: "/repo",
    serverConfig: {} as never,
    runtimeMode: "full-access" as never,
    isWorking: false,
    runIsLive: false,
    pendingBackgroundTasks: [] as never,
    turnItems: [],
    activePendingApproval: null as never,
    activePendingUserInput: null as never,
    gitStatusQuery: { refresh: () => undefined },
    nowMinute: "",
    composerRef: { current: null } as never,
    composerDraftTarget: { kind: "thread", ref } as never,
    sendInFlightRef: { current: false },
    setOptimisticUserMessages: () => undefined,
    setThreadError: () => undefined,
    clearUsageLimitsFor: () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: () => undefined,
    scrollToEnd: () => undefined,
    persistThreadSettingsForNextTurn: async () => ({ _tag: "Success", value: undefined }) as never,
  });
  const settle = lifecycle.shortcuts["thread.settle"] as (input: unknown) => unknown;
  return (
    <>
      {lifecycle.threadStatusLine}
      <button
        type="button"
        onClick={() => props.onSettle(settle({ event: new KeyboardEvent("keydown") }))}
      >
        Press settle
      </button>
    </>
  );
}

describe("a group AI's thread view", () => {
  it("shows a settled thread's line and Un-settle", async () => {
    using _keys = setKeys(false);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Harness onSettle={() => undefined} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("button", { name: "Un-settle" })).toBeVisible();
  });

  it("shows no lifecycle line and ignores the settle shortcut for a group AI", async () => {
    using _keys = setKeys(true);
    const onSettle = vi.fn();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Harness onSettle={onSettle} />
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("button", { name: "Press settle" }).click();
    expect(onSettle).toHaveBeenCalledWith(false);
    expect(screen.container.textContent).not.toContain("Un-settle");
    expect(screen.container.textContent).not.toContain("Settled");
  });
});
