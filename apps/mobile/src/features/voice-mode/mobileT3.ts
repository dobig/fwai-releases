/**
 * The voice brain's view of fwai on the phone: every computer the app is connected to,
 * through the same atoms and commands the rest of the app uses. Thread and project ids
 * the brain sees carry their computer: `<environmentId>|<id>`.
 */
import { readWithoutAgentProjects } from "../../fwai/personalAgent/agentProjects"; // fwai:
import { listedEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { T3Error, type VoiceT3, type VoiceThread } from "@t3tools/shared/voice/sessions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { randomUUID } from "expo-crypto";

import { environmentCatalog } from "../../connection/catalog";
import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

const SEPARATOR = "|";

export function scopedId(environmentId: string, id: string): string {
  return `${environmentId}${SEPARATOR}${id}`;
}

function unscope(scoped: string): { environmentId: EnvironmentId; id: string } {
  const at = scoped.indexOf(SEPARATOR);
  if (at < 0) throw new T3Error("这个 session 已经不在了");
  return { environmentId: scoped.slice(0, at) as EnvironmentId, id: scoped.slice(at + 1) };
}

const newCommandId = () => CommandId.make(`voice:${randomUUID()}`);

function computerLabel(environmentId: EnvironmentId): string {
  const presentation = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(environmentId);
  return presentation?.entry.target.label ?? "电脑";
}

function rawThreads(environmentId: EnvironmentId): ReadonlyArray<OrchestrationV2ThreadShell> {
  return appAtomRegistry.get(environmentThreadShells.environmentThreadsAtom(environmentId));
}

function shellOf(scoped: string) {
  const { environmentId, id } = unscope(scoped);
  const shell = rawThreads(environmentId).find((thread) => thread.id === id);
  if (!shell || shell.archivedAt !== null) throw new T3Error("这个 session 已经不在了");
  return { environmentId, shell };
}

async function settle<A>(
  operation: string,
  result: Promise<AsyncResult.AsyncResult<A, unknown>>,
): Promise<A> {
  const settled = await result;
  if (AsyncResult.isSuccess(settled)) return settled.value;
  throw new T3Error(`${operation}失败`);
}

// Atom commands run as effects; their failure becomes the same T3Error as a query's.
async function settleRun<A, E>(operation: string, run: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(run);
  if (Exit.isSuccess(exit)) return exit.value;
  throw new T3Error(`${operation}失败`);
}

async function projection(scoped: string) {
  const { environmentId, id } = unscope(scoped);
  const atom = orchestrationEnvironment.v2.threadProjection({
    environmentId,
    input: { threadId: ThreadId.make(id) },
  });
  return settle("读取 session", executeAtomQuery(appAtomRegistry, atom, { refresh: true }));
}

const toVoiceThread = (
  environmentId: EnvironmentId,
  shell: OrchestrationV2ThreadShell,
  computer: string,
): VoiceThread => ({
  threadId: scopedId(environmentId, shell.id),
  projectId: scopedId(environmentId, shell.projectId),
  title: shell.title,
  status: shell.activityRunStatus ?? shell.status,
  latestRunId: shell.latestRunId,
  itemCount: shell.itemCount,
  updatedAt: DateTime.toEpochMillis(shell.updatedAt),
  computer,
  pendingRequest: shell.pendingRuntimeRequest && {
    id: shell.pendingRuntimeRequest.id,
    kind: shell.pendingRuntimeRequest.kind,
  },
});

/** Keeps every computer's thread list and projects live while voice mode runs. */
export function watchEnvironments(): () => void {
  const releases = [
    appAtomRegistry.mount(environmentThreadShells.threadShellsAtom),
    appAtomRegistry.mount(environmentProjects.projectsAtom),
    appAtomRegistry.mount(environmentPresentations.presentationsAtom),
  ];
  return () => releases.forEach((release) => release());
}

export function environmentIds(): ReadonlyArray<EnvironmentId> {
  return [...listedEnvironmentIds(appAtomRegistry.get(environmentCatalog.catalogValueAtom))];
}

export const mobileT3: VoiceT3 = {
  projects: async () =>
    readWithoutAgentProjects(appAtomRegistry.get(environmentProjects.projectsAtom)).map(
      (project) => ({
        // fwai:
        id: scopedId(project.environmentId, project.id),
        title: project.title,
      }),
    ),

  threads: async () =>
    environmentIds().flatMap((environmentId) => {
      const computer = computerLabel(environmentId);
      return rawThreads(environmentId)
        .filter(
          (thread) =>
            thread.archivedAt === null && thread.lineage.relationshipToParent !== "subagent",
        )
        .map((thread) => toVoiceThread(environmentId, thread, computer));
    }),

  send: async (threadId, text, mode) => {
    const { environmentId, shell } = shellOf(threadId);
    const commandId = newCommandId();
    await settleRun(
      "发送",
      threadEnvironment.startTurn.run(appAtomRegistry, {
        environmentId,
        input: {
          commandId,
          creationSource: "mobile",
          threadId: shell.id,
          message: { messageId: MessageId.make(commandId), role: "user", text, attachments: [] },
          runtimeMode: shell.runtimeMode,
          interactionMode: shell.interactionMode,
          dispatchMode: mode,
        },
      }),
    );
  },

  interrupt: async (threadId) => {
    const { environmentId, shell } = shellOf(threadId);
    await settleRun(
      "停止",
      threadEnvironment.interruptTurn.run(appAtomRegistry, {
        environmentId,
        input: { commandId: newCommandId(), threadId: shell.id },
      }),
    );
  },

  lastExchange: async (threadId) => {
    const { runs, messages } = await projection(threadId);
    const reply = messages.findLast(
      (m) => m.role === "assistant" && !m.streaming && m.text.trim().length > 0,
    );
    if (!reply) return { asked: null, text: null };
    const run = runs.find((r) => r.id === reply.runId);
    const asked = messages.find((m) => m.id === run?.userMessageId)?.text ?? null;
    return { asked, text: reply.text };
  },

  pendingQuestions: async (threadId) => {
    const { runtimeRequests, turnItems } = await projection(threadId);
    const pending = new Set(
      runtimeRequests
        .filter((r) => r.kind === "user_input" && r.status === "pending")
        .map((r) => r.id),
    );
    return turnItems.flatMap((item) =>
      item.type === "user_input_request" && pending.has(item.requestId)
        ? [{ requestId: item.requestId, questions: item.questions }]
        : [],
    );
  },

  respondToApproval: async (threadId, requestId, decision) => {
    const { environmentId, shell } = shellOf(threadId);
    // A vault approval shares the `permission` kind but lets another account use the owner's
    // secret; it is only answered on its card, never by voice.
    const { turnItems } = await projection(threadId);
    if (
      turnItems.some(
        (item) => item.id === requestId && item.type === "secret_request" && item.vault,
      )
    ) {
      throw new T3Error("保险库使用请求不能用语音批准，去 T3 里处理");
    }
    await settleRun(
      "批准",
      threadEnvironment.respondToApproval.run(appAtomRegistry, {
        environmentId,
        input: {
          commandId: newCommandId(),
          threadId: shell.id,
          requestId: RuntimeRequestId.make(requestId),
          decision,
        },
      }),
    );
  },

  launch: async (projectId, message, runtimeMode) => {
    const { environmentId, id } = unscope(projectId);
    const project = appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .find((p) => p.environmentId === environmentId && p.id === id);
    if (!project) throw new T3Error("找不到这个项目");
    if (!project.defaultModelSelection) throw new T3Error("这个项目没有默认模型");
    const commandId = newCommandId();
    const threadId = ThreadId.make(commandId);
    await settleRun(
      "新建 session",
      threadEnvironment.startTurn.run(appAtomRegistry, {
        environmentId,
        input: {
          commandId,
          creationSource: "mobile",
          threadId,
          message: {
            messageId: MessageId.make(commandId),
            role: "user",
            text: message,
            attachments: [],
          },
          titleSeed: [...message.split("\n")[0]!].slice(0, 40).join(""),
          runtimeMode,
          interactionMode: "default",
          bootstrap: {
            createThread: {
              projectId: ProjectId.make(id),
              title: [...message.split("\n")[0]!].slice(0, 40).join(""),
              modelSelection: project.defaultModelSelection,
              runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: new Date().toISOString(),
            },
          },
        },
      }),
    );
    return { threadId: scopedId(environmentId, threadId) };
  },
};
