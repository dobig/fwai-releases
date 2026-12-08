import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { chatAttachmentsRoot } from "../../../chatBot/ChatBotAttachmentFiles.ts";
import { readChatAttachment } from "../../../chatBot/ChatBotAttachments.ts";
import * as ChatBotService from "../../../chatBot/ChatBotService.ts";
import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ChatBotToolkit } from "./tools.ts";

const handlers = {
  // Recorded for the reply, not sent: a read as far as the thread is concerned.
  t3_chat_mention: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, "t3_chat_mention");
      const service = yield* ChatBotService.ChatBotService;
      return yield* service.mention({
        threadId: thread.thread.threadId,
        botDeliveryId: scope.fwaiRun?.botDeliveryId,
        subagent: thread.thread.subagent === true,
        bots: input.bots,
      });
    }),
  ),
  t3_chat_history: McpToolAccess.readsAsCaller((input) =>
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
  t3_chat_attachment: McpToolAccess.readsAsCaller((input) =>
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
} satisfies McpToolAccess.Handlers<typeof ChatBotToolkit.tools>;

export const layer = McpToolAccess.toLayer(ChatBotToolkit, handlers);
