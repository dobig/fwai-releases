import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";

// fwai: where `t3_chat_attachment` saves a delivery's files, and their removal when it ends.

/** Delivery and attachment ids are the relay's UUIDs; nothing else becomes a path. */
export const SAFE_CHAT_ID = /^[A-Za-z0-9_-]{1,36}$/u;

export const chatAttachmentsRoot = (path: Path.Path, stateDir: string) =>
  path.resolve(stateDir, "chat-attachments");

/** The delivery's folder under `root`, or null for an id that is not one or would leave it. */
export const deliveryFolder = (path: Path.Path, root: string, deliveryId: string) => {
  if (!SAFE_CHAT_ID.test(deliveryId)) return null;
  const resolvedRoot = path.resolve(root);
  const folder = path.resolve(resolvedRoot, deliveryId);
  return folder.startsWith(`${resolvedRoot}${path.sep}`) ? folder : null;
};

/** A file of the delivery's folder, or null for one that would leave it. */
export const fileInFolder = (path: Path.Path, folder: string, fileName: string) => {
  const file = path.resolve(folder, fileName);
  return file.startsWith(`${folder}${path.sep}`) ? file : null;
};

export class ChatBotAttachmentFiles extends Context.Service<
  ChatBotAttachmentFiles,
  {
    /** Removes what the delivery saved; never fails. */
    readonly forget: (deliveryId: string) => Effect.Effect<void>;
  }
>()("t3/chatBot/ChatBotAttachmentFiles") {}

export const layer = Layer.effect(
  ChatBotAttachmentFiles,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = chatAttachmentsRoot(path, config.stateDir);
    return ChatBotAttachmentFiles.of({
      forget: Effect.fn("ChatBotAttachmentFiles.forget")(function* (deliveryId) {
        const folder = deliveryFolder(path, root, deliveryId);
        if (folder === null) return;
        if (!(yield* fs.exists(folder).pipe(Effect.orElseSucceed(() => false)))) return;
        yield* fs.remove(folder, { recursive: true }).pipe(Effect.ignore);
      }),
    });
  }),
);
