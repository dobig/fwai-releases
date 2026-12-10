import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createPreviewStreamClient } from "./serverBrowserStream.ts";

class FakeSocket extends EventTarget {
  static urls: Array<URL> = [];
  readyState = 0;
  binaryType = "";
  constructor(url: string) {
    super();
    FakeSocket.urls.push(new URL(url));
  }
  send() {}
  close() {
    this.readyState = 3;
  }
}

const access = {
  httpBase: "http://preview.test/api/preview-stream",
  wsBase: "ws://preview.test/api/preview-stream",
  query: {},
  credentials: true,
};
const events = {
  onFrame: vi.fn(),
  onViewport: vi.fn(),
  onConnectedChange: vi.fn(),
  onUnauthorized: vi.fn(),
};
const resumeIdOf = (threadId: string, tabId: string, resumeId?: string) => {
  const client = createPreviewStreamClient(
    { access, threadId, tabId, maxWidth: 860, maxHeight: 1570, resumeId },
    events,
  );
  client.stop();
  return FakeSocket.urls.at(-1)!.searchParams.get("resumeId");
};

describe("fwai preview stream resume id", () => {
  beforeEach(() => {
    FakeSocket.urls = [];
    vi.stubGlobal("WebSocket", FakeSocket);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is the same for every connection to a tab, and differs between tabs", () => {
    const first = resumeIdOf("thread", "tab-1");
    expect(first).toMatch(/^[\w-]{8,128}$/);
    expect(resumeIdOf("thread", "tab-1")).toBe(first);
    expect(resumeIdOf("thread", "tab-2")).not.toBe(first);
  });

  it("is the one a WebView passes in, which survives its reloads", () => {
    expect(resumeIdOf("thread", "tab-1", "from-react-native")).toBe("from-react-native");
  });
});
