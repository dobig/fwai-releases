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
  CHAT_ATTACHMENTS_PER_MESSAGE_MAX,
  chatAttachmentIsVideo,
  type ChatConversationKind,
  type ChatMessageAttachment,
} from "@t3tools/contracts";
import { Image } from "expo-image";
import type { ImagePickerResult } from "expo-image-picker";
import { useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Alert, Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import type { FilePreviewItem } from "../../components/ui/FilePreviewModal.types";
import { SymbolView } from "../../components/ui/AppSymbol";
import { type ComposerMediaSource, removeTemporaryCapture } from "../../lib/composerImages";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  changeDrafts,
  type ConversationDrafts,
  type DraftKind,
  draftKindOf,
  draftsIn,
  emptyDrafts,
  type PickedFile,
  pickChatMedia,
  serialQueue,
  temporaryFiles,
  updateDraft,
} from "./attachmentDrafts";
import { photoName, videoName } from "./chatFileNames";
import { LocalChatFile, LocalChatImage, useKeepChatImages } from "./chatLocalAttachments";
import { ChatVideo, DraftVideoFrame, withVideoUploadBody } from "./chatVideo";
import { useChatExternalContext } from "./useChatExternalContext";

// Images, videos and files on chat messages: the composer's unsent uploads, and what a message carries.

interface AttachmentDraft {
  readonly key: string;
  readonly name: string;
  readonly sizeBytes: number;
  /** The picked file on this phone, shown as a thumbnail for images and videos. */
  readonly localUri: string;
  readonly kind: DraftKind;
  readonly status: "uploading" | "ready" | "failed";
  readonly attachment: ChatMessageAttachment | null;
  readonly failure: RelayChatConversations.ChatFailure | null;
}

let draftCounter = 0;
const nextDraftKey = () => {
  draftCounter += 1;
  return `draft-${draftCounter}`;
};

const pickPhotos = async (limit: number): Promise<ReadonlyArray<PickedFile>> => {
  const picker = await import("expo-image-picker");
  const endHandoff = beginForegroundHandoff();
  try {
    const result = await picker.launchImageLibraryAsync({
      mediaTypes: ["images", "videos"],
      allowsMultipleSelection: true,
      selectionLimit: limit,
      base64: false,
      // Below 1, iOS exports HEIC photos as JPEG, which every client can show.
      quality: 0.85,
      // iOS: HEVC and 4K become 720p H.264, which every client plays and 50 MB holds a minute of.
      videoExportPreset: picker.VideoExportPreset.H264_1280x720,
      preferredAssetRepresentationMode:
        picker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      shouldDownloadFromNetwork: true,
    });
    if (result.canceled) return [];
    return result.assets.map((asset) =>
      asset.type === "video"
        ? {
            uri: asset.uri,
            name: videoName(asset.fileName, asset.uri),
            sizeBytes: asset.fileSize ?? null,
            kind: "video" as const,
          }
        : {
            uri: asset.uri,
            name: photoName(asset.fileName, asset.uri),
            sizeBytes: asset.fileSize ?? null,
            kind: "image" as const,
          },
    );
  } finally {
    endHandoff();
  }
};

/** The composer's camera; Android may background the app for its permission prompt. */
const takePhotoInForeground = async (
  takePhoto: () => Promise<ImagePickerResult | null>,
): Promise<ImagePickerResult | null> => {
  const endHandoff = beginForegroundHandoff();
  try {
    return await takePhoto();
  } finally {
    endHandoff();
  }
};

const pickMedia = (source: ComposerMediaSource, room: number) =>
  pickChatMedia(
    source === "library"
      ? source
      : {
          captureMedia: (maxVideoBytes) =>
            takePhotoInForeground(() => source.captureMedia(maxVideoBytes)),
        },
    () => pickPhotos(room),
  );

const pickFiles = async (): Promise<ReadonlyArray<PickedFile>> => {
  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  try {
    // A cache copy, since providers' URIs may not be readable directly.
    const result = await getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
    if (result.canceled) return [];
    return result.assets.map((asset) => ({
      uri: asset.uri,
      name: asset.name,
      sizeBytes: asset.size ?? null,
      kind: draftKindOf(asset.name),
    }));
  } finally {
    endHandoff();
  }
};

const readBytes = async (uri: string) => {
  const { File } = await import("expo-file-system");
  return new Uint8Array(await new File(uri).arrayBuffer());
};

/** The picker's size, else the file's own, so a file too large is refused before it is read. */
const sizeOf = async (file: PickedFile): Promise<number | null> => {
  if (file.sizeBytes !== null) return file.sizeBytes;
  try {
    const { File } = await import("expo-file-system");
    return new File(file.uri).size;
  } catch {
    return null;
  }
};

/** The composer's files: each uploads once picked; sending names the ready ones. */
export function useAttachmentDrafts(
  conversationId: string,
  /** Uploads a kept draft still names, ready again. */
  restored: ReadonlyArray<ChatMessageAttachment> = [],
) {
  const m = useMessages();
  const upload = useAtomCommand(chat.uploadAttachment, { reportFailure: false });
  const dropUpload = useAtomCommand(chat.dropUpload, { reportFailure: false });
  // fwai: drafts removed while still uploading; their copy goes once the upload lands.
  const removed = useRef(new Set<string>());
  // Videos upload one at a time, each a native body (plan §7.2); images and files in parallel.
  const [videoQueue] = useState(serialQueue);
  // Camera photos the drafts show and upload, deleted once their draft is gone.
  const [cameraPhotos] = useState(() => temporaryFiles((uri) => void removeTemporaryCapture(uri)));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- deletes the camera photos of drafts left behind when the composer closes
  useEffect(() => () => cameraPhotos.releaseAll(), [cameraPhotos]);
  const [state, setState] = useState<ConversationDrafts<AttachmentDraft>>(() => ({
    ...emptyDrafts<AttachmentDraft>(conversationId),
    drafts: restored.map((attachment): AttachmentDraft => ({
      key: nextDraftKey(),
      name: attachment.name,
      sizeBytes: attachment.sizeBytes,
      // The picked file may be gone: shown by name.
      localUri: "",
      kind: chatAttachmentIsVideo(attachment) ? "video" : "file",
      status: "ready",
      attachment,
      failure: null,
    })),
  }));
  const drafts = draftsIn(state, conversationId);
  const setDrafts = (
    change: (all: ReadonlyArray<AttachmentDraft>) => ReadonlyArray<AttachmentDraft>,
  ) => setState((current) => changeDrafts(current, conversationId, change));
  const update = (key: string, change: Partial<AttachmentDraft>) =>
    setState((current) => updateDraft(current, conversationId, key, change));

  const settle = (key: string, result: Awaited<ReturnType<typeof upload>>) => {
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
  };

  /** Read into JS whole (at most 20 MB), as images and files always were. */
  const uploadBytes = async (key: string, file: PickedFile) => {
    const bytes = await readBytes(file.uri);
    const sizeRefusal = chatAttachmentRefusal(file.name, bytes.length);
    if (sizeRefusal !== null) {
      update(key, { status: "failed", failure: sizeRefusal, sizeBytes: bytes.length });
      return;
    }
    update(key, { sizeBytes: bytes.length });
    settle(key, await upload({ conversationId, name: file.name, bytes }));
  };

  /** A native Blob body: React Native would turn bytes into base64 in JS (plan §7.2). */
  const uploadVideo = async (key: string, file: PickedFile) => {
    // Removed while it waited its turn: nothing to upload.
    if (removed.current.has(key)) return;
    await withVideoUploadBody(file.uri, async (blob) => {
      const sizeRefusal = chatAttachmentRefusal(file.name, blob.size);
      if (sizeRefusal !== null) {
        update(key, { status: "failed", failure: sizeRefusal, sizeBytes: blob.size });
        return;
      }
      update(key, { sizeBytes: blob.size });
      settle(key, await upload({ conversationId, name: file.name, body: blob }));
    });
  };

  /** Adds each file there is room for as a draft and starts its upload; returns those added. */
  const addPicked = async (picked: ReadonlyArray<PickedFile>, room: number, temporary: boolean) => {
    if (picked.length > room) Alert.alert(m(CHAT_COPY.tooManyAttachments));
    const added: Array<PickedFile> = [];
    for (const file of picked.slice(0, Math.max(0, room))) {
      const sizeBytes = await sizeOf(file);
      const refusal = chatAttachmentRefusal(file.name, sizeBytes ?? 0);
      if (refusal !== null) {
        Alert.alert(file.name, chatFailureText(refusal, m));
        continue;
      }
      added.push(file);
      const key = nextDraftKey();
      setDrafts((all) => [
        ...all,
        {
          key,
          name: file.name,
          sizeBytes: sizeBytes ?? 0,
          localUri: file.uri,
          kind: file.kind,
          status: "uploading",
          attachment: null,
          failure: null,
        },
      ]);
      if (temporary) cameraPhotos.hold(key, file.uri);
      void (
        file.kind === "video" ? videoQueue(() => uploadVideo(key, file)) : uploadBytes(key, file)
      )
        .catch(() => update(key, { status: "failed", failure: "failed" }))
        .finally(() => cameraPhotos.settled(key));
    }
    return added;
  };

  /**
   * Picks photos or files (the composer's attachment menu), then uploads what was picked. A
   * temporary file (the camera's photo) goes with its draft, or at once when it becomes none.
   */
  const chooseWith = (
    pick: (
      room: number,
    ) => Promise<{ readonly files: ReadonlyArray<PickedFile>; readonly temporary: boolean }>,
  ) => {
    const room = CHAT_ATTACHMENTS_PER_MESSAGE_MAX - drafts.length;
    if (room <= 0) {
      Alert.alert(m(CHAT_COPY.tooManyAttachments));
      return Promise.resolve();
    }
    return pick(room)
      .then(async ({ files, temporary }) => {
        const added = await addPicked(files, room, temporary);
        if (!temporary) return;
        for (const file of files) if (!added.includes(file)) cameraPhotos.discard(file.uri);
      })
      .catch(() => Alert.alert(m(CHAT_COPY.actionFailed)));
  };

  const remove = (key: string) => {
    // fwai: the sender's own copy of an upload never sent goes with it (plan §5).
    const gone = drafts.find((draft) => draft.key === key);
    if (gone?.attachment != null) {
      void dropUpload({ conversationId, attachmentId: gone.attachment.id });
    } else removed.current.add(key);
    cameraPhotos.release(key);
    setDrafts((all) => all.filter((draft) => draft.key !== key));
  };

  /** Hands the ready uploads to a send and empties the strip. */
  const take = (): ReadonlyArray<ChatMessageAttachment> => {
    const ready = drafts.flatMap((draft) => (draft.attachment === null ? [] : [draft.attachment]));
    for (const draft of drafts) cameraPhotos.release(draft.key);
    setDrafts(() => []);
    return ready;
  };

  return {
    drafts,
    choosePhotos: (source: ComposerMediaSource) => chooseWith((room) => pickMedia(source, room)),
    chooseFiles: () => chooseWith(async () => ({ files: await pickFiles(), temporary: false })),
    remove,
    take,
    uploading: drafts.some((draft) => draft.status === "uploading"),
    ready: drafts.some((draft) => draft.status === "ready"),
  };
}

/** Files waiting in the composer, above the pill. */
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
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerClassName="gap-2 px-2 pb-2"
    >
      {props.drafts.map((draft) => (
        <View
          key={draft.key}
          className="w-24 gap-1 rounded-2xl bg-subtle p-1.5"
          style={draft.status === "failed" ? { opacity: 0.7 } : undefined}
        >
          {draft.kind === "image" && draft.localUri !== "" ? (
            <Image
              source={{ uri: draft.localUri }}
              style={{ width: "100%", height: 56, borderRadius: 10 }}
              contentFit="cover"
            />
          ) : draft.kind === "video" ? (
            <DraftVideoFrame draftKey={draft.key} localUri={draft.localUri} />
          ) : (
            <View className="h-14 items-center justify-center rounded-xl bg-card">
              <SymbolView name="doc" size={20} tintColorClassName="accent-foreground-muted" />
            </View>
          )}
          <Text numberOfLines={1} className="text-2xs text-foreground">
            {draft.name}
          </Text>
          <Text
            numberOfLines={1}
            className={
              draft.status === "failed"
                ? "text-2xs text-danger-foreground"
                : "text-2xs text-foreground-muted"
            }
          >
            {draft.status === "uploading"
              ? m(CHAT_COPY.uploading)
              : draft.status === "failed"
                ? draft.failure === null || draft.failure === "failed"
                  ? m(CHAT_COPY.uploadFailed)
                  : chatFailureText(draft.failure, m, context)
                : chatFileSizeText(draft.sizeBytes)}
          </Text>
          {draft.status === "uploading" ? (
            <View className="absolute end-2 top-2">
              <AppActivityIndicator />
            </View>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${m(CHAT_COPY.removeAttachment)} ${draft.name}`}
            onPress={() => props.onRemove(draft.key)}
            hitSlop={8}
            className="absolute -end-1 -top-1 size-6 items-center justify-center rounded-full bg-foreground"
          >
            <SymbolView
              name="xmark"
              size={10}
              weight="bold"
              tintColorClassName="accent-background"
            />
          </Pressable>
        </View>
      ))}
    </ScrollView>
  );
}

/**
 * Links for a message's files, asked for once it shows; the relay leaves out what is gone. A
 * failed request is not an answer (`chatAttachmentRelayState`).
 */
function useAttachmentLinks(conversationId: string, ids: ReadonlyArray<string>) {
  const links = useAtomCommand(chat.attachmentLinks, { reportFailure: false });
  const key = `${conversationId}:${ids.join(",")}`;
  const [state, setState] = useState<{
    readonly key: string;
    readonly read: ChatAttachmentLinksRead;
  }>({ key: "", read: CHAT_ATTACHMENT_LINKS_LOADING });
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

/**
 * A message's images, shown inline, then its other files, from this phone's copies. Videos play
 * from the relay's link and are kept only when saved.
 */
export function MessageAttachments(props: {
  readonly conversationId: string;
  /** The message's seq: a kept copy goes with the message. */
  readonly seq: number;
  readonly attachments: ReadonlyArray<ChatMessageAttachment>;
  readonly mine: boolean;
}) {
  const links = useAttachmentLinks(
    props.conversationId,
    props.attachments.map((attachment) => attachment.id),
  );
  const m = useMessages();
  const keep = useKeepChatImages(props.conversationId, props.seq);
  const [preview, setPreview] = useState<FilePreviewSource | null>(null);
  // Bumped once images were kept, so their thumbnails read the phone's copies.
  const [keptRound, setKeptRound] = useState(0);
  // The thread's gallery over the message's images, as a thread's message shows them: the viewer
  // shows them all at once, so opening one opens them all, each kept on the phone and shown from
  // there (never a relay link, which expires and goes with the relay's copy).
  const openPreview = async (attachmentId: string) => {
    const images = props.attachments.filter((attachment) => attachment.kind === "image");
    const uris = await keep(images);
    setKeptRound((round) => round + 1);
    const gallery = images.flatMap((attachment, index): Array<FilePreviewItem & { id: string }> => {
      const uri = uris[index];
      return uri === undefined
        ? []
        : [
            {
              id: attachment.id,
              kind: "image",
              uri,
              name: attachment.name,
              mimeType: attachment.mimeType,
            },
          ];
    });
    const selected = gallery.find((item) => item.id === attachmentId);
    if (selected === undefined) {
      Alert.alert(m(CHAT_COPY.attachmentGone));
      return;
    }
    const items = gallery.map(({ id: _id, ...item }) => item);
    const { id: _selected, ...item } = selected;
    setPreview({ ...item, gallery: items });
  };
  return (
    <View
      className={props.mine ? "max-w-[82%] items-end gap-1.5" : "max-w-[82%] items-start gap-1.5"}
    >
      <FilePreviewModal source={preview} onRequestClose={() => setPreview(null)} />
      {props.attachments.map((attachment) =>
        chatAttachmentIsVideo(attachment) ? (
          <ChatVideo
            key={attachment.id}
            conversationId={props.conversationId}
            video={attachment}
            relay={chatAttachmentRelayState(links, attachment.id)}
          />
        ) : attachment.kind === "image" ? (
          <LocalChatImage
            key={`${attachment.id}:${keptRound}`}
            conversationId={props.conversationId}
            seq={props.seq}
            attachment={attachment}
            relay={chatAttachmentRelayState(links, attachment.id)}
            onOpen={openPreview}
          />
        ) : (
          <LocalChatFile
            // Read again once the links say whether the relay still has it.
            key={`${attachment.id}:${chatAttachmentRelayState(links, attachment.id).status === "gone"}`}
            conversationId={props.conversationId}
            seq={props.seq}
            attachment={attachment}
            relayGone={chatAttachmentRelayState(links, attachment.id).status === "gone"}
          />
        ),
      )}
    </View>
  );
}

/** Attachments on an unsent message: names only, the bytes are on the relay already. */
export function PendingAttachments(props: {
  readonly attachments: ReadonlyArray<ChatMessageAttachment>;
}) {
  return (
    <View className="max-w-[82%] flex-row flex-wrap gap-1.5" style={{ opacity: 0.6 }}>
      {props.attachments.map((attachment) => (
        <View
          key={attachment.id}
          className="flex-row items-center gap-1.5 rounded-xl bg-subtle px-2 py-1"
        >
          <SymbolView name="doc" size={12} tintColorClassName="accent-foreground-muted" />
          <Text numberOfLines={1} className="max-w-40 text-xs text-foreground">
            {attachment.name}
          </Text>
        </View>
      ))}
    </View>
  );
}
