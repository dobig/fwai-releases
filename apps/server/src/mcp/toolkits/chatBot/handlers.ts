import { agentFacingMcpText } from "@t3tools/shared/fwaiMcpNames";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { chatAttachmentsRoot, deliveryFolder } from "../../../chatBot/ChatBotAttachmentFiles.ts";
import { checkReplyFiles } from "../../../chatBot/ChatBotReplyFiles.ts";
import { deliveryScreenshots } from "../../../chatBot/chatBotScreenshots.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import { groupChatWorkspaceRoot } from "../../fwai/groupChatGate.ts";
import { readChatAttachment } from "../../../chatBot/ChatBotAttachments.ts";
import * as ChatBotBindings from "../../../chatBot/ChatBotBindings.ts";
import * as ChatBotService from "../../../chatBot/ChatBotService.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChatBotToolkit } from "./tools.ts";

const handlers = {
  // Recorded for the reply, not sent: a read as far as the thread is concerned.
  fwai_chat_mention: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "fwai_chat_mention");
      const service = yield* ChatBotService.ChatBotService;
      return yield* service.mention({
        threadId: thread.thread.threadId,
        botDeliveryId: scope.fwaiRun?.botDeliveryId,
        subagent: thread.thread.subagent === true,
        bots: input.bots,
      });
    }),
  ),
  fwai_chat_history: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* ChatBotService.ChatBotService;
      return yield* service.history({
        originBotDeliveryId: scope.fwaiRun?.originBotDeliveryId,
        before: input.before,
        limit: input.limit,
      });
    }),
  ),
  fwai_chat_group_read: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* ChatBotService.ChatBotService;
      return yield* service.groupRead({ originBotDeliveryId: scope.fwaiRun?.originBotDeliveryId });
    }),
  ),
  fwai_permission_request: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(
        scope,
        "fwai_permission_request",
      );
      const service = yield* ChatBotService.ChatBotService;
      const answer = yield* service.requestPermissions({
        botDeliveryId: scope.fwaiRun?.botDeliveryId,
        subagent: thread.thread.subagent === true,
        permissions: input.permissions,
        reason: input.reason,
      });
      // Agents call tools by the names they see.
      return { ...answer, message: agentFacingMcpText(answer.message) };
    }),
  ),
  fwai_chat_add_bot: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "fwai_chat_add_bot");
      const bindings = yield* ChatBotBindings.ChatBotBindings;
      return yield* bindings.addByBot({
        botDeliveryId: scope.fwaiRun?.botDeliveryId,
        subagent: thread.thread.subagent === true,
        threadId: input.threadId,
        name: input.name,
        callerRuntimeMode: scope.fwaiRun?.groupChat?.runtimeMode,
        permissions: input.permissions,
      });
    }),
  ),
  fwai_chat_attachment: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      return yield* readChatAttachment({
        originBotDeliveryId: scope.fwaiRun?.originBotDeliveryId,
        attachmentId: input.id,
        directory: chatAttachmentsRoot(path, config.stateDir),
      });
    }),
  ),
  // Recorded for the reply like a mention; the files are checked here, then read and uploaded one
  // at a time under the delivery's lock, so a bad one is said now.
  fwai_chat_attach: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "fwai_chat_attach");
      const service = yield* ChatBotService.ChatBotService;
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const deliveryId = scope.fwaiRun?.botDeliveryId;
      const request = {
        threadId: thread.thread.threadId,
        botDeliveryId: deliveryId,
        subagent: thread.thread.subagent === true,
      };
      // Refused before any file is read when the delivery is not this run's, or no longer open.
      if (
        deliveryId === undefined ||
        request.subagent ||
        !(yield* service.isDeliveryActive(deliveryId))
      ) {
        return yield* service.attach({ ...request, files: [] });
      }
      const checkout = yield* groupChatWorkspaceRoot(
        scope,
        yield* Effect.serviceOption(ProjectStore.ProjectStoreV2),
      );
      const folder = deliveryFolder(path, chatAttachmentsRoot(path, config.stateDir), deliveryId);
      const worktrees = yield* service.deliveryWorktrees(thread.thread.threadId, deliveryId);
      const files = yield* checkReplyFiles(input.paths, {
        directories: [
          ...(checkout === undefined ? [] : [checkout]),
          ...(folder === null ? [] : [folder]),
          ...worktrees,
        ],
        files: deliveryScreenshots(deliveryId),
      });
      const result = yield* service.attach({ ...request, files });
      return {
        attached: result.attached.map((file) => ({
          name: file.name,
          kind: file.kind,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        })),
        uploadsLeft: result.uploadsLeft,
      };
    }),
  ),
  // Changes only how the group shows the bot's own messages, never the thread.
  fwai_chat_resolve: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "fwai_chat_resolve");
      const service = yield* ChatBotService.ChatBotService;
      return yield* service.resolve({
        botDeliveryId: scope.fwaiRun?.botDeliveryId,
        subagent: thread.thread.subagent === true,
        seqs: input.seqs,
      });
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof ChatBotToolkit.tools>;

export const layer = McpToolAccess.toLayer(ChatBotToolkit, handlers);
