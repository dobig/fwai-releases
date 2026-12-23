import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { deliveryFolder, fileInFolder, SAFE_CHAT_ID } from "./ChatBotAttachmentFiles.ts";
import { ChatBotService, ChatBotToolError } from "./ChatBotService.ts";
import { fenceOf } from "./chatBotPrompt.ts";

// fwai: `fwai_chat_attachment`. A group chat run reads a file on a message its delivery may read;
// the relay decides which, as for `fwai_chat_history`, and spends the same per-delivery budget.

/** Text files up to this size come back inline as well as on disk. */
const INLINE_TEXT_MAX_BYTES = 32 * 1024;
/** Saved files older than this are removed the next time any is read. */
const SAVED_FILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface ChatAttachmentRead {
  readonly name: string;
  readonly mimeType: string;
  readonly kind: "image" | "file";
  readonly sizeBytes: number;
  /** The message it is on. */
  readonly seq: number;
  /** Where the bytes were saved; read images and documents from here. */
  readonly path: string;
  /** Small text files, fenced like group messages. */
  readonly text?: string;
  readonly callsLeft: number;
}

const safeFileName = (name: string) =>
  name
    .replaceAll(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^\.+/u, "_")
    .slice(0, 120) || "file";

const removeStale = Effect.fn("ChatBotAttachments.removeStale")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const entries = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
  for (const entry of entries) {
    const dir = path.join(root, entry);
    const info = yield* fs.stat(dir).pipe(Effect.option);
    const modified = info._tag === "Some" ? info.value.mtime : undefined;
    const time = modified?._tag === "Some" ? modified.value.getTime() : undefined;
    if (time !== undefined && now - time > SAVED_FILE_MAX_AGE_MS) {
      yield* fs.remove(dir, { recursive: true }).pipe(Effect.ignore);
    }
  }
});

export const readChatAttachment = Effect.fn("ChatBotAttachments.read")(function* (input: {
  readonly originBotDeliveryId: string | undefined;
  readonly attachmentId: string;
  /** Saved files go in a folder per delivery under this. */
  readonly directory: string;
}) {
  if (input.originBotDeliveryId === undefined) {
    return yield* new ChatBotToolError({
      code: "not_group_chat_run",
      message: "Only a run started from a group chat can read its attachments.",
    });
  }
  const deliveryId = input.originBotDeliveryId;
  const unavailable = (message: string) =>
    new ChatBotToolError({ code: "attachment_unavailable", message });
  if (!SAFE_CHAT_ID.test(input.attachmentId)) {
    return yield* unavailable("No such attachment in the messages this request may read.");
  }
  const path = yield* Path.Path;
  const folder = deliveryFolder(path, input.directory, deliveryId);
  if (folder === null) {
    return yield* new ChatBotToolError({
      code: "not_group_chat_run",
      message: "Only a run started from a group chat can read its attachments.",
    });
  }
  const service = yield* ChatBotService;
  const answer = yield* service.attachmentLink(deliveryId, input.attachmentId);
  if (answer.type === "unreachable") {
    return yield* new ChatBotToolError({
      code: "relay_unavailable",
      message: "fwai Connect cannot be reached right now.",
    });
  }
  if (answer.type === "refused") {
    return yield* new ChatBotToolError(
      answer.code === "history_limit"
        ? { code: "history_limit", message: "This request has read all it may read." }
        : answer.code === "chat_bot_not_found"
          ? {
              code: "attachment_unavailable",
              message: "No such attachment in the messages this request may read.",
            }
          : { code: "delivery_closed", message: "This group chat request is no longer open." },
    );
  }
  const link = answer.value;
  const bytes = yield* service.download(link.url);
  if (bytes === null) {
    return yield* new ChatBotToolError({
      code: "attachment_unavailable",
      message: "This attachment is no longer available.",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  yield* removeStale(input.directory);
  const file = SAFE_CHAT_ID.test(link.attachment.id)
    ? fileInFolder(path, folder, `${link.attachment.id}-${safeFileName(link.attachment.name)}`)
    : null;
  if (file === null) return yield* unavailable("This attachment cannot be saved here.");
  // A cancel removes the delivery's folder; a download that ends after it must not bring it back.
  const gone = unavailable("This group chat request is no longer open.");
  // One step, never interrupted halfway: an interrupt between the write and the second check
  // would leave a file in a folder the cancel already removed.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      if (!(yield* service.isDeliveryActive(deliveryId))) return yield* gone;
      yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fs.writeFile(file, bytes, { mode: 0o600 })),
        Effect.mapError(() => unavailable("Could not save the attachment on this computer.")),
      );
      if (!(yield* service.isDeliveryActive(deliveryId))) {
        yield* fs.remove(folder, { recursive: true }).pipe(Effect.ignore);
        return yield* gone;
      }
    }),
  );
  const inline =
    link.attachment.mimeType === "text/plain" && bytes.length <= INLINE_TEXT_MAX_BYTES
      ? (() => {
          const fence = fenceOf(deliveryId);
          const body = new TextDecoder()
            .decode(bytes)
            .replaceAll(deliveryId, "[delivery id]")
            .replaceAll("<<<", "< < <");
          return `${fence.open}\n${body}\n${fence.close}`;
        })()
      : undefined;
  return {
    name: link.attachment.name,
    mimeType: link.attachment.mimeType,
    kind: link.attachment.kind,
    sizeBytes: link.attachment.sizeBytes,
    seq: link.seq,
    path: file,
    ...(inline === undefined ? {} : { text: inline }),
    callsLeft: link.callsLeft,
  } satisfies ChatAttachmentRead;
});
