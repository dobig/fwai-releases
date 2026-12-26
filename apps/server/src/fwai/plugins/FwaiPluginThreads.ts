// fwai: the threads a plugin's bridge reads and writes, as the owner would in the app. Only
// listed threads: no subagents, side chats or scheduled task threads (their own lane). New threads
// ask before commands and file changes.
import {
  CommandId,
  type FwaiPluginError,
  isListedThreadLineage,
  MessageId,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { pluginError } from "./pluginStore.ts";

export interface PluginThreadEntry {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly updatedAt?: string;
}

export interface PluginThreadMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

export class FwaiPluginThreads extends Context.Service<
  FwaiPluginThreads,
  {
    readonly list: (
      limit: number,
    ) => Effect.Effect<ReadonlyArray<PluginThreadEntry>, FwaiPluginError>;
    readonly messages: (
      threadId: ThreadId,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<PluginThreadMessage>, FwaiPluginError>;
    readonly create: (
      projectId: ProjectId,
      message: string,
    ) => Effect.Effect<ThreadId, FwaiPluginError>;
    readonly send: (threadId: ThreadId, text: string) => Effect.Effect<ThreadId, FwaiPluginError>;
  }
>()("t3/fwai/plugins/FwaiPluginThreads") {}

const failed = (message: string) => (cause: unknown) =>
  Effect.logWarning("plugin thread bridge failed", { cause }).pipe(
    Effect.andThen(Effect.fail(pluginError("unsupported", message))),
  );

const firstLine = (text: string) => {
  const line = text.split(/\r?\n/u, 1)[0]?.trim() ?? "";
  return [...line].slice(0, 80).join("") || "Plugin";
};

const isPluginThread = (shell: OrchestrationV2ThreadShell | null) =>
  shell !== null &&
  isListedThreadLineage(shell.lineage) &&
  (shell as { readonly fwaiScheduledTaskId?: unknown }).fwaiScheduledTaskId == null;

export const layer = Layer.effect(
  FwaiPluginThreads,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const random = yield* SecureRandom.SecureRandom;

    const list = Effect.fn("FwaiPluginThreads.list")(function* (limit: number) {
      // Newest first from the thread index; shells only for a page at a time.
      const candidates = yield* threads
        .listProjectThreads({ includeSubagents: false })
        .pipe(Effect.catch(failed("Threads could not be listed.")));
      const listed: Array<PluginThreadEntry> = [];
      for (let start = 0; start < candidates.length && listed.length < limit; start += limit) {
        const page = candidates.slice(start, start + limit);
        const snapshot = yield* threads
          .getShellSnapshot({ location: "active", threadIds: page.map(({ id }) => id) })
          .pipe(Effect.catch(failed("Threads could not be listed.")));
        const shells = new Map(snapshot.threads.map((shell) => [shell.id, shell]));
        for (const thread of page) {
          if (listed.length === limit || !isPluginThread(shells.get(thread.id) ?? null)) continue;
          listed.push({
            id: thread.id,
            projectId: thread.projectId,
            title: thread.title,
            updatedAt: DateTime.formatIso(thread.updatedAt),
          });
        }
      }
      return listed;
    });

    const messages = Effect.fn("FwaiPluginThreads.messages")(function* (
      threadId: ThreadId,
      limit: number,
    ) {
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.catch(failed("The thread could not be read.")));
      if (!isPluginThread(shell)) return yield* pluginError("not_found", "No such thread.");
      const page = yield* threads
        .getTimelinePage(threadId, {
          beforePosition: Number.POSITIVE_INFINITY,
          limit,
          view: "messages",
        })
        .pipe(Effect.catch(failed("The thread could not be read.")));
      return page.items.flatMap(({ item }): ReadonlyArray<PluginThreadMessage> =>
        item.type === "user_message"
          ? [{ role: "user", text: item.text }]
          : item.type === "assistant_message"
            ? [{ role: "assistant", text: item.text }]
            : [],
      );
    });

    const create = Effect.fn("FwaiPluginThreads.create")(function* (
      projectId: ProjectId,
      message: string,
    ) {
      const current = yield* settings.getSettings.pipe(
        Effect.catch(failed("Settings could not be read.")),
      );
      const modelSelection = current.defaultModelSelection ?? current.textGenerationModelSelection;
      const result = yield* launches
        .launch({
          commandId: CommandId.make(yield* random.uuidV4()),
          projectId,
          title: firstLine(message),
          generateTitle: true,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: MessageId.make(yield* random.uuidV4()),
            text: message,
            attachments: [],
          },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.catch(failed("The thread could not be started.")));
      return result.threadId;
    });

    const send = Effect.fn("FwaiPluginThreads.send")(function* (threadId: ThreadId, text: string) {
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.catch(failed("The thread could not be read.")));
      if (shell === null || !isPluginThread(shell)) {
        return yield* pluginError("not_found", "No such thread.");
      }
      yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(yield* random.uuidV4()),
          threadId,
          messageId: MessageId.make(yield* random.uuidV4()),
          text,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.catch(failed("The message could not be sent.")));
      return ThreadId.make(threadId);
    });

    return FwaiPluginThreads.of({ list, messages, create, send });
  }),
);
