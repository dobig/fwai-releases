import {
  CHAT_COPY,
  type chatAttachmentRelayState,
  chatFileSizeText,
} from "@t3tools/client-runtime/state/chat";
import type { ChatMessageAttachment } from "@t3tools/contracts";
import { Image } from "expo-image";
import { shareAsync } from "expo-sharing";
import { useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { beginForegroundHandoff } from "../../lib/foreground-handoff";
import { chat } from "../../state/chat";
import { useAtomCommand } from "../../state/use-atom-command";
import { ZoomableImagePressable } from "../../features/threads/ZoomableImagePressable";
import { tempFile } from "./chatTempFiles";

// fwai: a message's images and files from this phone's chat store (plan §5): fetched and kept
// only once opened, from the local file afterwards, "expired" once neither has it. Bytes the
// store did not keep, and named copies for opening, live in the store handle's temp directory.

type Read =
  | { readonly status: "saved"; readonly data: unknown; readonly scope: object | undefined }
  | { readonly status: "expired" }
  | { readonly status: "unavailable" };

type LocalState =
  | { readonly status: "loading" }
  | {
      readonly status: "saved";
      readonly uri: string;
      /** Where to make named copies; the handle that served it. */
      readonly scope: object | undefined;
      /** A copy of bytes the store did not keep, in the handle's temp directory. */
      readonly temporary: boolean;
    }
  | { readonly status: "expired" }
  | { readonly status: "unavailable" };

function useLocalAttachment(
  conversationId: string,
  seq: number,
  attachment: ChatMessageAttachment,
) {
  const read = useAtomCommand(chat.localAttachment, { reportFailure: false });
  /** `download` (opening it): fetch one not on the phone yet from the relay and keep it. */
  return async (download = true): Promise<Read> => {
    const result = await read({ conversationId, seq, attachment, download });
    if (result._tag !== "Success") return { status: "unavailable" };
    const value = result.value;
    if (value.status === "expired") return { status: "expired" };
    if (value.status === "gone" || value.status === "remote") return { status: "unavailable" };
    return value;
  };
}

/** Only once the caller is still on screen: nothing is written for a row already gone. */
function materialize(read: Read, attachment: ChatMessageAttachment): LocalState {
  if (read.status !== "saved") return read;
  if (typeof read.data === "string") {
    return { status: "saved", uri: read.data, scope: read.scope, temporary: false };
  }
  if (!(read.data instanceof Uint8Array)) return { status: "unavailable" };
  const file = tempFile(read.scope, attachment, read.data);
  return file === null
    ? { status: "unavailable" }
    : { status: "saved", uri: file.uri, scope: read.scope, temporary: true };
}

/**
 * Reads the attachment once the row shows (and, for a file, only when `eager`); `look` reads only
 * the phone's copy, fetching nothing (an image shown but not opened).
 */
function useLocalState(
  conversationId: string,
  seq: number,
  attachment: ChatMessageAttachment,
  eager: boolean,
  look = false,
) {
  const read = useLocalAttachment(conversationId, seq, attachment);
  const [state, setState] = useState<LocalState>({
    status: eager ? "loading" : "unavailable",
  });
  const load = useEffectEvent((isLive: () => boolean) => {
    if (!eager) return;
    void read(!look).then((next) => {
      if (isLive()) setState(materialize(next, attachment));
    });
  });

  // Keyed by its attachment where it is used, so one row reads once. Copies stay until the store
  // handle closes or the file is recalled or deleted: a share sheet may still be reading one.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the phone's chat store (and the relay) for the attachment shown
  useEffect(() => {
    let live = true;
    load(() => live);
    return () => {
      live = false;
    };
  }, []);
  return [state, setState, read] as const;
}

/**
 * Opens it under its own name: QuickLook preview and the share sheet on iOS, the open-with
 * chooser on Android. The copy stays after the sheet closes (Android targets read it later);
 * the handle's directory takes it away.
 */
async function openLocal(
  local: Extract<LocalState, { readonly status: "saved" }>,
  attachment: ChatMessageAttachment,
) {
  const named = local.temporary ? local.uri : tempFile(local.scope, attachment, local.uri)?.uri;
  if (named === undefined) return;
  const endHandoff = beginForegroundHandoff();
  try {
    await shareAsync(named, { mimeType: attachment.mimeType, dialogTitle: attachment.name });
  } catch {
    // Dismissed, or no app can take it: nothing to report.
  } finally {
    endHandoff();
  }
}

/**
 * Keeps a message's images on the phone as its preview opens (the thread's viewer shows a
 * message's images at once); resolves each to its local file, or undefined when it is gone.
 */
export function useKeepChatImages(conversationId: string, seq: number) {
  const read = useAtomCommand(chat.localAttachment, { reportFailure: false });
  return (attachments: ReadonlyArray<ChatMessageAttachment>) =>
    Promise.all(
      attachments.map(async (attachment) => {
        const result = await read({ conversationId, seq, attachment, download: true });
        if (result._tag !== "Success" || result.value.status !== "saved") return undefined;
        const kept = materialize(result.value, attachment);
        return kept.status === "saved" ? kept.uri : undefined;
      }),
    );
}

export function LocalChatImage(props: {
  readonly conversationId: string;
  readonly seq: number;
  readonly attachment: ChatMessageAttachment;
  readonly relay: ReturnType<typeof chatAttachmentRelayState>;
  /** Opens the thread's preview over the message's images, kept on the phone first. */
  readonly onOpen: (attachmentId: string) => Promise<void>;
}) {
  const m = useMessages();
  const { attachment } = props;
  const [local] = useLocalState(props.conversationId, props.seq, attachment, true, true);
  const [busy, setBusy] = useState(false);
  // Shown from the relay's link until it is opened and kept on the phone.
  const uri =
    local.status === "saved"
      ? local.uri
      : props.relay.status === "linked"
        ? props.relay.link.url
        : undefined;
  // fwai: the relay could not be asked for a link: opening asks it again and keeps the image.
  const openable = uri !== undefined || props.relay.status === "unknown";
  const ratio =
    attachment.width !== undefined && attachment.height !== undefined && attachment.height > 0
      ? attachment.width / attachment.height
      : 4 / 3;
  const width = Math.round(Math.min(240, Math.max(96, 180 * ratio)));
  return (
    // As a thread's inline image: pinch-zooms in place on iOS, a tap opens the preview.
    <ZoomableImagePressable
      key={uri}
      accessibilityRole="imagebutton"
      accessibilityLabel={attachment.name}
      disabled={!openable || busy}
      onPress={() => {
        setBusy(true);
        void props.onOpen(attachment.id).finally(() => setBusy(false));
      }}
      className="overflow-hidden rounded-2xl bg-subtle"
      style={{ width, aspectRatio: ratio, maxHeight: 280 }}
    >
      {uri === undefined ? (
        <View className="flex-1 items-center justify-center">
          {props.relay.status === "loading" || local.status === "loading" || busy ? (
            <AppActivityIndicator />
          ) : openable ? (
            <SymbolView name="photo" size={20} tintColorClassName="accent-foreground-muted" />
          ) : (
            <Text className="px-2 text-center text-2xs text-foreground-muted">
              {m(CHAT_COPY.attachmentGone)}
            </Text>
          )}
        </View>
      ) : (
        <Image
          source={{ uri }}
          style={{ width: "100%", height: "100%" }}
          contentFit="cover"
          // Never expo-image's disk cache: a recall, a clear or a sign-out could not reach it.
          cachePolicy={local.status === "saved" ? "none" : "memory"}
          recyclingKey={attachment.id}
        />
      )}
    </ZoomableImagePressable>
  );
}

export function LocalChatFile(props: {
  readonly conversationId: string;
  readonly seq: number;
  readonly attachment: ChatMessageAttachment;
  /** The relay left it out: read the phone's copy now, so the card says if it expired. */
  readonly relayGone: boolean;
}) {
  const m = useMessages();
  const { attachment } = props;
  const [local, setLocal, read] = useLocalState(
    props.conversationId,
    props.seq,
    attachment,
    props.relayGone,
  );
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks unmount so a download that finishes later never opens or saves anything
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const expired = local.status === "expired";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${m(CHAT_COPY.openAttachment)} ${attachment.name}`}
      disabled={busy || expired}
      onPress={() => {
        setBusy(true);
        const pending: Promise<LocalState | Read> =
          local.status === "saved" ? Promise.resolve(local) : read();
        void pending
          .then(async (next) => {
            // Gone from the screen (recalled or deleted meanwhile): open nothing.
            if (!mounted.current) return;
            const shown: LocalState = "uri" in next ? next : materialize(next as Read, attachment);
            setLocal(shown);
            if (shown.status === "saved") await openLocal(shown, attachment);
          })
          .finally(() => setBusy(false));
      }}
      className="w-64 flex-row items-center gap-2.5 rounded-2xl bg-subtle p-2.5"
      style={expired || busy ? { opacity: 0.7 } : undefined}
    >
      <View className="size-9 items-center justify-center rounded-xl bg-card">
        {busy ? (
          <AppActivityIndicator />
        ) : (
          <SymbolView name="doc.text" size={18} tintColorClassName="accent-foreground-muted" />
        )}
      </View>
      <View className="min-w-0 flex-1">
        <Text numberOfLines={1} className="text-sm text-foreground">
          {attachment.name}
        </Text>
        <Text numberOfLines={2} className="text-2xs text-foreground-muted">
          {expired ? m(CHAT_COPY.fileExpired) : chatFileSizeText(attachment.sizeBytes)}
        </Text>
      </View>
    </Pressable>
  );
}
