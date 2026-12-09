import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

// fwai: images, videos and files on chat messages. The relay keeps the bytes in R2 and decides
// each file's type from its contents; clients upload first, then send the message naming them.

/** Images are shown inline, so they stay smaller than other files. */
const CHAT_ATTACHMENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const CHAT_ATTACHMENT_FILE_MAX_BYTES = 20 * 1024 * 1024;
/** Played from the relay's link, never kept unless saved; same cap as a thread's files. */
export const CHAT_ATTACHMENT_VIDEO_MAX_BYTES = 50 * 1024 * 1024;
/** The largest upload of any type: the relay's declared-length check. */
export const CHAT_ATTACHMENT_UPLOAD_MAX_BYTES = Math.max(
  CHAT_ATTACHMENT_IMAGE_MAX_BYTES,
  CHAT_ATTACHMENT_FILE_MAX_BYTES,
  CHAT_ATTACHMENT_VIDEO_MAX_BYTES,
);
export const CHAT_ATTACHMENTS_PER_MESSAGE_MAX = 10;
const CHAT_ATTACHMENT_NAME_MAX_LENGTH = 200;
/** A download link works this long; clients ask again after. */
export const CHAT_ATTACHMENT_LINK_TTL_SECONDS = 10 * 60;
/** A video's link outlives a viewing: a player re-reads ranges as it seeks. */
export const CHAT_ATTACHMENT_VIDEO_LINK_TTL_SECONDS = 60 * 60;
/** Uploads no message has claimed are deleted after this. */
export const CHAT_ATTACHMENT_PENDING_TTL_SECONDS = 24 * 60 * 60;
/** Uploads one account may hold unsent at once. */
export const CHAT_ATTACHMENT_PENDING_MAX = 30;
/** Links one request may ask for: a page of messages' worth. */
const CHAT_ATTACHMENT_LINKS_MAX = 100;

/** Shown inline; the relay checks the bytes are one of these. */
export const CHAT_ATTACHMENT_IMAGE_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
} as const;

/**
 * Played in the app; still `kind: "file"` on the wire, so older clients, which decode `kind`
 * strictly, show a file.
 */
export const CHAT_ATTACHMENT_VIDEO_TYPES = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
} as const;

/**
 * Documents the relay can recognize by their bytes. Office files only in their macro-free forms;
 * no archives, whose contents the relay cannot look into.
 */
export const CHAT_ATTACHMENT_DOCUMENT_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;

/**
 * Text, served as `text/plain`. A download keeps its name, so nothing a browser or OS renders or
 * runs when opened: no markup (html, xml, svg), scripts with a default handler (js, py, rb, sh,
 * bat, ps1, jsx) or shortcuts (url, webloc, desktop).
 */
export const CHAT_ATTACHMENT_TEXT_EXTENSIONS = [
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "log",
  "yaml",
  "yml",
  "toml",
  "ini",
  "css",
  "ts",
  "tsx",
  "go",
  "rs",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "sql",
  "diff",
  "patch",
] as const;

/** For file pickers: every extension the relay takes, dotted. */
export const CHAT_ATTACHMENT_ACCEPT = [
  ...Object.keys(CHAT_ATTACHMENT_IMAGE_TYPES),
  ...Object.keys(CHAT_ATTACHMENT_VIDEO_TYPES),
  ...Object.keys(CHAT_ATTACHMENT_DOCUMENT_TYPES),
  ...CHAT_ATTACHMENT_TEXT_EXTENSIONS,
].map((extension) => `.${extension}`);

/** The lower-cased extension of a file name, without the dot; "" when it has none. */
export const chatAttachmentExtension = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 || dot === name.length - 1 ? "" : name.slice(dot + 1).toLowerCase();
};

/** Whether the relay would take a file by this name at all; it still checks the bytes. */
export const chatAttachmentNameAllowed = (name: string): boolean => {
  const extension = chatAttachmentExtension(name);
  return (
    extension in CHAT_ATTACHMENT_IMAGE_TYPES ||
    extension in CHAT_ATTACHMENT_VIDEO_TYPES ||
    extension in CHAT_ATTACHMENT_DOCUMENT_TYPES ||
    (CHAT_ATTACHMENT_TEXT_EXTENSIONS as ReadonlyArray<string>).includes(extension)
  );
};

// Bidi overrides would let `photo\u202Egnp.exe` read as `photoexe.png`.
const UNSAFE_NAME_CHARACTERS = /[\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/**
 * The name shown and downloaded as: no path, no control or direction characters, bounded. The
 * relay cleans every upload's name; an environment cleans its own first, so a long one fits the
 * upload's query.
 */
export const cleanAttachmentName = (raw: string): string | null => {
  const base = raw.split(/[/\\]/u).at(-1) ?? "";
  const cleaned = base.replace(UNSAFE_NAME_CHARACTERS, "").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return null;
  if (cleaned.length <= CHAT_ATTACHMENT_NAME_MAX_LENGTH) return cleaned;
  const extension = chatAttachmentExtension(cleaned);
  const suffix = extension === "" ? "" : `.${extension}`;
  return `${cleaned.slice(0, CHAT_ATTACHMENT_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
};

/** For list lines, which carry only kind and name. */
export const chatAttachmentNameIsVideo = (name: string): boolean =>
  chatAttachmentExtension(name) in CHAT_ATTACHMENT_VIDEO_TYPES;

/** A video the relay recognized: a file whose stored type is video. */
export const chatAttachmentIsVideo = (attachment: {
  readonly kind: string;
  readonly mimeType: string;
}): boolean => attachment.kind === "file" && attachment.mimeType.startsWith("video/");

/** The most a file by this name may weigh. */
export const chatAttachmentMaxBytes = (name: string): number => {
  const extension = chatAttachmentExtension(name);
  if (extension in CHAT_ATTACHMENT_IMAGE_TYPES) return CHAT_ATTACHMENT_IMAGE_MAX_BYTES;
  if (extension in CHAT_ATTACHMENT_VIDEO_TYPES) return CHAT_ATTACHMENT_VIDEO_MAX_BYTES;
  return CHAT_ATTACHMENT_FILE_MAX_BYTES;
};

export const ChatFileId = TrimmedNonEmptyString.check(Schema.isMaxLength(36));
export type ChatFileId = typeof ChatFileId.Type;

export const ChatFileKind = Schema.Literals(["image", "file"]);
export type ChatFileKind = typeof ChatFileKind.Type;

export const ChatFileName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(CHAT_ATTACHMENT_NAME_MAX_LENGTH),
);

/** An image or file on a message, as the relay recognized it. */
export const ChatMessageAttachment = Schema.Struct({
  id: ChatFileId,
  kind: ChatFileKind,
  name: Schema.String,
  /** Decided by the relay from the bytes, never from the uploader. */
  mimeType: Schema.String,
  sizeBytes: NonNegativeInt,
  /** Images whose header the relay could read. */
  width: Schema.optional(NonNegativeInt),
  height: Schema.optional(NonNegativeInt),
});
export type ChatMessageAttachment = typeof ChatMessageAttachment.Type;

/** How the message list sums one up when a message has no text. */
export const ChatAttachmentPreview = Schema.Struct({
  kind: ChatFileKind,
  name: Schema.String,
});
export type ChatAttachmentPreview = typeof ChatAttachmentPreview.Type;

/** `POST /v1/chat/conversations/:id/attachments?name=…` with the raw bytes as the body. */
export const RelayChatAttachmentUploadQuery = Schema.Struct({ name: ChatFileName });
export type RelayChatAttachmentUploadQuery = typeof RelayChatAttachmentUploadQuery.Type;

export const RelayChatAttachmentUploadResponse = Schema.Struct({
  attachment: ChatMessageAttachment,
  /** Deleted then unless a message names it first. */
  expiresAt: IsoDateTime,
});
export type RelayChatAttachmentUploadResponse = typeof RelayChatAttachmentUploadResponse.Type;

export const RelayChatAttachmentLinksRequest = Schema.Struct({
  ids: Schema.Array(ChatFileId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CHAT_ATTACHMENT_LINKS_MAX),
  ),
});
export type RelayChatAttachmentLinksRequest = typeof RelayChatAttachmentLinksRequest.Type;

/** A download link for one reader; it needs no credential and stops working at `expiresAt`. */
export const ChatAttachmentLink = Schema.Struct({
  id: ChatFileId,
  url: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type ChatAttachmentLink = typeof ChatAttachmentLink.Type;

/** Links for the attachments the caller may read; the rest are left out, without why. */
export const RelayChatAttachmentLinksResponse = Schema.Struct({
  links: Schema.Array(ChatAttachmentLink),
});
export type RelayChatAttachmentLinksResponse = typeof RelayChatAttachmentLinksResponse.Type;

/** A group AI's link to an attachment its delivery may read. */
export const RelayChatBotAttachmentResponse = Schema.Struct({
  attachment: ChatMessageAttachment,
  /** The message it is on. */
  seq: NonNegativeInt,
  url: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
  /** History calls this delivery has left; attachments draw on the same budget. */
  callsLeft: NonNegativeInt,
});
export type RelayChatBotAttachmentResponse = typeof RelayChatBotAttachmentResponse.Type;

/** `GET` it without credentials: the token says who may read what until when. */
export const RELAY_CHAT_ATTACHMENT_FILE_ROUTE = "/v1/chat/files";
