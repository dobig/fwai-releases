import type { ChatMentionCandidate } from "@t3tools/client-runtime/state/chat";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const editor = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));

const passThrough = ({ children }: { children?: ReactNode }) => children;
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, View: passThrough }));
vi.mock("react-native-reanimated", () => ({ default: { View: passThrough } }));
vi.mock("../../components/ComposerEditor", () => ({
  ComposerEditor: (props: Record<string, unknown>) => {
    editor.props = props;
    return null;
  },
}));
vi.mock("../../components/ComposerSurface", () => ({
  ComposerSurface: passThrough,
  INLINE_EDITOR_MIN_WIDTH: "40%",
  useCompactComposerEditor: () => ({ isExpanded: false, editorProps: {} }),
  useComposerChrome: () => ({ borderRadius: 20, paddingVertical: 4, controlSize: 32 }),
  useComposerTextStyle: () => ({}),
}));
vi.mock("../../components/ComposerToolbar", () => ({ ComposerActionButton: () => null }));
vi.mock("../../features/settings/appearance/useScaledTextRole", () => ({
  useComposerTextRole: () => ({}),
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({ "--color-primary-text": "#0a84ff" }),
}));
vi.mock("../../lib/nativeComposerTheme", () => ({
  createNativeComposerTheme: () => ({ text: "#000000" }),
}));
vi.mock("../../lib/composerChipPresentation", () => ({
  contextChipAccent: (accent: string | undefined) => accent,
}));

const { ChatComposerPill } = await import("./chatComposerPill");
const { useChatComposerTokens } = await import("./chatComposerTokens");

const roots: Array<() => void> = [];
afterEach(() => {
  for (const unmount of roots.splice(0)) act(unmount);
  editor.props = null;
});

function mount(node: ReactNode) {
  const root = createRoot(document.createElement("div"));
  act(() => root.render(node));
  roots.push(() => root.unmount());
  return (next: ReactNode) => act(() => root.render(next));
}

const alice = (): ReadonlyArray<ChatMentionCandidate> => [
  { userId: "u1", username: "Alice", kind: "user" },
];

function pill(value: string, mentionable?: ReadonlyArray<ChatMentionCandidate>) {
  return (
    <ChatComposerPill
      value={value}
      onChangeText={() => {}}
      placeholder="Message"
      sendLabel="Send"
      sendIcon="arrow.up"
      canSend
      onSend={() => {}}
      {...(mentionable === undefined ? {} : { mentionable })}
    />
  );
}

describe("ChatComposerPill", () => {
  it("draws a group member's @name as one highlight without an icon, never a file chip", () => {
    mount(pill("@Alice hi", alice()));
    expect(editor.props?.fwaiTokens).toEqual([
      expect.objectContaining({
        type: "chat-mention",
        label: "@Alice",
        start: 0,
        end: 6,
        iconUri: null,
        accent: "#0a84ff",
      }),
    ]);
    expect(editor.props?.chipsInert).toBe(true);
  });

  it("draws no chips in a direct chat, not even for a path or a skill", () => {
    const render = mount(pill("@src/a.ts $skill @Alice hi"));
    expect(editor.props?.fwaiTokens).toEqual([]);
    render(pill("@src/a.ts $skill @Alice hi!"));
    expect(editor.props?.fwaiTokens).toEqual([]);
  });
});

describe("useChatComposerTokens", () => {
  let renders = 0;
  function Probe(props: { value: string; candidates: ReadonlyArray<ChatMentionCandidate> }) {
    renders += 1;
    useChatComposerTokens(props.value, props.candidates, "#0a84ff");
    return null;
  }

  it("treats a rebuilt candidate list with the same people as unchanged", () => {
    renders = 0;
    const render = mount(<Probe value="@Alice hi" candidates={alice()} />);
    const first = renders;
    render(<Probe value="@Alice hi" candidates={alice()} />);
    expect(renders - first).toBe(1);
  });

  it("keeps an edit's trailing mention when the AIs load after it opens", () => {
    const seen: Array<ReadonlyArray<{ label: string }>> = [];
    function Edit(props: { candidates: ReadonlyArray<ChatMentionCandidate> }) {
      seen.push(
        useChatComposerTokens("thanks @ReviewBot", props.candidates, "#0a84ff", {
          confirmTrailingInitial: true,
        }),
      );
      return null;
    }
    const render = mount(<Edit candidates={alice()} />);
    expect(seen.at(-1)).toEqual([]);
    render(
      <Edit candidates={[...alice(), { userId: "b1", username: "ReviewBot", kind: "bot" }]} />,
    );
    expect(seen.at(-1)).toEqual([expect.objectContaining({ label: "@ReviewBot" })]);
  });
});
