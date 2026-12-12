import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import { AsyncResult, type Atom } from "effect/reactivity";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({
  threadState: null as unknown as Atom.Writable<AsyncResult.AsyncResult<EnvironmentThreadState>>,
  workflow: null as unknown,
  commandResult: undefined as unknown,
  commandCalls: 0,
}));

vi.mock(import("@t3tools/client-runtime/state/thread-workflows"), async (importOriginal) => ({
  ...(await importOriginal()),
  deriveThreadQueueWorkflowState: (() => state.workflow) as never,
}));

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  // The linked environment is connected, but its thread is not in the loaded shell.
  useQuietThreadShell: ((target: { readonly environmentId: string } | null) =>
    target === null || target.environmentId === "environment:linked"
      ? null
      : { title: "Release lead" }) as never,
}));

vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: ((environmentId: string | null) =>
    environmentId === "environment:linked" ? { environmentId } : null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({
    data: { tasks: [{ id: "task:webhook", title: "PR dispatcher" }] },
  })) as never,
}));

// The thread detail atoms are real, fed by one state atom the test writes.
vi.mock(import("../../state/threads"), async (importOriginal) => {
  const { createEnvironmentThreadDetailAtoms, EMPTY_ENVIRONMENT_THREAD_STATE } =
    await import("@t3tools/client-runtime/state/threads");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  const { makeThreadProjectionFixture } = await import("../../test-fixtures");
  state.threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  return {
    ...(await importOriginal()),
    environmentThreadDetails: createEnvironmentThreadDetailAtoms(() => state.threadState),
  };
});

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => async () => {
    state.commandCalls += 1;
    return state.commandResult;
  }) as never,
}));

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAssetUrls: ((_environmentId: never, resources: ReadonlyArray<{ attachmentId: string }>) =>
    resources.map((resource) => `https://assets.test/${resource.attachmentId}`)) as never,
}));

import "~/index.css";

import { render as renderUi } from "../../../test/render";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function setup() {
  state.workflow = null;
  state.commandResult = undefined;
  state.commandCalls = 0;
}

const baseProps = {
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
  canOperateThread: true,
} satisfies ComponentProps<typeof QueuedRunsControl>;

async function renderQueue(props: Partial<ComponentProps<typeof QueuedRunsControl>> = {}) {
  return renderUi(<QueuedRunsControl {...baseProps} {...props} />);
}

const queued = (id: string, text: string) => ({
  run: { id, userMessageId: `message:${id}` },
  text,
  attachments: [],
});

// fwai: in someone else's shared thread, only the collaborator's own queued messages can be sent
// now, and steering needs the running turn to be theirs too. Upstream keeps the chord for a queued
// head that cannot be sent yet, so it never falls through to the composer; a head that is someone
// else's leaves the chord to the composer.
it.each([
  { case: "an owner", ownRunIds: undefined, offered: true, keepsChord: true },
  {
    case: "the sender of both runs",
    ownRunIds: ["run:active", "run:mine"],
    offered: true,
    keepsChord: true,
  },
  {
    case: "the sender of the queued run only",
    ownRunIds: ["run:mine"],
    offered: false,
    keepsChord: true,
  },
  { case: "someone else", ownRunIds: ["run:active"], offered: false, keepsChord: false },
])("offers Send now to $case: $offered", async ({ ownRunIds, offered, keepsChord }) => {
  setup();
  state.workflow = {
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [queued("run:mine", "Follow up")],
  };
  const ref = createRef<QueuedRunsControlHandle>();
  await using _screen = await renderQueue({
    ref,
    ...(ownRunIds === undefined ? {} : { ownRunIds: new Set(ownRunIds) as never }),
  });

  await expect.element(page.getByText("Follow up", { exact: true })).toBeVisible();
  if (offered) {
    await expect.element(page.getByRole("button", { name: "Send now" })).toBeVisible();
  } else {
    await expect.element(page.getByRole("button", { name: "Send now" })).not.toBeInTheDocument();
  }
  expect(ref.current?.steerNext(false)).toBe(keepsChord);
});
