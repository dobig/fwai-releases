// fwai: Focus's one input sends as the thread composer and the new-task screen do. A running task
// gets the follow-up the user chose in Settings; a new task takes its project's default model,
// runtime mode and workspace, and goes through the outbox like any new task from the phone. The
// dev fixture takes both in memory instead.
import { useAtomValue } from "@effect/atom-react";
import type { FocusTargetResolution } from "@t3tools/client-runtime/fwai/focus/focusTarget";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { resolveProjectThreadCreationBranch } from "../../features/threads/projectThreadCreationValidation";
import { resolveNewThreadRuntimeMode } from "../../features/threads/thread-settings-options";
import { useNewTaskProjectDefaults } from "../../features/threads/use-new-task-project-defaults";
import { DEFAULT_FOLLOW_UP_BEHAVIOR } from "../../lib/followUpBehavior";
import {
  buildModelOptions,
  resolveDefaultableModelSelection,
  resolveNewTaskModelSelection,
} from "../../lib/modelOptions";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { enqueueThreadOutboxMessage } from "../../state/thread-outbox";
import { threadEnvironment } from "../../state/threads";
import { useStickyComposerModelSelection } from "../../state/use-composer-drafts";
import { newFocusMessageIds } from "./focusActions";
import { focusDispatchMode } from "./focusRows";
import type { FocusModel } from "./focusState";

export type FocusSendOutcome =
  | { readonly ok: true; readonly ref: ScopedThreadRef }
  | { readonly ok: false; readonly reason: "failed" | "noModel" };

const NO_ENVIRONMENT = EnvironmentId.make("focus:no-environment");

const fromFixture = (result: AtomCommandResult<ScopedThreadRef, unknown>): FocusSendOutcome =>
  result._tag === "Success" ? { ok: true, ref: result.value } : { ok: false, reason: "failed" };

/**
 * Sends `text` where `resolution` points: to a task, or as a new task in `project`. Anything else
 * sends nothing.
 */
export function useFocusSend(model: FocusModel, project: EnvironmentProject | null) {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const followUp =
    (AsyncResult.isSuccess(preferences) ? preferences.value.followUpBehavior : undefined) ??
    DEFAULT_FOLLOW_UP_BEHAVIOR;
  const defaults = useNewTaskProjectDefaults(project);
  const sharedEnvironment = useAtomValue(
    model.sharedEnvironmentAtom(project?.environmentId ?? NO_ENVIRONMENT),
  );
  const sticky = useStickyComposerModelSelection();
  const projectId = project?.id ?? null;
  const projectDefault = resolveDefaultableModelSelection(
    defaults.serverConfig,
    defaults.projectSettings.settings.defaultModelSelection,
    projectId,
  );
  const stickySelection = resolveDefaultableModelSelection(
    defaults.serverConfig,
    sticky,
    projectId,
  );
  const newTaskModel = resolveNewTaskModelSelection({
    draftSelection: null,
    projectDefaultSelection: projectDefault,
    stickySelection,
    modelOptions: buildModelOptions(
      defaults.serverConfig,
      projectDefault ?? stickySelection,
      undefined,
      projectId,
    ),
  });

  const toTask = async (ref: ScopedThreadRef, text: string): Promise<FocusSendOutcome> => {
    const shell = appAtomRegistry
      .get(model.shellsAtom)
      .find(
        (candidate) =>
          threadKey({ environmentId: candidate.environmentId, threadId: candidate.id }) ===
          threadKey(ref),
      );
    if (shell === undefined) return { ok: false, reason: "failed" };
    if (model.fixture) return fromFixture(model.fixture.send({ kind: "task", ref, text }));
    const dispatchMode = focusDispatchMode(shell.runtime, followUp);
    const ids = newFocusMessageIds();
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.startTurn,
      {
        environmentId: ref.environmentId,
        input: {
          commandId: ids.commandId,
          creationSource: "mobile",
          threadId: ref.threadId,
          message: { messageId: ids.messageId, role: "user", text, attachments: [] },
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          ...(dispatchMode === null ? {} : { dispatchMode }),
        },
      },
      { reportFailure: false },
    );
    return result._tag === "Success" ? { ok: true, ref } : { ok: false, reason: "failed" };
  };

  const toNewTask = async (text: string): Promise<FocusSendOutcome> => {
    if (project === null || sharedEnvironment) return { ok: false, reason: "failed" };
    if (model.fixture) {
      return fromFixture(
        model.fixture.send({
          kind: "newTask",
          environmentId: project.environmentId,
          projectId: project.id,
          text,
        }),
      );
    }
    if (newTaskModel === null) return { ok: false, reason: "noModel" };
    const ids = newFocusMessageIds();
    const ref = { environmentId: project.environmentId, threadId: ThreadId.make(ids.commandId) };
    const workspaceMode = defaults.defaultWorkspaceMode;
    return enqueueThreadOutboxMessage({
      environmentId: project.environmentId,
      threadId: ref.threadId,
      messageId: ids.messageId,
      commandId: ids.commandId,
      text,
      attachments: [],
      modelSelection: newTaskModel,
      runtimeMode: resolveNewThreadRuntimeMode(
        undefined,
        defaults.projectSettings.settings.defaultRuntimeMode,
        defaults.serverConfig?.managedPolicy,
      ),
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      creation: {
        projectId: project.id,
        projectTitle: project.title,
        projectCwd: project.workspaceRoot,
        workspaceMode,
        branch: resolveProjectThreadCreationBranch({
          workspaceMode,
          selectedBranch: null,
          currentCheckoutBranch: null,
        }),
        worktreePath: null,
      },
      createdAt: new Date().toISOString(),
    }).then(
      (): FocusSendOutcome => ({ ok: true, ref }),
      (): FocusSendOutcome => ({ ok: false, reason: "failed" }),
    );
  };

  return {
    /** A new task may start in `project`: it is this account's own, and its defaults have settled. */
    newTaskAllowed: project !== null && !sharedEnvironment,
    newTaskReady:
      project !== null &&
      !sharedEnvironment &&
      (model.fixture !== null || defaults.defaultWorkspaceModeSettled),
    send: (resolution: FocusTargetResolution, newTask: boolean, text: string) => {
      if (resolution.kind === "send") return toTask(resolution.ref, text);
      if (resolution.kind === "newTask" || (resolution.kind === "choose" && newTask)) {
        return toNewTask(text);
      }
      return Promise.resolve<FocusSendOutcome>({ ok: false, reason: "failed" });
    },
  };
}
