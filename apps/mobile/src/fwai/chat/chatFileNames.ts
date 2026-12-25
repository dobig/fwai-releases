import {
  CHAT_ATTACHMENT_IMAGE_TYPES,
  CHAT_ATTACHMENT_VIDEO_TYPES,
  chatAttachmentExtension,
  chatAttachmentNameIsVideo,
} from "@t3tools/contracts";

// fwai: attachment names as file names on the phone (APFS, ext4 and f2fs allow 255 bytes).

const NAME_MAX_BYTES = 200;
const encoder = new TextEncoder();

/** A name the file system takes: no separators or controls, at most 200 UTF-8 bytes, extension kept. */
export function fileName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f/\\]/gu, "_").trim() || "file";
  if (encoder.encode(clean).length <= NAME_MAX_BYTES) return clean;
  const dot = clean.lastIndexOf(".");
  const extension = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : "";
  let stem = Array.from(clean.slice(0, clean.length - extension.length));
  while (stem.length > 0 && encoder.encode(stem.join("") + extension).length > NAME_MAX_BYTES) {
    stem = stem.slice(0, -1);
  }
  return `${stem.join("")}${extension}`;
}

/**
 * A picked video's name the relay takes: the picker's, unless its extension is not a video one
 * (then the exported file's). Never `.jpg`, as a photo's name becomes when it is not an image.
 */
export function videoName(pickedName: string | null | undefined, uri: string): string {
  const name = pickedName || uri.split("/").at(-1) || "video.mp4";
  if (chatAttachmentNameIsVideo(name)) return name;
  const fromUri = chatAttachmentExtension(uri.split(/[?#]/u)[0] ?? "");
  if (!(fromUri in CHAT_ATTACHMENT_VIDEO_TYPES)) return name;
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.${fromUri}`;
}

/** A photo's name the relay takes: the picker's, unless it is HEIC or missing (exported as JPEG). */
export function photoName(fileName: string | null | undefined, uri: string): string {
  const name = fileName ?? uri.split("/").at(-1) ?? "photo.jpg";
  if (chatAttachmentExtension(name) in CHAT_ATTACHMENT_IMAGE_TYPES) return name;
  const fromUri = chatAttachmentExtension(uri);
  const extension = fromUri in CHAT_ATTACHMENT_IMAGE_TYPES ? fromUri : "jpg";
  const dot = name.lastIndexOf(".");
  return `${dot > 0 ? name.slice(0, dot) : name}.${extension}`;
}
