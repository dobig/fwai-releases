import type { ChatMessageAttachment } from "@t3tools/contracts";
import { useEffect, useEffectEvent, useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { blobUrl } from "./chatBlobUrls";

// fwai: attachments from this device's chat store (plan §5).

export type LocalAttachmentState =
  | { readonly status: "loading" }
  | { readonly status: "saved"; readonly url: string }
  | { readonly status: "expired" }
  | { readonly status: "unavailable" };

/**
 * Reads a message's attachments from this device; `download` (opening it) fetches one not here
 * yet from the relay and keeps it. Nothing is kept unless it is opened.
 */
export function useLocalAttachmentReader(conversationId: string, seq: number) {
  const read = useAtomCommand(chat.localAttachment, { reportFailure: false });
  return async (
    attachment: ChatMessageAttachment,
    download = true,
  ): Promise<LocalAttachmentState> => {
    const result = await read({ conversationId, seq, attachment, download });
    if (result._tag !== "Success") return { status: "unavailable" };
    const value = result.value;
    if (value.status === "expired") return { status: "expired" };
    if (value.status === "gone" || value.status === "remote") return { status: "unavailable" };
    const data = value.data;
    const blob =
      data instanceof Blob
        ? data
        : data instanceof Uint8Array
          ? new Blob([data as Uint8Array<ArrayBuffer>], { type: attachment.mimeType })
          : null;
    const url = blob === null ? null : blobUrl(value.scope, attachment.id, blob);
    return url === null ? { status: "unavailable" } : { status: "saved", url };
  };
}

/** One attachment's reader; see `useLocalAttachmentReader`. */
export function useLocalAttachment(
  conversationId: string,
  seq: number,
  attachment: ChatMessageAttachment,
) {
  const read = useLocalAttachmentReader(conversationId, seq);
  return (download = true) => read(attachment, download);
}

/** An image as this device has it, read once it shows. */
export function useLocalImage(
  conversationId: string,
  seq: number,
  attachment: ChatMessageAttachment,
  /** False: read only when asked (a file card the relay still has). */
  eager = true,
) {
  const read = useLocalAttachment(conversationId, seq, attachment);
  const [state, setState] = useState<LocalAttachmentState>({
    status: eager ? "loading" : "unavailable",
  });
  const load = useEffectEvent((done: (next: LocalAttachmentState) => void) => {
    if (eager) void read().then(done);
  });
  // Keyed by its attachment where it is used, so one image reads once.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the device's store (and the relay) for the image shown
  useEffect(() => {
    let live = true;
    load((next) => {
      if (live) setState(next);
    });
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/**
 * An image shown in a message: this device's copy when it was opened before, never fetched just
 * to show it (opening the preview keeps it, `useLocalAttachmentReader`).
 */
export function useKeptImage(
  conversationId: string,
  seq: number,
  attachment: ChatMessageAttachment,
) {
  const read = useLocalAttachment(conversationId, seq, attachment);
  const [state, setState] = useState<LocalAttachmentState>({ status: "loading" });
  const look = useEffectEvent((done: (next: LocalAttachmentState) => void) => {
    void read(false).then(done);
  });
  // Keyed by its attachment where it is used, so one image looks once.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- looks in the device's store for the image shown
  useEffect(() => {
    let live = true;
    look((next) => {
      if (live) setState(next);
    });
    return () => {
      live = false;
    };
  }, []);
  return state;
}

/** Saves a blob URL to disk under the file's name. */
export function downloadUrl(url: string, name: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  anchor.click();
}
