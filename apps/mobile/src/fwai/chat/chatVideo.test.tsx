import type { ChatAttachmentLink, ChatMessageAttachment } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const fileSystem = vi.hoisted(() => ({
  files: new Set<string>(),
  events: [] as Array<string>,
}));

const fixture = vi.hoisted(() => ({
  linkCalls: [] as Array<Record<string, unknown>>,
  /** What the relay answers for a fresh link: the url, or nothing (gone). */
  freshUrl: "https://relay.test/f/fresh" as string | null,
  libraryKind: "video" as "video" | "image" | null,
  previews: [] as Array<unknown>,
  thumbnails: [] as Array<{ cacheKey: string; source: unknown }>,
  saved: [] as Array<[string, string, string]>,
  downloads: [] as Array<{ url: string }>,
  shares: [] as Array<{ url: string }>,
  disposed: 0,
}));

vi.mock("react-native", () => {
  const View = ({ children }: { children?: ReactNode }) => <span>{children}</span>;
  return {
    AccessibilityInfo: { announceForAccessibility: vi.fn() },
    Alert: { alert: vi.fn() },
    Platform: { OS: "ios" },
    Pressable: (props: {
      children?: ReactNode;
      accessibilityLabel?: string;
      disabled?: boolean;
      onPress?: () => void;
    }) => (
      <button
        type="button"
        aria-label={props.accessibilityLabel}
        disabled={props.disabled}
        onClick={props.onPress}
      >
        {props.children}
      </button>
    ),
    View,
  };
});
vi.mock("../../components/VideoThumbnailImage", () => ({
  VideoThumbnailImage: (props: { cacheKey: string; source: unknown }) => {
    fixture.thumbnails.push(props);
    return <img alt="" data-thumbnail={props.cacheKey} />;
  },
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/ui/VideoPreviewModal", () => ({
  VideoPreviewModal: (props: { source: unknown }) => {
    if (props.source !== null) fixture.previews.push(props.source);
    return null;
  },
}));
vi.mock("../../lib/attachmentDownload", () => ({
  downloadAttachmentForPreview: (input: { url: string }) => {
    fixture.downloads.push(input);
    return Promise.resolve({
      uri: "file:///cache/clip.mp4",
      share: () => Promise.resolve(),
      dispose: () => void (fixture.disposed += 1),
    });
  },
  downloadAndShareAttachment: (input: { url: string }) => {
    fixture.shares.push(input);
    return Promise.resolve();
  },
}));
vi.mock("../../lib/saveToMediaLibrary", () => ({
  mediaLibraryKind: () => fixture.libraryKind,
  saveToMediaLibrary: (uri: string, mimeType: string, name: string) => {
    fixture.saved.push([uri, mimeType, name]);
    return Promise.resolve();
  },
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("expo-file-system", () => {
  class File {
    readonly uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get exists() {
      return fileSystem.files.has(this.uri);
    }
    delete() {
      fileSystem.events.push(`delete:${this.uri}`);
      fileSystem.files.delete(this.uri);
    }
    async copy(destination: File) {
      await Promise.resolve();
      fileSystem.events.push(`copied:${destination.uri}`);
      fileSystem.files.add(destination.uri);
    }
  }
  class Directory extends File {
    create() {}
  }
  return { File, Directory, Paths: { cache: { uri: "file:///cache" } } };
});
vi.mock("../../state/chat", () => ({ chat: { attachmentLinks: "attachmentLinks" } }));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => (input: Record<string, unknown>) => {
    fixture.linkCalls.push(input);
    const url = fixture.freshUrl;
    return Promise.resolve({
      _tag: "Success",
      value: new Map(
        url === null ? [] : [["v1", { id: "v1", url, expiresAt: "2026-12-08T12:00:00Z" }]],
      ),
    });
  },
}));

const { CHAT_VIDEO_LINK_MIN_REMAINING_MS, chatAttachmentRelayState } =
  await import("@t3tools/client-runtime/state/chat");
const { ChatVideo, withVideoUploadBody } = await import("./chatVideo");

const video: ChatMessageAttachment = {
  id: "v1",
  kind: "file",
  name: "clip.mp4",
  mimeType: "video/mp4",
  sizeBytes: 12 * 1024 * 1024,
};
const shown: ChatAttachmentLink = {
  id: "v1",
  url: "https://relay.test/f/shown",
  expiresAt: "2026-12-08T10:05:00Z",
};

type Relay = ReturnType<typeof chatAttachmentRelayState>;

const roots: Array<() => void> = [];
afterEach(() => {
  for (const unmount of roots.splice(0)) unmount();
  fixture.linkCalls.length = 0;
  fixture.previews.length = 0;
  fixture.thumbnails.length = 0;
  fixture.saved.length = 0;
  fixture.downloads.length = 0;
  fixture.shares.length = 0;
  fixture.disposed = 0;
  fixture.freshUrl = "https://relay.test/f/fresh";
  fixture.libraryKind = "video";
});

async function render(relay: Relay) {
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<ChatVideo conversationId="c1" video={video} relay={relay} />));
  roots.push(() => act(() => root.unmount()));
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((element) =>
      element.getAttribute("aria-label")?.startsWith(label),
    );
  const press = async (label: string) => {
    const target = button(label);
    if (target === undefined) throw new Error(`no ${label} button`);
    await act(async () => target.click());
  };
  return { container, button, press };
}

const linked = (link = shown): Relay =>
  chatAttachmentRelayState({ links: new Map([["v1", link]]), failed: false }, "v1");

describe("ChatVideo", () => {
  it("shows the first frame from the row's link, kept in memory under the video's id", async () => {
    const { container } = await render(linked());
    expect(fixture.thumbnails.at(-1)).toEqual({ cacheKey: "chat-video:v1", source: shown.url });
    expect(container.textContent).toContain("12.0 MB");
    expect(fixture.linkCalls).toEqual([]);
  });

  it("opens the player on a link with 30 minutes left, its save bar driven by the same link", async () => {
    const { press } = await render(linked());
    await press("Play");
    expect(fixture.linkCalls).toEqual([
      { conversationId: "c1", ids: ["v1"], minRemainingMs: CHAT_VIDEO_LINK_MIN_REMAINING_MS },
    ]);
    const media = { name: "clip.mp4", mimeType: "video/mp4", uri: "https://relay.test/f/fresh" };
    expect(fixture.previews.at(-1)).toEqual({ type: "media", ...media, actionsSource: media });
  });

  it("saves to the library from a fresh link, then deletes the downloaded copy", async () => {
    const { container, press } = await render(linked());
    await press("Save video");
    expect(fixture.linkCalls.at(-1)?.minRemainingMs).toBe(CHAT_VIDEO_LINK_MIN_REMAINING_MS);
    expect(fixture.downloads.map((input) => input.url)).toEqual(["https://relay.test/f/fresh"]);
    expect(fixture.saved).toEqual([["file:///cache/clip.mp4", "video/mp4", "clip.mp4"]]);
    expect(fixture.disposed).toBe(1);
    expect(fixture.shares).toEqual([]);
    expect(container.textContent).toContain("Saved");
  });

  it("falls back to the share sheet where the library takes no videos (Android 9 and older)", async () => {
    fixture.libraryKind = null;
    const { press } = await render(linked());
    await press("Save video");
    expect(fixture.shares.map((input) => input.url)).toEqual(["https://relay.test/f/fresh"]);
    expect(fixture.saved).toEqual([]);
  });

  it("opens nothing when the relay no longer has it", async () => {
    fixture.freshUrl = null;
    const { press } = await render(linked());
    await press("Play");
    await press("Save video");
    expect(fixture.previews).toEqual([]);
    expect(fixture.downloads).toEqual([]);
  });

  it("asks again from an unknown state, and says gone with no save once the relay left it out", async () => {
    const unknown = await render({ status: "unknown" });
    expect(fixture.thumbnails).toEqual([]);
    await unknown.press("Play");
    expect(fixture.previews).toHaveLength(1);

    const gone = await render({ status: "gone" });
    expect(gone.container.textContent).toContain("This file is no longer available.");
    expect(gone.button("Save video")).toBeUndefined();
    expect(gone.button("Play")).toBeUndefined();
  });
});

describe("withVideoUploadBody", () => {
  it("reads a cache copy only once it is written, and deletes it after the upload", async () => {
    const copyUri = "file:///cache/fwai-chat-uploads/uuid.video";
    vi.stubGlobal("fetch", (url: string) => {
      fileSystem.events.push(`fetch:${url}`);
      // The picker's content:// URI is unreadable; the copy reads only once it exists.
      const ok = url === copyUri && fileSystem.files.has(url);
      return Promise.resolve({ blob: () => Promise.resolve(new Blob(ok ? ["video"] : [])) });
    });
    try {
      const size = await withVideoUploadBody("content://media/1", (blob) =>
        Promise.resolve(blob.size),
      );
      expect(size).toBe(5);
      expect(fileSystem.events).toEqual([
        "fetch:content://media/1",
        `copied:${copyUri}`,
        `fetch:${copyUri}`,
        `delete:${copyUri}`,
      ]);
      expect(fileSystem.files.has(copyUri)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
