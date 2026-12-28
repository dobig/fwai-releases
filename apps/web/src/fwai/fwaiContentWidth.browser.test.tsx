import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "./fwaiContentWidth.css";
import { act, render } from "../../test/render";
import { ChatCanvas } from "../components/chat/ChatCanvas";
import { createChatCanvasStore, type ChatCanvasStore } from "../components/chat/canvasStore";
import { ComposerSurface } from "../components/chat/ComposerSurface";
import { Route as GuestRoute } from "../routes/guest";

const REM = 16;
const clamp = (min: number, value: number, max: number) => Math.min(Math.max(value, min), max);
/** 85% of the pane between 46rem and 100rem, never wider than the pane. */
const comfortableChat = (pane: number) => Math.min(pane, clamp(46 * REM, 0.85 * pane, 100 * REM));

async function setViewport(width: number) {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, 900);
  onTestFinished(() => page.viewport(previous.width, previous.height));
}

function setChatWidth(value: "comfortable" | "wide" | "full") {
  const root = document.documentElement;
  const previous = root.dataset.chatWidth;
  root.dataset.chatWidth = value;
  onTestFinished(() => {
    if (previous === undefined) delete root.dataset.chatWidth;
    else root.dataset.chatWidth = previous;
  });
}

/** A chat pane laid out as ChatView nests it: the timeline lane, then the composer stack. */
function ChatPane(props: {
  readonly name: string;
  readonly width: number;
  readonly store: ChatCanvasStore;
}) {
  return (
    <div data-pane={props.name} className="flex h-[600px] shrink-0" style={{ width: props.width }}>
      <ChatCanvas
        store={props.store}
        rightPanelOpen={false}
        threadRef={null}
        preview={null}
        composerOverlayElement={null}
      >
        <div className="chat-composer-lane">
          <div data-part="message" className="chat-content-lane h-10" />
        </div>
        <div className="chat-composer-lane">
          <div data-part="stack" className="mx-auto w-full max-w-(--chat-content-max-width)">
            <ComposerSurface.Shell>
              <ComposerSurface.Host>
                <form
                  data-part="form"
                  className="mx-auto w-full min-w-0 max-w-(--chat-content-max-width)"
                />
              </ComposerSurface.Host>
            </ComposerSurface.Shell>
          </div>
        </div>
      </ChatCanvas>
    </div>
  );
}

function measure(pane: string) {
  const root = document.querySelector<HTMLElement>(`[data-pane="${pane}"]`)!;
  const box = (part: string) =>
    root.querySelector(`[data-part="${part}"]`)!.getBoundingClientRect();
  const lane = root.querySelector<HTMLElement>(".chat-composer-lane")!;
  const styles = getComputedStyle(lane);
  return {
    available:
      root.getBoundingClientRect().width -
      Number.parseFloat(styles.paddingLeft) -
      Number.parseFloat(styles.paddingRight),
    message: box("message"),
    stack: box("stack"),
    form: box("form"),
  };
}

describe("chat content width", () => {
  it.each([600, 1000, 1564, 2400])(
    "Comfortable in a %ipx pane follows the pane, and the composer matches the messages",
    async (paneWidth) => {
      setChatWidth("comfortable");
      const store = createChatCanvasStore();
      await using _screen = await render(<ChatPane name="main" width={paneWidth} store={store} />);
      const { available, message, stack, form } = measure("main");

      expect(message.width).toBeCloseTo(Math.min(comfortableChat(paneWidth), available), 0);
      expect(stack.width).toBeCloseTo(message.width, 1);
      expect(form.width).toBeCloseTo(message.width, 1);
      expect(form.left).toBeCloseTo(message.left, 1);
      // ChatCanvas lays out lanes and insets from its probe, which reads the pane's own width.
      expect(store.getState().measurements.maxChatWidth).toBeCloseTo(
        Math.max(40 * REM, clamp(46 * REM, 0.85 * paneWidth, 100 * REM)),
        0,
      );
    },
  );

  it("sizes each pane from its own width when two chats sit side by side", async () => {
    setChatWidth("comfortable");
    await using _screen = await render(
      <div className="flex">
        <ChatPane name="main" width={1600} store={createChatCanvasStore()} />
        <ChatPane name="side" width={1100} store={createChatCanvasStore()} />
      </div>,
    );
    expect(measure("main").message.width).toBeCloseTo(0.85 * 1600, 0);
    expect(measure("side").message.width).toBeCloseTo(0.85 * 1100, 0);
    expect(measure("side").form.width).toBeCloseTo(measure("side").message.width, 1);
  });

  it.each([
    ["wide", 72 * REM],
    ["full", Number.POSITIVE_INFINITY],
  ] as const)("keeps %s at its fixed width", async (setting, max) => {
    setChatWidth(setting);
    await using _screen = await render(
      <ChatPane name="main" width={2400} store={createChatCanvasStore()} />,
    );
    const { available, message, form } = measure("main");
    expect(message.width).toBeCloseTo(Math.min(max, available), 0);
    expect(form.width).toBeCloseTo(message.width, 1);
  });

  it("sizes Match chat HTML previews from the pane's chat width", async () => {
    setChatWidth("comfortable");
    const store = createChatCanvasStore();
    await using _screen = await render(<ChatPane name="main" width={1500} store={store} />);
    expect(store.getState().measurements.maxHtmlPreviewWidth).toBeCloseTo(0.85 * 1500, 0);
  });

  it("follows the pane while it is dragged", async () => {
    setChatWidth("comfortable");
    await using screen = await render(
      <ChatPane name="main" width={1000} store={createChatCanvasStore()} />,
    );
    expect(measure("main").message.width).toBeCloseTo(850, 0);
    const pane = screen.container.querySelector<HTMLElement>('[data-pane="main"]')!;
    await act(() => {
      pane.style.width = "1800px";
    });
    expect(measure("main").message.width).toBeCloseTo(1530, 0);
  });
});

describe("outside a chat canvas", () => {
  it("keeps a composer outside any pane at 46rem in a wide window", async () => {
    setChatWidth("comfortable");
    await setViewport(2200);
    await using screen = await render(
      <div style={{ width: 1200 }}>
        <ComposerSurface.Shell>
          <ComposerSurface.Host />
        </ComposerSurface.Shell>
      </div>,
    );
    const shell = screen.container.querySelector('[data-slot="composer-shell"]')!;
    expect(shell.getBoundingClientRect().width).toBeCloseTo(46 * REM, 0);
  });

  it("sizes a content pane (group chat body, guest page) from its own width", async () => {
    setChatWidth("comfortable");
    await setViewport(2200);
    await using screen = await render(
      <div data-fwai-content-pane="" style={{ width: 1500 }}>
        <div data-part="lane" className="chat-content-lane" />
        <ComposerSurface.Shell>
          <ComposerSurface.Host />
        </ComposerSurface.Shell>
      </div>,
    );
    const width = (selector: string) =>
      screen.container.querySelector(selector)!.getBoundingClientRect().width;
    expect(width('[data-part="lane"]')).toBeCloseTo(0.85 * 1500, 0);
    expect(width('[data-slot="composer-shell"]')).toBeCloseTo(0.85 * 1500, 0);
  });

  it("wraps the guest route's page in a content pane", async () => {
    const previous = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState(window.history.state, "", "/guest?share=share-1");
    onTestFinished(() => window.history.replaceState(window.history.state, "", previous));
    using _fetch = vi.spyOn(window, "fetch").mockImplementation(() => new Promise(() => {}));
    using _stream = vi.spyOn(window, "EventSource").mockImplementation(
      class extends EventTarget {
        close() {}
      } as never,
    );
    const GuestPage = GuestRoute.options.component!;
    await using screen = await render(<GuestPage />);
    // The page suspends until its lazy modules load, which a cold test server can take seconds for.
    await expect
      .poll(() => screen.container.querySelector("[data-fwai-content-pane]"), { timeout: 10_000 })
      .not.toBeNull();
    const pane = screen.container.querySelector<HTMLElement>("[data-fwai-content-pane]")!;
    expect(getComputedStyle(pane).containerType).toBe("inline-size");
    expect(pane.childElementCount).toBeGreaterThan(0);
  });
});

describe("document preview width", () => {
  // Pins the --fwai-doc-width rule; the four previews' class swaps are one-line fwai: hooks.
  const Preview = (props: { readonly width: number }) => (
    <div style={{ width: props.width }}>
      <div data-part="document" className="mx-auto max-w-(--fwai-doc-width) px-6" />
    </div>
  );
  const documentWidth = (container: HTMLElement) =>
    container.querySelector('[data-part="document"]')!.getBoundingClientRect().width;

  it.each([
    ["comfortable", 700, 700],
    ["comfortable", 1000, 56 * REM],
    ["comfortable", 1500, 0.85 * 1500],
    ["comfortable", 2400, 100 * REM],
    ["wide", 1500, 72 * REM],
    ["wide", 2400, 72 * REM],
    ["full", 1500, 1500],
    ["full", 2400, 2400],
  ] as const)("%s in a %ipx pane is %fpx", async (setting, paneWidth, expected) => {
    setChatWidth(setting);
    await using screen = await render(<Preview width={paneWidth} />);
    expect(documentWidth(screen.container)).toBeCloseTo(expected, 0);
  });
});
