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

/** Reads one attachment from this device, keeping it there when it came from the relay. */
export function useLocalAttachment(
  conversationId: string,
  seq: number,
  attachment: ChatMessageAttachment,
) {
  const read = useAtomCommand(chat.localAttachment, { reportFailure: false });
  return async (): Promise<LocalAttachmentState> => {
    const result = await read({ conversationId, seq, attachment });
    if (result._tag !== "Success") return { status: "unavailable" };
    const value = result.value;
    if (value.status === "expired") return { status: "expired" };
    if (value.status === "gone") return { status: "unavailable" };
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

/** Saves a blob URL to disk under the file's name. */
export function downloadUrl(url: string, name: string) {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  anchor.click();
}
