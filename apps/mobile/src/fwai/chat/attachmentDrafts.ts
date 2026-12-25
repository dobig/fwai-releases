import {
  CHAT_ATTACHMENT_IMAGE_TYPES,
  chatAttachmentExtension,
  chatAttachmentNameIsVideo,
} from "@t3tools/contracts";
import type { ImagePickerResult } from "expo-image-picker";

import type { ComposerMediaSource } from "../../lib/composerImages";
import { photoName } from "./chatFileNames";

// fwai: the composer's unsent attachments belong to one conversation. The screen can switch
// conversations in place, and an upload can finish after it did: neither may carry a file across.

export interface ConversationDrafts<D> {
  readonly conversationId: string;
  readonly drafts: ReadonlyArray<D>;
}

export const emptyDrafts = <D>(conversationId: string): ConversationDrafts<D> => ({
  conversationId,
  drafts: [],
});

/** The drafts shown for `conversationId`: none when they were made in another one. */
export const draftsIn = <D>(state: ConversationDrafts<D>, conversationId: string) =>
  state.conversationId === conversationId ? state.drafts : [];

/** Changes the drafts of `conversationId`, dropping any another conversation left behind. */
export const changeDrafts = <D>(
  state: ConversationDrafts<D>,
  conversationId: string,
  change: (drafts: ReadonlyArray<D>) => ReadonlyArray<D>,
): ConversationDrafts<D> => ({ conversationId, drafts: change(draftsIn(state, conversationId)) });

/** A late result for `conversationId`'s draft; ignored once the composer moved on. */
export const updateDraft = <D extends { readonly key: string }>(
  state: ConversationDrafts<D>,
  conversationId: string,
  key: string,
  change: Partial<D>,
): ConversationDrafts<D> =>
  state.conversationId !== conversationId
    ? state
    : {
        conversationId,
        drafts: state.drafts.map((draft) => (draft.key === key ? { ...draft, ...change } : draft)),
      };

/** What a draft shows: an image or a video's first frame from the picked file, or a file icon. */
export type DraftKind = "image" | "video" | "file";

/** A picked file's kind by its name (the document picker, which says nothing else). */
export const draftKindOf = (name: string): DraftKind =>
  chatAttachmentExtension(name) in CHAT_ATTACHMENT_IMAGE_TYPES
    ? "image"
    : chatAttachmentNameIsVideo(name)
      ? "video"
      : "file";

/**
 * Runs tasks one after another, each once the one before settled. Videos upload this way: one
 * large native body in flight at a time, so picking several never holds them all at once.
 */
export const serialQueue = () => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task);
    tail = run.catch(() => undefined);
    return run;
  };
};

export interface PickedFile {
  readonly uri: string;
  readonly name: string;
  readonly sizeBytes: number | null;
  readonly kind: DraftKind;
}

const cameraPhotos = (result: ImagePickerResult | null): ReadonlyArray<PickedFile> =>
  result === null || result.canceled
    ? []
    : result.assets.map((asset) => ({
        uri: asset.uri,
        name: photoName(asset.fileName, asset.uri),
        sizeBytes: asset.fileSize ?? null,
        kind: "image" as const,
      }));

/**
 * The attachment menu's media: Take Photo is the composer's camera (upstream's
 * `useComposerCamera`), whose photo is a temporary file; Photo Library is the library picker.
 */
export async function pickChatMedia(
  source: ComposerMediaSource,
  pickLibrary: () => Promise<ReadonlyArray<PickedFile>>,
): Promise<{ readonly files: ReadonlyArray<PickedFile>; readonly temporary: boolean }> {
  if (source === "library") return { files: await pickLibrary(), temporary: false };
  return { files: cameraPhotos(await source.captureMedia(0)), temporary: true };
}

/**
 * Camera photos held by drafts. Each file serves its draft's thumbnail and upload, so it is
 * deleted only once the draft left the strip (removed, sent, or the composer closed) and its
 * upload settled; a photo that never became a draft goes at once.
 */
export function temporaryFiles(remove: (uri: string) => void) {
  const held = new Map<string, { readonly uri: string; uploading: boolean; released: boolean }>();
  const finish = (key: string) => {
    const file = held.get(key);
    if (file === undefined || file.uploading || !file.released) return;
    held.delete(key);
    remove(file.uri);
  };
  return {
    /** The draft `key` holds `uri` and is uploading it. */
    hold: (key: string, uri: string) => {
      held.set(key, { uri, uploading: true, released: false });
    },
    /** The draft's upload ended, sent or failed. */
    settled: (key: string) => {
      const file = held.get(key);
      if (file === undefined) return;
      file.uploading = false;
      finish(key);
    },
    /** The draft left the strip. */
    release: (key: string) => {
      const file = held.get(key);
      if (file === undefined) return;
      file.released = true;
      finish(key);
    },
    /** The composer closed: every draft left. */
    releaseAll: () => {
      for (const [key, file] of held) {
        file.released = true;
        finish(key);
      }
    },
    /** A photo that never became a draft. */
    discard: remove,
  };
}
