import {
  CHAT_COPY,
  CHAT_VIDEO_LINK_MIN_REMAINING_MS,
  type chatAttachmentRelayState,
  chatFailureText,
  chatFileSizeText,
  RelayChatConversations,
} from "@t3tools/client-runtime/state/chat";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ChatMessageAttachment } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, Platform, Pressable, View } from "react-native";

import { VideoThumbnailImage } from "../../components/VideoThumbnailImage";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import {
  downloadAndShareAttachment,
  downloadAttachmentForPreview,
} from "../../lib/attachmentDownload";
import { mediaLibraryKind, saveToMediaLibrary } from "../../lib/saveToMediaLibrary";
import { uuidv4 } from "../../lib/uuid";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";

// fwai: videos on chat messages play from the relay's link and are kept on the phone only when
// saved (plan §7). The first frame is read from the link into memory, never to disk.

const SAVE_VIDEO = msg("Save video");
const SAVE_VIDEO_FAILED = msg("Could not save video");
const SAVED_TO_PHOTOS = msg("Saved to Photos");
const TRY_AGAIN = msg("Try again.");
const SAVED_CONFIRMATION_MS = 2_000;

/** React Native's Blob frees its native data on close; the DOM type has no such method. */
const closeBlob = (blob: Blob) => (blob as Blob & { close?: () => void }).close?.();

/**
 * A picked video as a native Blob, for an upload body that never passes through JS. Should the
 * platform not read the picker's URI (an Android `content://` one), a cache copy is read instead
 * and deleted with the Blob.
 */
async function videoUploadBody(
  uri: string,
): Promise<{ readonly blob: Blob; readonly dispose: () => void }> {
  const read = async (from: string) => {
    const blob = await (await fetch(from)).blob();
    if (blob.size > 0) return blob;
    closeBlob(blob);
    throw new Error("empty video body");
  };
  try {
    const blob = await read(uri);
    return { blob, dispose: () => closeBlob(blob) };
  } catch {
    const { Directory, File, Paths } = await import("expo-file-system");
    const directory = new Directory(Paths.cache, "fwai-chat-uploads");
    directory.create({ idempotent: true, intermediates: true });
    const copy = new File(directory, `${uuidv4()}.video`);
    const removeCopy = () => {
      try {
        if (copy.exists) copy.delete();
      } catch {
        // Gone already; the cache directory is the system's to clear.
      }
    };
    try {
      await new File(uri).copy(copy);
      const blob = await read(copy.uri);
      return {
        blob,
        dispose: () => {
          closeBlob(blob);
          removeCopy();
        },
      };
    } catch (cause) {
      removeCopy();
      throw cause;
    }
  }
}

/**
 * Downloads a video to a temporary file, adds it to Photos (iOS) or Movies (Android 10 and up)
 * and deletes the file; true once it is in the library. Android 9 and older keep the share sheet
 * (Files, other apps), with no library access there.
 */
async function saveVideoFile(input: {
  readonly url: string;
  readonly name: string;
  readonly mimeType: string;
  readonly signal: AbortSignal;
}): Promise<boolean> {
  const attachment = { name: input.name, mimeType: input.mimeType };
  if (mediaLibraryKind(input.mimeType) !== "video") {
    await downloadAndShareAttachment({ url: input.url, attachment, signal: input.signal });
    return false;
  }
  const file = await downloadAttachmentForPreview({
    url: input.url,
    attachment,
    signal: input.signal,
  });
  if (file === null) return false;
  try {
    await saveToMediaLibrary(file.uri, input.mimeType, input.name);
    return true;
  } finally {
    file.dispose();
  }
}

/**
 * Uploads a picked video with its native Blob as the body, releasing the Blob (and any cache
 * copy) afterwards, however the upload ends.
 */
export async function withVideoUploadBody<T>(
  uri: string,
  use: (blob: Blob) => Promise<T>,
): Promise<T> {
  const { blob, dispose } = await videoUploadBody(uri);
  try {
    return await use(blob);
  } finally {
    dispose();
  }
}

/**
 * A video in a message: its first frame with a play button, opening the fullscreen player
 * (native seek bar), and a save pill of its own below it (one per video, read-only too).
 */
export function ChatVideo(props: {
  readonly conversationId: string;
  readonly video: ChatMessageAttachment;
  readonly relay: ReturnType<typeof chatAttachmentRelayState>;
}) {
  const m = useMessages();
  const gt = useGT();
  const { video, relay } = props;
  const links = useAtomCommand(chat.attachmentLinks, { reportFailure: false });
  const [preview, setPreview] = useState<VideoPreviewSource | null>(null);
  const [busy, setBusy] = useState<"open" | "save" | null>(null);
  const [saved, setSaved] = useState(false);
  const save = useRef<{
    controller: AbortController | null;
    timer: ReturnType<typeof setTimeout> | null;
  }>({
    controller: null,
    timer: null,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a save still downloading stops when its row leaves the screen
  useEffect(() => {
    const current = save.current;
    return () => {
      current.controller?.abort();
      if (current.timer !== null) clearTimeout(current.timer);
    };
  }, []);

  // A link that outlasts a viewing; the one the row shows may be minutes from expiring.
  const freshUrl = async (): Promise<string | null> => {
    const result = await links({
      conversationId: props.conversationId,
      ids: [video.id],
      minRemainingMs: CHAT_VIDEO_LINK_MIN_REMAINING_MS,
    });
    if (result._tag !== "Success") {
      const failure = RelayChatConversations.chatFailure(squashAtomCommandFailure(result));
      Alert.alert(video.name, chatFailureText(failure, m));
      return null;
    }
    const link = result.value.get(video.id);
    if (link === undefined) Alert.alert(m(CHAT_COPY.attachmentGone));
    return link?.url ?? null;
  };

  const open = async () => {
    if (busy !== null) return;
    setBusy("open");
    const url = await freshUrl().finally(() => setBusy(null));
    if (url === null) return;
    const media = { name: video.name, mimeType: video.mimeType, uri: url };
    // Android's player drives its save bar from `actionsSource`; iOS's AVKit ignores it.
    setPreview({ type: "media", ...media, actionsSource: media });
  };

  const saveVideo = () => {
    if (busy !== null) return;
    setBusy("save");
    setSaved(false);
    if (save.current.timer !== null) clearTimeout(save.current.timer);
    save.current.timer = null;
    const controller = new AbortController();
    save.current.controller = controller;
    const { signal } = controller;
    void freshUrl()
      .then((url) =>
        url === null || signal.aborted
          ? false
          : saveVideoFile({ url, name: video.name, mimeType: video.mimeType, signal }),
      )
      .then((inLibrary) => {
        if (!inLibrary || signal.aborted) return;
        setSaved(true);
        save.current.timer = setTimeout(() => {
          save.current.timer = null;
          setSaved(false);
        }, SAVED_CONFIRMATION_MS);
        if (Platform.OS === "ios") AccessibilityInfo.announceForAccessibility(m(SAVED_TO_PHOTOS));
      })
      .catch((error: unknown) => {
        if (!signal.aborted) {
          Alert.alert(m(SAVE_VIDEO_FAILED), errorDisplayMessage(error, m) ?? m(TRY_AGAIN));
        }
      })
      .finally(() => {
        if (save.current.controller === controller) save.current.controller = null;
        if (!signal.aborted) setBusy(null);
      });
  };

  const playable = relay.status === "linked" || relay.status === "unknown";
  return (
    <View className="w-60 gap-1">
      <VideoPreviewModal source={preview} onRequestClose={() => setPreview(null)} />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={playable ? gt`Play ${{ name: video.name }}` : video.name}
        disabled={!playable || busy === "open"}
        onPress={() => void open()}
        className="aspect-video w-full items-center justify-center overflow-hidden rounded-2xl bg-subtle"
      >
        {relay.status === "linked" ? (
          <VideoThumbnailImage cacheKey={`chat-video:${video.id}`} source={relay.link.url} />
        ) : null}
        {relay.status === "loading" || busy === "open" ? (
          <AppActivityIndicator />
        ) : playable ? (
          <View className="size-11 items-center justify-center rounded-full bg-black/45">
            <SymbolView name="play.fill" size={20} tintColor="#ffffff" type="monochrome" />
          </View>
        ) : (
          <Text className="px-2 text-center text-2xs text-foreground-muted">
            {m(CHAT_COPY.attachmentGone)}
          </Text>
        )}
        {playable ? (
          <View className="absolute bottom-1.5 end-1.5 rounded-full bg-black/55 px-1.5 py-0.5">
            <Text className="text-2xs text-white">{chatFileSizeText(video.sizeBytes)}</Text>
          </View>
        ) : null}
      </Pressable>
      {playable ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${m(SAVE_VIDEO)} ${video.name}`}
          accessibilityState={{ disabled: busy !== null, busy: busy === "save" }}
          disabled={busy !== null}
          onPress={saveVideo}
          className="min-h-[44px] justify-center self-start active:opacity-70 android:min-h-[48px]"
        >
          <View className="flex-row items-center gap-1.5 rounded-full border border-border-subtle bg-secondary px-3 py-1.5">
            {busy === "save" ? (
              <AppActivityIndicator size="small" colorClassName="accent-secondary-foreground" />
            ) : (
              <SymbolView
                name={saved ? "checkmark" : "tray.and.arrow.down"}
                size={14}
                tintColorClassName="accent-secondary-foreground"
              />
            )}
            <Text numberOfLines={1} className="font-t3-medium text-xs text-secondary-foreground">
              {busy === "save"
                ? gt`Saving…`
                : saved
                  ? gt({ context: "confirmation after saving media" })`Saved`
                  : gt({ context: "verb, saves video to device library" })`Save`}
            </Text>
          </View>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A video draft in the composer: its first frame from the picked file (no network). */
export function DraftVideoFrame(props: { readonly draftKey: string; readonly localUri: string }) {
  return (
    <View className="h-14 items-center justify-center overflow-hidden rounded-xl bg-card">
      {props.localUri === "" ? null : (
        <VideoThumbnailImage
          cacheKey={`chat-draft-video:${props.draftKey}`}
          source={props.localUri}
        />
      )}
      <View className="size-6 items-center justify-center rounded-full bg-black/45">
        <SymbolView name="play.fill" size={11} tintColor="#ffffff" type="monochrome" />
      </View>
    </View>
  );
}
