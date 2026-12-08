import type { ChatAttachmentLink } from "@t3tools/contracts";

/**
 * A message's attachment links as a client read them: `null` until the relay answers, and
 * `failed` when it could not be asked (offline, an account switch meanwhile). A failed read says
 * nothing of the files, unlike an answer that leaves one out.
 */
export interface ChatAttachmentLinksRead {
  readonly links: ReadonlyMap<string, ChatAttachmentLink> | null;
  readonly failed: boolean;
}

export const CHAT_ATTACHMENT_LINKS_LOADING: ChatAttachmentLinksRead = {
  links: null,
  failed: false,
};

/**
 * Where an attachment stands on the relay: `linked` (its link is in `link`), `gone` only when the
 * relay answered without it, `unknown` when it could not be asked. Only `gone` is a dead end:
 * opening an `unknown` one asks the relay again, and keeps it on this device when it has it.
 */
export function chatAttachmentRelayState(
  read: ChatAttachmentLinksRead,
  id: string,
):
  | { readonly status: "loading" }
  | { readonly status: "linked"; readonly link: ChatAttachmentLink }
  | { readonly status: "gone" }
  | { readonly status: "unknown" } {
  if (read.failed) return { status: "unknown" };
  if (read.links === null) return { status: "loading" };
  const link = read.links.get(id);
  return link === undefined ? { status: "gone" } : { status: "linked", link };
}

/**
 * How long a link must still last when a player opens a video or a save starts: a player reads
 * ranges again as it seeks, and an expired link ends playback (plan §4.1).
 */
export const CHAT_VIDEO_LINK_MIN_REMAINING_MS = 30 * 60_000;
