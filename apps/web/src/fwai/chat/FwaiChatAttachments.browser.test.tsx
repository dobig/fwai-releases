import type { ClientCapabilities as CapabilityTypes } from "@t3tools/client-runtime/platform";
import type { Connectivity as ConnectivityTypes } from "@t3tools/client-runtime/connection";
import type {
  ManagedRelay as ManagedRelayTypes,
  SharedThreads as SharedThreadsTypes,
} from "@t3tools/client-runtime/relay";
import type {
  ChatConversationSummary,
  ChatMessage,
  ChatMessageAttachment,
  RelayChatSendRequest,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
// A one-second VP9 clip (ffmpeg gradients), so the poster and the player load a real video.
import clipUrl from "../../../test/fixtures/chat-clip.webm?url";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

/** With VITE_FWAI_CHAT_SHOTS=1, review screenshots land in the gitignored __screenshots__. */
async function shot(name: string) {
  if (import.meta.env.VITE_FWAI_CHAT_SHOTS !== "1") return;
  await page.screenshot({ path: `__screenshots__/attachments/${name}.png` });
}

/** A direct conversation between usr_me and alice, with what the relay was sent and asked. */
const relay = vi.hoisted(() => ({
  messages: [] as Array<ChatMessage>,
  sends: [] as Array<RelayChatSendRequest>,
  uploads: [] as Array<string>,
  linkRequests: [] as Array<ReadonlyArray<string>>,
  /** Attachment ids the relay will not link: taken back, or out of reach. */
  gone: new Set<string>(),
  /** Link requests that fail before the relay answers (offline, an account switch meanwhile). */
  failLinks: 0,
  /** A playable clip the relay's video links point at. */
  videoUrl: "",
  /** The conversation is read-only (the other side cannot take messages). */
  readonly: false,
}));

const T0 = "2026-12-05T09:00:00.000Z";

/** A picture to show inline, drawn here so the test needs no network. */
function picture(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  const gradient = context.createLinearGradient(0, 0, width, height);
  gradient.addColorStop(0, "#6366f1");
  gradient.addColorStop(1, "#22d3ee");
  context.fillStyle = gradient;
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#ffffff";
  context.font = "bold 28px sans-serif";
  context.fillText("build #482 ✓", 24, height / 2);
  return canvas.toDataURL("image/png");
}

vi.mock(import("~/state/chat"), async () => {
  const Effect = await import("effect/Effect");
  const PubSub = await import("effect/PubSub");
  const { createChatAtoms, RelayChat, RelayChatConversations } =
    await import("@t3tools/client-runtime/state/chat");
  const { ManagedRelay, SharedThreads } = await import("@t3tools/client-runtime/relay");
  const { layerWebChatStore } = await import("./chatLocalStore");
  const { Connectivity } = await import("@t3tools/client-runtime/connection");
  const { ClientCapabilities } = await import("@t3tools/client-runtime/platform");
  const Layer = await import("effect/Layer");
  const Stream = await import("effect/Stream");
  const { Atom } = await import("effect/reactivity");
  const summary = (): ChatConversationSummary => ({
    id: "d1",
    kind: "dm",
    title: null,
    seq: relay.messages.at(-1)?.seq ?? 0,
    lastReadSeq: relay.messages.at(-1)?.seq ?? 0,
    unreadCount: 0,
    lastMessage: null,
    muted: false,
    state: "active",
    members: [
      { userId: "usr_me", username: "me", role: "member", state: "active" },
      { userId: "usr_alice", username: "alice", role: "member", state: "active" },
    ],
    canSend: !relay.readonly,
    readonlyReason: relay.readonly ? "unavailable" : null,
    updatedAt: T0,
  });
  let uploaded = 0;
  const linksFor = (ids: ReadonlyArray<string>) => ({
    links: ids
      .filter((id) => !relay.gone.has(id))
      .map((id) => ({
        id,
        // Tagged with the id, so a test can tell which image was downloaded.
        url: id.startsWith("img")
          ? `${picture(640, 360)}#${id}`
          : id.startsWith("vid")
            ? relay.videoUrl
            : `https://relay.test/files/${id}`,
        // An older relay's 10-minute video link: a player asks for one that lasts longer.
        expiresAt: id.startsWith("vid")
          ? new Date(Date.now() + 10 * 60_000).toISOString()
          : "2999-01-01T00:00:00.000Z",
      })),
  });
  const fakeChatClient = {
    getChatPreferences: () => Effect.succeed({ enabled: true, updatedAt: null }),
    listChatConversations: () => Effect.sync(() => ({ conversations: [summary()] })),
    listChatContacts: () => Effect.succeed({ contacts: [] }),
    listChatContactRequests: () => Effect.succeed({ incoming: [], outgoing: [] }),
    listChatInvitations: () => Effect.succeed({ invitations: [] }),
    listChatBlocks: () => Effect.succeed({ blocks: [] }),
    listChatMessages: () =>
      Effect.sync(() => ({ messages: relay.messages, hasMore: false, conversation: summary() })),
    markChatRead: ({ payload }: { readonly payload: { readonly seq: number } }) =>
      Effect.succeed({ lastReadSeq: payload.seq }),
    uploadChatAttachment: ({
      query,
      payload,
    }: {
      readonly query: { readonly name: string };
      readonly payload: Uint8Array;
    }) =>
      Effect.sync(() => {
        relay.uploads.push(query.name);
        uploaded += 1;
        const attachment: ChatMessageAttachment = {
          id: `up-${uploaded}`,
          kind: query.name.endsWith(".png") ? "image" : "file",
          name: query.name,
          mimeType: query.name.endsWith(".png")
            ? "image/png"
            : query.name.endsWith(".mov")
              ? "video/quicktime"
              : "text/plain",
          sizeBytes: payload.length,
        };
        return { attachment, expiresAt: "2999-01-01T00:00:00.000Z" };
      }),
    linkChatAttachments: ({ payload }: { readonly payload: { readonly ids: Array<string> } }) =>
      Effect.suspend(() => {
        relay.linkRequests.push(payload.ids);
        if (relay.failLinks > 0) {
          relay.failLinks -= 1;
          return Effect.fail(
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "call relay chat",
              cause: null,
              status: 503,
            }),
          );
        }
        return Effect.succeed(linksFor(payload.ids));
      }),
    sendChatMessage: ({ payload }: { readonly payload: RelayChatSendRequest }) =>
      Effect.sync(() => {
        relay.sends.push(payload);
        const message: ChatMessage = {
          conversationId: "d1",
          seq: relay.messages.length + 1,
          authorKind: "user",
          authorId: "usr_me",
          authorUsername: "me",
          clientMessageId: payload.clientMessageId,
          body: payload.body,
          mentions: [],
          replyToSeq: null,
          createdAt: T0,
          attachments: (payload.attachmentIds ?? []).map((id) => ({
            id,
            kind: "file",
            name: "notes.md",
            mimeType: "text/plain",
            sizeBytes: 12,
          })),
        };
        relay.messages = [...relay.messages, message];
        return { message, created: true };
      }),
  };
  const layer = Layer.effect(
    RelayChatConversations.RelayChatConversations,
    RelayChatConversations.make(),
  ).pipe(
    Layer.provideMerge(Layer.effect(RelayChat.RelayChat, RelayChat.make())),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ManagedRelay.ManagedRelayClient, {
          chatCall: (call: {
            readonly request: { readonly call: (client: never, headers: unknown) => unknown };
          }) => call.request.call(fakeChatClient as never, {}),
        } as unknown as ManagedRelayTypes.ManagedRelayClient["Service"]),
        Layer.effect(
          SharedThreads.RelaySharedThreads,
          PubSub.unbounded<SharedThreadsTypes.ChatChange>().pipe(
            Effect.map(
              (chatChanges) =>
                ({ chatChanges }) as unknown as SharedThreadsTypes.RelaySharedThreads["Service"],
            ),
          ),
        ),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Effect.succeedSome({ accountId: "usr_me" }),
          clerkToken: Effect.succeed("token"),
        } as unknown as CapabilityTypes.CloudSession["Service"]),
        Layer.succeed(Connectivity.Connectivity, {
          status: Effect.succeed("online"),
          changes: Stream.empty,
        } as unknown as ConnectivityTypes.Connectivity["Service"]),
        Layer.succeed(RelayChat.ChatPreferencesCache, {
          getItem: () => "1",
          setItem: () => {},
        }),
        // The page's own store (in memory under test), whose copies have blob URLs.
        layerWebChatStore,
      ),
    ),
  );
  return { chat: createChatAtoms(Atom.runtime(layer)) };
});

vi.mock(import("../../components/sharing/colleagues"), async (original) => ({
  ...(await original()),
  useSignedInUserId: () => "usr_me",
  useOrganizationDirectory: () => null,
}));

const { FwaiChatConversationPage } = await import("./FwaiChatPages");

const fromAlice = (seq: number, body: string, attachments: Array<ChatMessageAttachment>) =>
  ({
    conversationId: "d1",
    seq,
    authorKind: "user",
    authorId: "usr_alice",
    authorUsername: "alice",
    clientMessageId: null,
    body,
    mentions: [],
    replyToSeq: null,
    createdAt: T0,
    attachments,
  }) satisfies ChatMessage;

describe("chat attachments", () => {
  it("shows images inline and files as links, and sends picked files with the message", async () => {
    relay.messages = [
      fromAlice(1, "The deploy passed, screenshot attached", [
        {
          id: "img-1",
          kind: "image",
          name: "deploy.png",
          mimeType: "image/png",
          sizeBytes: 182_000,
          width: 640,
          height: 360,
        },
      ]),
      fromAlice(2, "", [
        {
          id: "file-1",
          kind: "file",
          name: "release-notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 2_400_000,
        },
        {
          id: "file-gone",
          kind: "file",
          name: "old.log",
          mimeType: "text/plain",
          sizeBytes: 900,
        },
      ]),
    ];
    relay.gone.add("file-gone");
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="d1" />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("img", { name: "deploy.png" })).toBeVisible();
    const pdf = screen.getByRole("button", { name: "Open release-notes.pdf" });
    // Opened from this device's copy, kept there first (plan §5).
    await expect.element(pdf).toBeVisible();
    await expect.element(screen.getByText("2.3 MB")).toBeVisible();
    // The relay left this one out and this device never kept it: expired.
    await expect
      .element(screen.getByText("This file has expired. Your other devices may still have it."))
      .toBeVisible();
    expect(relay.linkRequests.flat()).toEqual(
      expect.arrayContaining(["img-1", "file-1", "file-gone"]),
    );
    await shot("timeline");

    const input = document.querySelector<HTMLInputElement>('[data-testid="chat-attach-input"]')!;
    await userEvent.upload(input, [
      new File(["# Notes\n- ship"], "notes.md", { type: "text/markdown" }),
      new File(["MZ"], "setup.exe", { type: "application/octet-stream" }),
    ]);
    await expect.element(screen.getByText("notes.md")).toBeVisible();
    // Refused before upload: not on the relay's list.
    // The upload starts once the account is in line, after the draft shows.
    await vi.waitFor(() => expect(relay.uploads).toEqual(["notes.md"]));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-chat-attachment-draft="ready"]')).not.toBeNull(),
    );
    await shot("composer-draft");

    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(relay.sends).toHaveLength(1));
    expect(relay.sends[0]).toMatchObject({ body: "", attachmentIds: ["up-1"] });
    await expect.element(screen.getByRole("button", { name: "Open notes.md" })).toBeVisible();
    expect(document.querySelector("[data-chat-attachment-draft]")).toBeNull();
    await shot("sent");
  });

  it("opens a message's images in the thread's gallery, keeping only what was opened", async () => {
    const image = (id: string, name: string): ChatMessageAttachment => ({
      id,
      kind: "image",
      name,
      mimeType: "image/png",
      sizeBytes: 64_000,
      width: 640,
      height: 360,
    });
    relay.messages = [
      fromAlice(1, "Before and after", [
        image("img-before", "before.png"),
        image("img-after", "after.png"),
      ]),
      fromAlice(2, "Unrelated", [image("img-other", "other.png")]),
    ];
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="d1" />
      </AppAtomRegistryProvider>,
    );
    const thumbnail = (name: string) =>
      document.querySelector<HTMLImageElement>(`img[alt="${name}"]`)?.getAttribute("src") ?? "";
    // Never opened: shown from the relay's link, not kept here.
    await vi.waitFor(() => expect(thumbnail("before.png")).toMatch(/^data:image\/png/));
    expect(thumbnail("after.png")).toMatch(/^data:image\/png/);
    expect(thumbnail("other.png")).toMatch(/^data:image\/png/);

    const shown = () =>
      document.querySelector<HTMLImageElement>('[role="dialog"] img')?.getAttribute("src") ?? "";
    await userEvent.click(screen.getByRole("button", { name: "Preview before.png" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    // The thread's gallery over the message's images, each kept on this device and shown from it.
    await vi.waitFor(() => expect(shown()).toMatch(/^blob:/));
    const first = shown();
    // The arrow keys reach the gallery once its focus has moved in.
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(
        true,
      ),
    );
    await userEvent.keyboard("{ArrowRight}");
    await vi.waitFor(() => expect(shown()).not.toBe(first));
    expect(shown()).toMatch(/^blob:/);
    await shot("preview");
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    // The message's thumbnails now read the kept copies; another message's were never fetched.
    await vi.waitFor(() => expect(thumbnail("before.png")).toMatch(/^blob:/));
    await vi.waitFor(() => expect(thumbnail("after.png")).toMatch(/^blob:/));
    expect(thumbnail("other.png")).toMatch(/^data:image\/png/);
  });

  it("opens an image never kept here from the relay when its link could not be read", async () => {
    const image = (id: string, name: string): ChatMessageAttachment => ({
      id,
      kind: "image",
      name,
      mimeType: "image/png",
      sizeBytes: 64_000,
      width: 640,
      height: 360,
    });
    relay.messages = [
      fromAlice(1, "Fresh", [image("img-fresh", "fresh.png")]),
      fromAlice(2, "Old", [image("img-expired", "expired.png")]),
    ];
    relay.gone.add("img-expired");
    // Each message's link request fails once, as one does while the account settles.
    relay.failLinks = 2;
    const fetched: Array<string> = [];
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      fetched.push(String(input));
      return realFetch(input, init);
    });
    // Only the relay's image links: the page also polls for its environment on its own schedule.
    const downloads = () =>
      fetched
        .filter((url) => url.startsWith("data:image/png"))
        .map((url) => url.slice(url.lastIndexOf("#") + 1));
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <FwaiChatConversationPage conversationId="d1" />
        </AppAtomRegistryProvider>,
      );
      // Not on this device and no link yet: still openable, nothing fetched.
      const fresh = screen.getByRole("button", { name: "Preview fresh.png" });
      await expect.element(fresh).toBeEnabled();
      expect(downloads()).toEqual([]);

      await userEvent.click(fresh);
      const dialog = page.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      const shown = () =>
        document.querySelector<HTMLImageElement>('[role="dialog"] img')?.getAttribute("src") ?? "";
      // Fetched from the relay, kept, and shown from this device's copy.
      await vi.waitFor(() => expect(shown()).toMatch(/^blob:/));
      expect(downloads()).toEqual(["img-fresh"]);
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
      await vi.waitFor(() =>
        expect(
          document.querySelector<HTMLImageElement>('img[alt="fresh.png"]')?.getAttribute("src"),
        ).toMatch(/^blob:/),
      );

      // The relay no longer has this one: opening asks it again, then shows nothing.
      const asked = relay.linkRequests.filter((ids) => ids.includes("img-expired")).length;
      await userEvent.click(screen.getByRole("button", { name: "Preview expired.png" }));
      await vi.waitFor(() =>
        expect(relay.linkRequests.filter((ids) => ids.includes("img-expired")).length).toBe(
          asked + 1,
        ),
      );
      await expect
        .element(screen.getByRole("button", { name: "Preview expired.png" }))
        .toBeEnabled();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(downloads()).toEqual(["img-fresh"]);
      expect(document.querySelector('img[alt="expired.png"]')).toBeNull();
    } finally {
      spy.mockRestore();
      relay.failLinks = 0;
    }
  });

  it("shows videos as first frames that open the player, each with its own save", async () => {
    relay.videoUrl = new URL(clipUrl, location.href).href;
    relay.readonly = true;
    relay.linkRequests = [];
    const video = (id: string, name: string, mimeType: string): ChatMessageAttachment => ({
      id,
      kind: "file",
      name,
      mimeType,
      sizeBytes: 12_300_000,
    });
    relay.messages = [
      fromAlice(1, "Two takes", [
        video("vid-1", "clip.mp4", "video/mp4"),
        video("vid-2", "take2.mov", "video/quicktime"),
      ]),
      fromAlice(2, "", [video("vid-gone", "old.mp4", "video/mp4")]),
    ];
    relay.gone.add("vid-gone");
    const downloads: Array<string> = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloads.push(this.download);
    });
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <FwaiChatConversationPage conversationId="d1" />
        </AppAtomRegistryProvider>,
      );
      // First frames from the relay's link, not file cards.
      await vi.waitFor(() =>
        expect(document.querySelectorAll("[data-chat-video] video[preload]")).toHaveLength(2),
      );
      expect(document.querySelector('[data-chat-file="clip.mp4"]')).toBeNull();
      await expect.element(screen.getByText("This file is no longer available.")).toBeVisible();
      // One save per video, in a read-only conversation too; none for the gone one.
      const saves = () =>
        document.querySelectorAll<HTMLButtonElement>('button[aria-label="Save video"]');
      await vi.waitFor(() => expect(saves()).toHaveLength(2));
      await vi.waitFor(() =>
        expect(
          document.querySelector<HTMLVideoElement>('[data-chat-video="clip.mp4"] video')
            ?.readyState,
        ).toBeGreaterThan(0),
      );
      await shot("videos");

      const asked = relay.linkRequests.length;
      saves()[1]!.click();
      await vi.waitFor(() => expect(downloads).toEqual(["take2.mov"]));
      // A link that lasts: the timeline's 10-minute one is asked for again.
      expect(relay.linkRequests.slice(asked)).toEqual([["vid-2"]]);

      await userEvent.click(screen.getByRole("button", { name: "Play clip.mp4" }));
      const dialog = page.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      const player = () => document.querySelector<HTMLVideoElement>('[role="dialog"] video');
      await vi.waitFor(() => expect(player()?.src).toBe(relay.videoUrl));
      // The browser's own controls: a seek bar, volume and full screen.
      expect(player()?.controls).toBe(true);
      expect(relay.linkRequests.slice(asked)).toEqual([["vid-2"], ["vid-1"]]);
      await shot("video-player");
      await userEvent.keyboard("{Escape}");
      await expect.element(dialog).not.toBeInTheDocument();
    } finally {
      click.mockRestore();
      relay.readonly = false;
    }
  });

  it("previews a picked video by its name, even with no type", async () => {
    relay.videoUrl = new URL(clipUrl, location.href).href;
    relay.messages = [];
    relay.uploads = [];
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiChatConversationPage conversationId="d1" />
      </AppAtomRegistryProvider>,
    );
    const clip = await (await fetch(relay.videoUrl)).blob();
    const input = document.querySelector<HTMLInputElement>('[data-testid="chat-attach-input"]')!;
    await userEvent.upload(input, [new File([clip], "screen.mov", { type: "" })]);
    await expect.element(screen.getByText("screen.mov")).toBeVisible();
    await vi.waitFor(() =>
      expect(
        document
          .querySelector<HTMLVideoElement>("[data-chat-attachment-draft] video")
          ?.src.startsWith("blob:"),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(relay.uploads).toEqual(["screen.mov"]));
    await shot("video-draft");
  });
});
