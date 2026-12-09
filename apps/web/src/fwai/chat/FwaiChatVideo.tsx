import {
  CHAT_COPY,
  CHAT_VIDEO_LINK_MIN_REMAINING_MS,
  chatAttachmentRelayState,
  chatFailureText,
  chatFileSizeText,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ChatMessageAttachment } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { DownloadIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import { ExpandedImageDialog } from "../../components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../../components/chat/ExpandedImagePreview";
import { MediaVideoPlayer } from "../../components/media/MediaVideoPlayer";
import { downloadMedia } from "../../components/media/mediaContent";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";
import { prepareVideoFirstFrame } from "../../lib/videoFirstFrame";

// Videos on chat messages play from the relay's link and are kept only when saved (plan §6).

const SAVE_VIDEO = msg("Save video");
const SAVE_VIDEO_FAILED = msg("Could not save video");

/** A video's first frame in the composer, from the picked file itself (no network). */
export function DraftVideoPreview(props: { readonly src: string }) {
  return (
    <video
      src={props.src}
      muted
      playsInline
      preload="metadata"
      aria-hidden
      className="size-9 shrink-0 rounded-md bg-black object-cover"
      onLoadedMetadata={(event) => prepareVideoFirstFrame(event.currentTarget)}
    />
  );
}

/**
 * A video in a message: its first frame with a play button, opening the thread's player, and a
 * save button of its own (also in read-only conversations, and one per video).
 */
export function ChatVideoTile(props: {
  readonly conversationId: string;
  readonly video: ChatMessageAttachment;
  readonly relay: ReturnType<typeof chatAttachmentRelayState>;
}) {
  const m = useMessages();
  const gt = useGT();
  const { video, relay } = props;
  const links = useAtomCommand(chat.attachmentLinks, { reportFailure: false });
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
  const [busy, setBusy] = useState<"open" | "save" | null>(null);

  // A link that outlasts a viewing; the one the timeline shows may be minutes from expiring.
  const freshUrl = async (): Promise<string | null> => {
    const result = await links({
      conversationId: props.conversationId,
      ids: [video.id],
      minRemainingMs: CHAT_VIDEO_LINK_MIN_REMAINING_MS,
    });
    if (result._tag !== "Success") {
      const failure = RelayChatConversations.chatFailure(squashAtomCommandFailure(result));
      toastManager.add({
        type: "error",
        title: video.name,
        description: chatFailureText(failure, m),
      });
      return null;
    }
    const link = result.value.get(video.id);
    if (link === undefined) toastManager.add({ type: "error", title: m(CHAT_COPY.attachmentGone) });
    return link?.url ?? null;
  };

  const open = async () => {
    if (busy !== null) return;
    setBusy("open");
    const url = await freshUrl();
    setBusy(null);
    if (url === null) return;
    setPreview({
      images: [
        {
          src: url,
          name: video.name,
          mimeType: video.mimeType,
          type: "video",
          autoPlay: true,
          actionsSource: { kind: "video", name: video.name, src: url },
        },
      ],
      index: 0,
    });
  };

  const save = async () => {
    if (busy !== null) return;
    setBusy("save");
    const url = await freshUrl();
    if (url !== null) {
      await downloadMedia(url, video.name).catch(() =>
        toastManager.add({ type: "error", title: m(SAVE_VIDEO_FAILED), description: video.name }),
      );
    }
    setBusy(null);
  };

  const frameClassName =
    "flex aspect-video w-full items-center justify-center rounded-xl border bg-muted text-2xs text-muted-foreground";
  const frame =
    relay.status === "linked" ? (
      <MediaVideoPlayer
        src={relay.link.url}
        label={video.name}
        preload="visible"
        onOpen={() => void open()}
        className="block w-full overflow-hidden rounded-xl border bg-black"
        stateClassName="rounded-none"
      />
    ) : relay.status === "unknown" ? (
      // The relay could not be asked: opening asks it again.
      <button
        type="button"
        className={frameClassName}
        aria-label={gt`Play ${{ name: video.name }}`}
        onClick={() => void open()}
      >
        <span className="flex size-8 items-center justify-center rounded-full bg-black/50 text-white">
          <PlayIcon aria-hidden className="size-4 fill-current" />
        </span>
      </button>
    ) : (
      <div className={frameClassName} aria-label={video.name}>
        {relay.status === "loading" ? <Spinner className="size-4" /> : m(CHAT_COPY.attachmentGone)}
      </div>
    );

  return (
    <div className="flex w-[280px] max-w-full flex-col gap-1" data-chat-video={video.name}>
      <div className="relative">
        {frame}
        {busy === "open" ? (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-black/30 text-white">
            <Spinner className="size-5" />
          </span>
        ) : null}
      </div>
      {relay.status === "gone" ? null : (
        <div className="flex items-center justify-between gap-2 ps-1">
          <span className="text-2xs text-muted-foreground">
            {chatFileSizeText(video.sizeBytes)}
          </span>
          <SharedTooltipTrigger
            label={m(SAVE_VIDEO)}
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={m(SAVE_VIDEO)}
                disabled={busy === "save"}
                onClick={() => void save()}
              />
            }
          >
            {busy === "save" ? <Spinner className="size-3.5" /> : <DownloadIcon />}
          </SharedTooltipTrigger>
        </div>
      )}
      {preview !== null ? (
        <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} />
      ) : null}
    </div>
  );
}
