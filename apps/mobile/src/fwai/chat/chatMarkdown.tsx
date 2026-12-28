import { chatMarkdownWithoutMedia } from "@t3tools/client-runtime/state/chat";
import { useWindowDimensions, View } from "react-native";
import {
  EnrichedMarkdownText,
  type MarkdownImageSource,
  type MarkdownMediaBlock,
  type MarkdownRenderers,
} from "react-native-enriched-markdown";

import { AppText as Text } from "../../components/ui/AppText";
import { useMarkdownPreviewStyles } from "../../features/files/FileMarkdownPreview";
import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { useWideMath } from "../math/useWideMath";
import { chatMarkdownStyle } from "./chatMarkdownStyle";

/** An empty uri keeps the placeholder and skips the request, whatever the parser found. */
const NO_IMAGE: MarkdownImageSource = { uri: "" };
export const resolveNoImage = (): MarkdownImageSource => NO_IMAGE;

/** Image and video blocks drawn as links: tapping one opens it, nothing loads before. */
export function mediaAsLinks(color: string, onPress?: () => void): MarkdownRenderers {
  const link = (block: MarkdownMediaBlock & { readonly altText?: string }) => (
    <View>
      <Text
        accessibilityRole="link"
        textRole="body"
        style={{ color }}
        onPress={() => {
          onPress?.();
          void tryOpenWebLink(block.url);
        }}
      >
        {block.altText?.trim() || block.url || "image"}
      </Text>
    </View>
  );
  return { image: link, video: link };
}

/**
 * A group AI's reply as Markdown, styled like the thread feed. It comes from someone else's
 * computer, so images and media load nothing: the text is rewritten to links first, and any
 * image this parser still finds is drawn as a link and never requested. Text does not select:
 * the row's long press opens the message menu, which copies.
 */
export function ChatMarkdown(props: {
  readonly text: string;
  /** A link or the code copy button had the touch, which the row around it sees too. */
  readonly onInnerPress?: () => void;
}) {
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const { themeAppearance, mathRenderingEnabled } = useAppearancePreferences();
  const { fontScale } = useWindowDimensions();
  const markdownStyle = chatMarkdownStyle(nativeTextStyle, themeAppearance === "dark", fontScale);
  const renderers = mediaAsLinks(nativeTextStyle.linkColor, props.onInnerPress);
  const wideMath = useWideMath(
    chatMarkdownWithoutMedia(props.text),
    mathRenderingEnabled,
    nativeTextStyle.fontSize,
  );
  return (
    <View style={{ flexShrink: 1, minWidth: 0 }} onLayout={wideMath.onLayout}>
      <EnrichedMarkdownText
        markdown={wideMath.markdown}
        markdownStyle={markdownStyle}
        md4cFlags={{ latexMath: mathRenderingEnabled }}
        containerStyle={{ flexShrink: 1, minWidth: 0 }}
        flavor="github"
        selectable={false}
        renderers={renderers}
        resolveImageSource={resolveNoImage}
        onLinkPress={({ url }) => {
          props.onInnerPress?.();
          void tryOpenWebLink(url);
        }}
        onCopyPress={() => props.onInnerPress?.()}
      />
    </View>
  );
}
