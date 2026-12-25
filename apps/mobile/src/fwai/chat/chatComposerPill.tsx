import type { ComponentProps, ReactNode } from "react";
import type { ChatMentionCandidate } from "@t3tools/client-runtime/state/chat";
import { Platform, View } from "react-native";
import Animated from "react-native-reanimated";

import { ComposerEditor, type ComposerEditorSelection } from "../../components/ComposerEditor";
import {
  ComposerSurface,
  INLINE_EDITOR_MIN_WIDTH,
  useCompactComposerEditor,
  useComposerChrome,
  useComposerTextStyle,
} from "../../components/ComposerSurface";
import { ComposerActionButton } from "../../components/ComposerToolbar";
import { useComposerTextRole } from "../../features/settings/appearance/useScaledTextRole";
import { contextChipAccent } from "../../lib/composerChipPresentation";
import { createNativeComposerTheme } from "../../lib/nativeComposerTheme";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { EMPTY_CANDIDATES, useChatComposerTokens } from "./chatComposerTokens";

// fwai: the chat composer in the thread composer's chrome, laid out as the issue comment box does
// (IssueCommentComposer's one-row branch): leading controls, a draft that grows, a round send.

// The thread composer's editor starts after its attachment button; without one, keep its inset.
const EDITOR_LEADING_INSET = 14;

export function ChatComposerPill(props: {
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  readonly selection?: ComposerEditorSelection;
  readonly onSelectionChange?: (selection: ComposerEditorSelection) => void;
  readonly placeholder: string;
  readonly autoFocus?: boolean;
  /** The attachment and @ controls, before the draft, sized by `useComposerChrome`. */
  readonly leading?: ReactNode;
  readonly sendLabel: string;
  readonly sendIcon: ComponentProps<typeof ComposerActionButton>["icon"];
  readonly canSend: boolean;
  readonly onSend: () => void;
  /** Groups: the members and AIs whose `@name` is marked. Nothing else becomes a chip. */
  readonly mentionable?: ReadonlyArray<ChatMentionCandidate>;
  /** A name the draft already ends with is marked at once, as for a sent message being edited. */
  readonly confirmTrailingInitial?: boolean;
}) {
  const text = useComposerTextRole();
  const textStyle = useComposerTextStyle(text);
  const chrome = useComposerChrome();
  const compactEditor = useCompactComposerEditor(
    text,
    props.value.length > 0,
    Platform.OS === "ios",
  );
  const theme = useUniwindTheme();
  const accent = contextChipAccent(
    theme["--color-primary-text"],
    theme,
    createNativeComposerTheme(theme).text,
  );
  const mentionTokens = useChatComposerTokens(
    props.value,
    props.mentionable ?? EMPTY_CANDIDATES,
    accent,
    { confirmTrailingInitial: props.confirmTrailingInitial === true },
  );
  return (
    <ComposerSurface
      animateLayout={false}
      style={{
        borderRadius: chrome.borderRadius,
        borderCurve: "circular",
        overflow: "hidden",
        paddingVertical: chrome.paddingVertical,
      }}
    >
      <View onLayout={compactEditor.onRowLayout}>
        <View className="flex-row items-end">
          {props.leading ?? <View style={{ width: EDITOR_LEADING_INSET - 8 }} />}
          <Animated.View
            className="min-w-0 flex-1"
            onLayout={compactEditor.onEditorLayout}
            style={[
              { minWidth: compactEditor.isExpanded ? 0 : INLINE_EDITOR_MIN_WIDTH },
              compactEditor.containerStyle,
              compactEditor.isExpanded ? { flex: 0, width: 0 } : undefined,
            ]}
          />
          <Animated.View style={compactEditor.editorStyle}>
            <ComposerEditor
              multiline
              value={props.value}
              {...(props.selection === undefined ? {} : { selection: props.selection })}
              {...(props.autoFocus === undefined ? {} : { autoFocus: props.autoFocus })}
              onChangeText={props.onChangeText}
              {...(props.onSelectionChange === undefined
                ? {}
                : { onSelectionChange: props.onSelectionChange })}
              placeholder={props.placeholder}
              fwaiTokens={mentionTokens}
              chipsInert
              onSubmit={props.onSend}
              submitTitle={props.sendLabel}
              {...compactEditor.editorProps}
              textStyle={textStyle}
            />
          </Animated.View>
          <View
            className="min-w-0 shrink flex-row items-center"
            style={compactEditor.isExpanded ? { flex: 1, justifyContent: "flex-end" } : undefined}
          >
            <ComposerActionButton
              size={chrome.controlSize}
              accessibilityLabel={props.sendLabel}
              icon={props.sendIcon}
              variant="primary"
              disabled={!props.canSend}
              onPress={props.onSend}
            />
          </View>
        </View>
      </View>
    </ComposerSurface>
  );
}
