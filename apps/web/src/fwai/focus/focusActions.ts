// fwai: what Focus does to tasks. Each answer, settle and send goes through the same commands the
// thread view uses, or through the dev fixture when it feeds Focus.
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { focusApprovalAccess } from "@t3tools/client-runtime/fwai/focus/focusApprovals";
import {
  createFocusBatchResponder,
  type FocusBatchTarget,
} from "@t3tools/client-runtime/fwai/focus/focusBatch";
import type { FocusTargetResolution } from "@t3tools/client-runtime/fwai/focus/focusTarget";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { type AtomCommandResult, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import type {
  EnvironmentId,
  ModelSelection,
  ProjectId,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RuntimeRequestId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { msg, useGT } from "gt-react";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { useContext } from "react";

import { showThreadUndoNotice } from "../../hooks/showThreadUndoNotice";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { newMessageId, newThreadId } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { resolveProjectDefaultProviderModelSelection } from "../../providerInstances";
import { readThreadShell, readThreadShells } from "../../state/entities";
import { environmentServerConfigsAtom } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import {
  focusAccessAtom,
  type FocusFixture,
  focusFixtureAtom,
  focusPendingRequestsAtom,
  focusProjectsAtom,
} from "./focusState";
import { focusDispatchMode } from "./focusView";

type Result<A = unknown> = AtomCommandResult<A, unknown>;

export type FocusSendTarget = Extract<FocusTargetResolution, { kind: "send" | "newTask" }>;

const failure = (message: string): Result<never> => AsyncResult.fail(new Error(message));

/** A failed command's cause, as the failure of a command with another success value. */
const failed = (result: Extract<Result, { readonly _tag: "Failure" }>): Result<never> =>
  AsyncResult.failure(result.cause);

const batchKey = (target: FocusBatchTarget) =>
  JSON.stringify([target.ref.environmentId, target.ref.threadId, target.requestId]);

function makeBatchResponder(fixture: FocusFixture | null) {
  /** Why each target's last answer failed, for its card to show. */
  const failures = new Map<string, Result>();
  const responder = createFocusBatchResponder({
    respond: async (target, decision) => {
      const value = {
        environmentId: target.ref.environmentId,
        input: { threadId: target.ref.threadId, requestId: target.requestId, decision },
      };
      const result =
        fixture === null
          ? await runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, value, {
              reportFailure: false,
            })
          : await fixture.respondToApproval(appAtomRegistry, value);
      if (result._tag === "Success") failures.delete(batchKey(target));
      else failures.set(batchKey(target), result);
      return result;
    },
    current: (target) => {
      const approval = appAtomRegistry
        .get(focusPendingRequestsAtom(target.ref))
        ?.approvals.find((entry) => entry.requestId === target.requestId);
      if (approval === undefined) return null;
      const access = focusApprovalAccess(
        appAtomRegistry.get(focusAccessAtom(target.ref)),
        target.requestId,
      );
      return { approval, access };
    },
  });
  return { ...responder, failure: (target: FocusBatchTarget) => failures.get(batchKey(target)) };
}

let liveResponder: ReturnType<typeof makeBatchResponder> | null = null;
const fixtureResponders = new WeakMap<FocusFixture, ReturnType<typeof makeBatchResponder>>();

/** One responder per source, so a second tap sees the requests the first is still answering. */
export function focusBatchResponder(fixture: FocusFixture | null) {
  if (fixture === null) return (liveResponder ??= makeBatchResponder(null));
  let responder = fixtureResponders.get(fixture);
  if (responder === undefined) {
    responder = makeBatchResponder(fixture);
    fixtureResponders.set(fixture, responder);
  }
  return responder;
}

export function useFocusActions() {
  const registry = useContext(RegistryContext);
  const fixture = useAtomValue(focusFixtureAtom);
  const gt = useGT();
  const respondToApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const { settleThread } = useThreadActions();
  const followUpBehavior = useClientSettings((settings) => settings.followUpBehavior);

  const approve = (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ): Promise<Result> => {
    const value = {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId, decision },
    };
    return fixture === null ? respondToApproval(value) : fixture.respondToApproval(registry, value);
  };

  const answer = (
    ref: ScopedThreadRef,
    requestId: RuntimeRequestId,
    answers: ProviderUserInputAnswers,
  ): Promise<Result> => {
    const value = {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId, answers },
    };
    return fixture === null
      ? respondToUserInput(value)
      : fixture.respondToUserInput(registry, value);
  };

  /** Settles like the sidebar does; settles made together share one undo. */
  const settle = async (ref: ScopedThreadRef): Promise<Result> => {
    if (fixture === null) return settleThread(ref);
    const claim = ThreadUndo.begin("settle", scopedThreadKey(ref));
    const result = fixture.setSettled(registry, ref, true);
    if (result._tag !== "Success") {
      claim.finish();
      return result;
    }
    showThreadUndoNotice({
      action: "Settled",
      claim,
      undo: async () => fixture.setSettled(registry, ref, false),
      failureTitle: msg("Failed to undo settle"),
    });
    return result;
  };

  /** Sends `text` to a task, or starts a new task with it; succeeds with the task's ref. */
  const send = async (target: FocusSendTarget, text: string): Promise<Result<ScopedThreadRef>> => {
    if (fixture !== null) {
      return target.kind === "send"
        ? fixture.send(registry, { kind: "task", ref: target.ref, text })
        : fixture.send(registry, { ...target, text });
    }
    const createdAt = new Date().toISOString();
    const message = { messageId: newMessageId(), role: "user" as const, text, attachments: [] };
    if (target.kind === "send") {
      const shell = readThreadShell(target.ref);
      if (shell === null) return failure(gt`This task is no longer available.`);
      const result = await startTurn({
        environmentId: target.ref.environmentId,
        input: {
          threadId: target.ref.threadId,
          message,
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          createdAt,
          dispatchMode: focusDispatchMode(shell.runtime, followUpBehavior),
        },
      });
      return result._tag === "Success" ? AsyncResult.success(target.ref) : failed(result);
    }
    const launch = resolveNewTaskLaunch(registry.get(focusProjectsAtom), target, registry);
    if (launch === null) return failure(gt`This project has no model to start a task with.`);
    if (launch.worktree) {
      const approval = await ensureWorktreeLayoutApproved({
        environmentId: target.environmentId,
        projectId: target.projectId,
        projectTitle: launch.project.title,
      });
      if (approval.status === "cancelled") return failure(gt`Not sent.`);
      if (approval.status === "blocked") return failure(approval.message);
    }
    const threadId = newThreadId();
    const baseBranch = readWorktreeBaseBranch(launch.project);
    const result = await startTurn({
      environmentId: target.environmentId,
      input: {
        threadId,
        message,
        modelSelection: launch.modelSelection,
        titleSeed: text.slice(0, 80),
        runtimeMode: launch.runtimeMode,
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: target.projectId,
            title: text.slice(0, 80),
            modelSelection: launch.modelSelection,
            runtimeMode: launch.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt,
          },
          ...(launch.worktree
            ? {
                prepareWorktree: {
                  projectCwd: launch.project.workspaceRoot,
                  ...(baseBranch === "" ? {} : { plainProjectBaseBranch: baseBranch }),
                  ...(launch.startFromOrigin ? { startFromOrigin: true } : {}),
                },
                runSetupScript: true,
              }
            : {}),
        },
        createdAt,
      },
    });
    return result._tag === "Success"
      ? AsyncResult.success({ environmentId: target.environmentId, threadId })
      : failed(result);
  };

  return { approve, answer, settle, send };
}

/** A new task's model, run mode and workspace, as a new thread in the project starts with them. */
function resolveNewTaskLaunch(
  projects: ReadonlyArray<EnvironmentProject>,
  target: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  registry: AtomRegistry.AtomRegistry,
) {
  const project = projects.find(
    (candidate) =>
      candidate.environmentId === target.environmentId && candidate.id === target.projectId,
  );
  const config = registry.get(environmentServerConfigsAtom).get(target.environmentId);
  if (project === undefined || config === undefined) return null;
  const { settings, providers } = config;
  const projectSettings = resolveProjectSettings(settings, project.id, project);
  const configured = projectSettings.settings.defaultModelSelection ?? null;
  const resolved = resolveNewThreadModelSelection({
    defaultSelection:
      configured ?? resolveProjectDefaultProviderModelSelection(providers, settings, project.id),
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId: project.id,
    now: Date.now(),
  });
  const modelSelection: ModelSelection | null = resolved.selection;
  if (modelSelection === null) return null;
  const envMode = resolveNewThreadEnvMode({
    projectSettings: resolveProjectSettings(settings, project.id, project, null),
    workspaceRoot: project.workspaceRoot,
    newProjectsRoot: config.newProjectsRoot,
    projectHasThreads: readThreadShells().some(
      (thread) => thread.environmentId === project.environmentId && thread.projectId === project.id,
    ),
  });
  return {
    project,
    modelSelection,
    runtimeMode: projectSettings.settings.defaultRuntimeMode,
    worktree: envMode === "worktree",
    startFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
  };
}
