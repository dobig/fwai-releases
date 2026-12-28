import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  StyleSheet: { hairlineWidth: 0.5 },
  View: (props: { children?: unknown }) => props.children,
  useWindowDimensions: () => ({ fontScale: 1 }),
}));
vi.mock("react-native-enriched-markdown", () => ({ EnrichedMarkdownText: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: unknown }) => props.children,
}));
vi.mock("../../features/files/FileMarkdownPreview", () => ({
  useMarkdownPreviewStyles: () => ({
    nativeTextStyle: { color: "#body", linkColor: "#link", fontSize: 16, lineHeight: 24 },
  }),
}));
const appearance = vi.hoisted(() => ({ themeAppearance: "dark", mathRenderingEnabled: true }));
vi.mock("../../features/settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => appearance,
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenWebLink: async () => true }));
vi.mock("../math/useWideMath", () => ({
  useWideMath: (markdown: string) => ({ markdown, onLayout: undefined }),
}));

const { ChatMarkdown } = await import("./chatMarkdown");

/** The texts that got past the CommonMark rewrite on web (V8). */
const BYPASSES = [
  ':codex-followup[hi]{prompt="`"} ![leak](https://evil.test/dir1.png) `',
  "$$\n```\n$$\n![leak](https://evil.test/mathfence.png)\n```",
  "\\[\n```\n\\]\n![leak](https://evil.test/texfence.png)\n```",
  "-      ![leak](https://evil.test/list5.png)",
];

describe("ChatMarkdown on mobile", () => {
  it("V8: requests no image and draws image and video blocks as links, whatever md4c finds", () => {
    // Its hooks are mocked here, so the component renders as a plain call.
    const outer = ChatMarkdown({ text: BYPASSES.join("\n\n") }) as ReactElement<{
      children: ReactElement<Record<string, unknown>>;
    }>;
    const props = outer.props.children.props;
    // The native view asks before loading any image, in any placement; the answer is "nothing".
    const resolve = props.resolveImageSource as (image: { url: string }) => { uri: string };
    expect(resolve({ url: "https://evil.test/dir1.png" })).toEqual({ uri: "" });
    // Block images and <video> become link text instead of native media views.
    const renderers = props.renderers as Record<
      "image" | "video",
      (block: { url: string; altText?: string }) => ReactElement | undefined
    >;
    for (const kind of ["image", "video"] as const) {
      const element = renderers[kind]({ url: "https://evil.test/x.mp4", altText: "" });
      expect(element, kind).toBeDefined();
    }
    expect(props.selectable).toBe(false);
  });

  it("renders formulas as the Render math switch says, as replies in a thread do", () => {
    const latexMath = () =>
      (
        ChatMarkdown({ text: "$x^2$" }) as ReactElement<{
          children: ReactElement<{ md4cFlags: { latexMath: boolean } }>;
        }>
      ).props.children.props.md4cFlags.latexMath;
    expect(latexMath()).toBe(true);
    appearance.mathRenderingEnabled = false;
    expect(latexMath()).toBe(false);
  });
});
