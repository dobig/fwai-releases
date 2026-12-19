import {
  CHAT_ATTACHMENT_LINKS_LOADING,
  CHAT_COPY,
  type ChatAttachmentLinksRead,
  chatAttachmentRefusal,
  chatAttachmentRelayState,
  chatFailureText,
  chatFileSizeText,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  CHAT_ATTACHMENT_ACCEPT,
  CHAT_ATTACHMENTS_PER_MESSAGE_MAX,
  type ChatConversationKind,
  type ChatMessageAttachment,
  chatAttachmentIsVideo,
  chatAttachmentNameIsVideo,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { FileTextIcon, ImageIcon, TriangleAlertIcon, VideoIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { chat } from "~/state/chat";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  downloadUrl,
  useKeptImage,
  useLocalAttachment,
  useLocalAttachmentReader,
  useLocalImage,
} from "./chatLocalFiles";
import { ChatVideoTile, DraftVideoPreview } from "./FwaiChatVideo";
import { useChatExternalContext } from "./useChatExternalContext";
import { ComposerAttachButton } from "../../components/chat/ComposerAttachmentStrip";
import { ExpandedImageDialog } from "../../components/chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../../components/chat/ExpandedImagePreview";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { Spinner } from "../../components/ui/spinner";
import { toastManager } from "../../components/ui/toast";

// Images and files on chat messages: the composer's unsent uploads, and what a message carries.

interface AttachmentDraft {
  readonly key: string;
  readonly name: string;
  readonly sizeBytes: number;
  /** A local preview of an image or video, until the draft goes. */
  readonly previewUrl: string | null;
  /** By name: a picked `.mov` may have no type on Windows and Linux. */
  readonly video: boolean;
  readonly status: "uploading" | "ready" | "failed";
  readonly attachment: ChatMessageAttachment | null;
  readonly failure: RelayChatConversations.ChatFailure | null;
}

let draftCounter = 0;
const nextDraftKey = () => {
  draftCounter += 1;
  return `draft-${draftCounter}`;
};

/**
 * The composer's files: each uploads as soon as it is added; sending names the ready ones.
 * `restored`: uploads a kept draft still names, ready again.
 */
export function useAttachmentDrafts(
  conversationId: string,
  restored: ReadonlyArray<ChatMessageAttachment> = [],
) {
  const m = useMessages();
  const upload = useAtomCommand(chat.uploadAttachment, { reportFailure: false });
  const dropUpload = useAtomCommand(chat.dropUpload, { reportFailure: false });
  const [drafts, setDrafts] = useState<ReadonlyArray<AttachmentDraft>>(() =>
    restored.map((attachment) => ({
      key: nextDraftKey(),
      name: attachment.name,
      sizeBytes: attachment.sizeBytes,
      previewUrl: null,
      video: chatAttachmentIsVideo(attachment),
      status: "ready",
      attachment,
      failure: null,
    })),
  );
  const previews = useRef(new Set<string>());
  // fwai: drafts removed while still uploading; their copy goes once the upload lands.
  const removed = useRef(new Set<string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees the browser's object URLs on unmount
  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const update = (key: string, change: Partial<AttachmentDraft>) =>
    setDrafts((all) => all.map((draft) => (draft.key === key ? { ...draft, ...change } : draft)));

  const add = (files: ReadonlyArray<File>) => {
    const room = CHAT_ATTACHMENTS_PER_MESSAGE_MAX - drafts.length;
    if (files.length > room) {
      toastManager.add({ type: "error", title: m(CHAT_COPY.tooManyAttachments) });
    }
    for (const file of files.slice(0, Math.max(0, room))) {
      const refusal = chatAttachmentRefusal(file.name, file.size);
      if (refusal !== null) {
        toastManager.add({
          type: "error",
          title: file.name,
          description: chatFailureText(refusal, m),
        });
        continue;
      }
      const key = nextDraftKey();
      const video = chatAttachmentNameIsVideo(file.name);
      const previewUrl = video || file.type.startsWith("image/") ? URL.createObjectURL(file) : null;
      if (previewUrl !== null) previews.current.add(previewUrl);
      setDrafts((all) => [
        ...all,
        {
          key,
          name: file.name,
          sizeBytes: file.size,
          previewUrl,
          video,
          status: "uploading",
          attachment: null,
          failure: null,
        },
      ]);
      void file.arrayBuffer().then(async (buffer) => {
        const result = await upload({
          conversationId,
          name: file.name,
          bytes: new Uint8Array(buffer),
        });
        if (result._tag === "Success" && removed.current.has(key)) {
          void dropUpload({ conversationId, attachmentId: result.value.id });
        }
        update(
          key,
          result._tag === "Success"
            ? { status: "ready", attachment: result.value }
            : {
                status: "failed",
                failure: RelayChatConversations.chatFailure(squashAtomCommandFailure(result)),
              },
        );
      });
    }
  };

  const remove = (key: string) => {
    // fwai: the sender's own copy of an upload never sent goes with it (plan §5).
    const removing = drafts.find((draft) => draft.key === key);
    if (removing?.attachment != null) {
      void dropUpload({ conversationId, attachmentId: removing.attachment.id });
    } else removed.current.add(key);
    setDrafts((all) => {
      const gone = all.find((draft) => draft.key === key);
      if (gone?.previewUrl != null) {
        URL.revokeObjectURL(gone.previewUrl);
        previews.current.delete(gone.previewUrl);
      }
      return all.filter((draft) => draft.key !== key);
    });
  };

  /** Hands the ready uploads to a send and empties the strip. */
  const take = (): ReadonlyArray<ChatMessageAttachment> => {
    const ready = drafts.flatMap((draft) => (draft.attachment === null ? [] : [draft.attachment]));
    for (const draft of drafts) {
      if (draft.previewUrl !== null) {
        URL.revokeObjectURL(draft.previewUrl);
        previews.current.delete(draft.previewUrl);
      }
    }
    setDrafts([]);
    return ready;
  };

  return {
    drafts,
    add,
    remove,
    take,
    uploading: drafts.some((draft) => draft.status === "uploading"),
    ready: drafts.some((draft) => draft.status === "ready"),
  };
}

/** The paperclip; picks files with the relay's own list of extensions. */
export function AttachButton(props: { readonly onFiles: (files: ReadonlyArray<File>) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {/* Chat accepts fewer types than a thread, so it keeps its own picker input. */}
      <input
        ref={input}
        type="file"
        multiple
        hidden
        accept={CHAT_ATTACHMENT_ACCEPT.join(",")}
        data-testid="chat-attach-input"
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = "";
          if (files.length > 0) props.onFiles(files);
        }}
      />
      <ComposerAttachButton onOpenPicker={() => input.current?.click()} />
    </>
  );
}

/** Files waiting in the composer, above the text. */
export function AttachmentDraftStrip(props: {
  readonly kind: ChatConversationKind;
  readonly drafts: ReadonlyArray<AttachmentDraft>;
  readonly onRemove: (key: string) => void;
}) {
  const m = useMessages();
  const context = useChatExternalContext(
    props.kind,
    props.drafts.some((draft) => draft.failure === "external_not_allowed"),
  );
  if (props.drafts.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-2 px-3 pt-3" aria-label={m(CHAT_COPY.attach)}>
      {props.drafts.map((draft) => (
        <li
          key={draft.key}
          data-chat-attachment-draft={draft.status}
          className={cn(
            "relative flex max-w-56 items-center gap-2 rounded-lg border bg-muted/40 py-1 ps-1 pe-7 text-xs",
            draft.status === "failed" && "border-destructive/50",
          )}
        >
          {draft.video && draft.previewUrl !== null ? (
            <DraftVideoPreview src={draft.previewUrl} />
          ) : draft.video ? (
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-background">
              <VideoIcon className="size-4 text-muted-foreground" />
            </span>
          ) : draft.previewUrl !== null ? (
            <img
              src={draft.previewUrl}
              alt=""
              className="size-9 shrink-0 rounded-md object-cover"
            />
          ) : (
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-background">
              <FileTextIcon className="size-4 text-muted-foreground" />
            </span>
          )}
          <span className="flex min-w-0 flex-col">
            <span className="truncate">{draft.name}</span>
            <span
              className={cn(
                "flex items-center gap-1 text-2xs text-muted-foreground",
                draft.status === "failed" && "text-destructive",
              )}
            >
              {draft.status === "uploading" ? (
                <>
                  <Spinner className="size-3" />
                  {m(CHAT_COPY.uploading)}
                </>
              ) : draft.status === "failed" ? (
                <SharedTooltipTrigger
                  label={draft.failure === null ? "" : chatFailureText(draft.failure, m, context)}
                  render={<span className="flex items-center gap-1" />}
                >
                  <TriangleAlertIcon className="size-3" />
                  {m(CHAT_COPY.uploadFailed)}
                </SharedTooltipTrigger>
              ) : (
                chatFileSizeText(draft.sizeBytes)
              )}
            </span>
          </span>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            className="absolute end-0.5 top-0.5"
            aria-label={`${m(CHAT_COPY.removeAttachment)} ${draft.name}`}
            onClick={() => props.onRemove(draft.key)}
          >
            <XIcon />
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Links for a message's files, asked for once it shows; the relay leaves out what is gone. A
 * failed request is not an answer (`chatAttachmentRelayState`).
 */
function useAttachmentLinks(conversationId: string, ids: ReadonlyArray<string>) {
  const links = useAtomCommand(chat.attachmentLinks, { reportFailure: false });
  const [state, setState] = useState<{
    readonly key: string;
    readonly read: ChatAttachmentLinksRead;
  }>({ key: "", read: CHAT_ATTACHMENT_LINKS_LOADING });
  const key = `${conversationId}:${ids.join(",")}`;
  const request = useEffectEvent((done: (read: ChatAttachmentLinksRead) => void) => {
    void links({ conversationId, ids }).then((result) =>
      done(
        result._tag === "Success"
          ? { links: result.value, failed: false }
          : { links: null, failed: true },
      ),
    );
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the relay for links when the files shown change
  useEffect(() => {
    let live = true;
    request((read) => {
      if (live) setState({ key, read });
    });
    return () => {
      live = false;
    };
  }, [key]);
  return state.key === key ? state.read : CHAT_ATTACHMENT_LINKS_LOADING;
}

/** A message's images, shown inline, then its videos, then its other files as cards. */
export function MessageAttachments(props: {
  readonly conversationId: string;
  /** The message's seq: a kept copy goes with the message. */
  readonly seq: number;
  readonly attachments: ReadonlyArray<ChatMessageAttachment>;
  readonly mine: boolean;
}) {
  const m = useMessages();
  const links = useAttachmentLinks(
    props.conversationId,
    props.attachments.map((attachment) => attachment.id),
  );
  const images = props.attachments.filter((attachment) => attachment.kind === "image");
  const videos = props.attachments.filter(chatAttachmentIsVideo);
  const files = props.attachments.filter(
    (attachment) => attachment.kind !== "image" && !chatAttachmentIsVideo(attachment),
  );
  const [preview, setPreview] = useState<ExpandedImagePreview | null>(null);
  const keep = useLocalAttachmentReader(props.conversationId, props.seq);
  // Bumped once images were kept, so their thumbnails read this device's copies.
  const [keptRound, setKeptRound] = useState(0);
  // The thread's preview over the message's images, as a thread's gallery shows a message's: the
  // viewer shows them all at once, so opening one opens them all, each kept on this device and
  // shown from there (never a relay link, which expires and goes with the relay's copy).
  const openPreview = async (attachmentId: string) => {
    const kept = await Promise.all(images.map((image) => keep(image, true)));
    const shown = images.flatMap((image, index) => {
      const state = kept[index];
      return state?.status === "saved" ? [{ id: image.id, src: state.url, name: image.name }] : [];
    });
    setKeptRound((round) => round + 1);
    const index = shown.findIndex((image) => image.id === attachmentId);
    if (index < 0) {
      toastManager.add({ type: "error", title: m(CHAT_COPY.attachmentGone) });
      return;
    }
    setPreview({ images: shown.map(({ src, name }) => ({ src, name })), index });
  };

  return (
    <div
      className={cn("flex max-w-[80%] flex-col gap-1.5", props.mine ? "items-end" : "items-start")}
      data-chat-attachments={props.attachments.length}
    >
      {images.length > 0 ? (
        <div className={cn("flex flex-wrap gap-1.5", props.mine && "justify-end")}>
          {images.map((image) => (
            <AttachmentImage
              key={`${image.id}:${keptRound}`}
              conversationId={props.conversationId}
              seq={props.seq}
              image={image}
              relay={chatAttachmentRelayState(links, image.id)}
              onOpen={openPreview}
            />
          ))}
        </div>
      ) : null}
      {preview !== null ? (
        <ExpandedImageDialog preview={preview} onClose={() => setPreview(null)} />
      ) : null}
      {videos.map((video) => (
        <ChatVideoTile
          key={video.id}
          conversationId={props.conversationId}
          video={video}
          relay={chatAttachmentRelayState(links, video.id)}
        />
      ))}
      {files.map((file) => {
        const relayGone = chatAttachmentRelayState(links, file.id).status === "gone";
        const body = (
          <>
            <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background">
              <FileTextIcon className="size-4 text-muted-foreground" />
            </span>
            <span className="flex min-w-0 flex-col text-start">
              <span className="truncate text-sm">{file.name}</span>
              <span className="text-2xs text-muted-foreground">
                {chatFileSizeText(file.sizeBytes)}
              </span>
            </span>
          </>
        );
        const className =
          "flex w-64 max-w-full items-center gap-2.5 rounded-xl border bg-card p-2 text-card-foreground";
        // fwai: opened from this device's copy, fetched and kept first when it is not here yet.
        return (
          <LocalFileCard
            // Read again once the links say whether the relay still has it.
            key={`${file.id}:${relayGone}`}
            conversationId={props.conversationId}
            seq={props.seq}
            file={file}
            className={className}
            relayGone={relayGone}
          >
            {body}
          </LocalFileCard>
        );
      })}
    </div>
  );
}

/** An image from this device's store; the relay's link stands in until it is read there. */
function AttachmentImage(props: {
  readonly conversationId: string;
  readonly seq: number;
  readonly image: ChatMessageAttachment;
  readonly relay: ReturnType<typeof chatAttachmentRelayState>;
  readonly onOpen: (attachmentId: string) => Promise<void>;
}) {
  const m = useMessages();
  const gt = useGT();
  const { image } = props;
  const local = useKeptImage(props.conversationId, props.seq, image);
  const [opening, setOpening] = useState(false);
  // Shown from the relay's link until it is opened and kept on this device.
  const src =
    local.status === "saved"
      ? local.url
      : props.relay.status === "linked"
        ? props.relay.link.url
        : undefined;
  const open = () => {
    setOpening(true);
    void props.onOpen(image.id).finally(() => setOpening(false));
  };
  const ratio =
    image.width !== undefined && image.height !== undefined && image.height > 0
      ? image.width / image.height
      : 4 / 3;
  const width = Math.round(Math.min(280, Math.max(96, 200 * ratio)));
  // fwai: the relay could not be asked for a link: opening asks it again and keeps the image.
  if (src === undefined && props.relay.status === "unknown" && local.status !== "loading") {
    return (
      <button
        type="button"
        className="flex cursor-zoom-in items-center justify-center rounded-xl border bg-muted text-muted-foreground disabled:cursor-default"
        style={{ width, aspectRatio: String(ratio), maxHeight: 280 }}
        aria-label={gt`Preview ${{ label: image.name }}`}
        disabled={opening}
        onClick={open}
      >
        {opening ? <Spinner className="size-4" /> : <ImageIcon className="size-5" />}
      </button>
    );
  }
  return src === undefined ? (
    <div
      className="flex items-center justify-center rounded-xl bg-muted text-2xs text-muted-foreground"
      style={{ width, aspectRatio: String(ratio), maxHeight: 280 }}
      aria-label={image.name}
    >
      {props.relay.status === "loading" || local.status === "loading" ? (
        <Spinner className="size-4" />
      ) : (
        m(CHAT_COPY.attachmentGone)
      )}
    </div>
  ) : (
    <button
      type="button"
      className="block cursor-zoom-in overflow-hidden rounded-xl border bg-muted disabled:cursor-default"
      style={{ width, aspectRatio: String(ratio), maxHeight: 280 }}
      aria-label={gt`Preview ${{ label: image.name }}`}
      disabled={opening}
      onClick={open}
    >
      <img
        src={src}
        alt={image.name}
        className="size-full object-cover"
        loading="lazy"
        data-chat-image=""
        data-chat-kept={local.status === "saved" ? local.url : undefined}
      />
    </button>
  );
}

/** A file card that opens this device's copy; one the relay dropped and this device lacks expired. */
function LocalFileCard(props: {
  readonly conversationId: string;
  readonly seq: number;
  readonly file: ChatMessageAttachment;
  readonly className: string;
  readonly relayGone: boolean;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const read = useLocalAttachment(props.conversationId, props.seq, props.file);
  // The relay dropped it: whether this device kept it decides between openable and expired.
  const checked = useLocalImage(props.conversationId, props.seq, props.file, props.relayGone);
  const [clickedExpired, setExpired] = useState(false);
  const expired = clickedExpired || checked.status === "expired";
  const [busy, setBusy] = useState(false);
  // Gone from the screen (the message was recalled or deleted meanwhile): save nothing.
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks unmount so a download that finishes later never saves to disk
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <button
      type="button"
      className={cn(props.className, "hover:bg-accent", (expired || busy) && "opacity-70")}
      data-chat-file={props.file.name}
      aria-label={`${m(CHAT_COPY.openAttachment)} ${props.file.name}`}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void read().then((state) => {
          if (!mounted.current) return;
          setBusy(false);
          if (state.status === "saved") downloadUrl(state.url, props.file.name);
          else if (state.status === "expired") setExpired(true);
        });
      }}
    >
      {props.children}
      {expired ? (
        <span className="ms-auto max-w-28 text-end text-2xs text-muted-foreground">
          {m(CHAT_COPY.fileExpired)}
        </span>
      ) : null}
    </button>
  );
}

/** Unsent attachments on a pending message: names only, the bytes are on the relay already. */
export function PendingAttachments(props: {
  readonly attachments: ReadonlyArray<ChatMessageAttachment>;
}) {
  return (
    <div className="flex max-w-[80%] flex-wrap gap-1.5 opacity-60">
      {props.attachments.map((attachment) => (
        <span
          key={attachment.id}
          className="flex items-center gap-1.5 rounded-lg border bg-card px-2 py-1 text-xs"
        >
          <FileTextIcon className="size-3.5 text-muted-foreground" />
          <span className="max-w-40 truncate">{attachment.name}</span>
        </span>
      ))}
    </div>
  );
}
