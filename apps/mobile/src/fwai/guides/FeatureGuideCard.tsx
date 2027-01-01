import type { PagedFeatureGuide } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type ViewInstance,
} from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { StageBox } from "./featureGuideContent";

const GUTTER = 16;
const EASE = Easing.bezier(0.3, 0.9, 0.3, 1);

/** A guide's words and buttons below its picture area. What is behind it takes no touches. */
export function FeatureGuideCard(props: {
  readonly guide: Pick<PagedFeatureGuide, "pages" | "start" | "skip">;
  readonly open: boolean;
  readonly page: number;
  /** The last button is at work; the guide can still be closed. */
  readonly busy: boolean;
  /** Under the words of the last page. */
  readonly note: string | null;
  /** Why the last button failed. */
  readonly error: string | null;
  readonly onStage: (stage: StageBox) => void;
  readonly onPage: (page: number) => void;
  readonly onSkip: () => void;
  readonly onStart: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const window = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const { guide, onStage, open, page } = props;
  const count = guide.pages.length;
  const shown = guide.pages[page] ?? guide.pages[0];
  const last = page === count - 1;
  const width = Math.min(480, window.width - insets.left - insets.right - 2 * GUTTER);
  const highest = window.height - insets.top - insets.bottom - 2 * GUTTER;
  // Large text and small phones: the picture gives way before the words have to scroll.
  const [words, setWords] = useState({ content: 0, buttons: 0 });
  const stageHeight = Math.max(150, Math.min(300, highest - words.content - words.buttons));

  const visible = useSharedValue(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fades the card in and out on the UI thread
  useEffect(() => {
    visible.set(
      withTiming(open ? 1 : 0, { duration: reducedMotion ? 0 : open ? 350 : 220, easing: EASE }),
    );
  }, [open, reducedMotion, visible]);
  const scrimStyle = useAnimatedStyle(() => ({ opacity: visible.get() }));
  const cardStyle = useAnimatedStyle(() => ({
    opacity: visible.get(),
    transform: [{ translateY: (1 - visible.get()) * 16 }],
  }));

  return (
    <>
      <Animated.View
        className="absolute inset-0 bg-black/40"
        style={scrimStyle}
        importantForAccessibility="no"
      />
      <View
        className="absolute inset-0 items-center justify-center"
        style={{
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
        pointerEvents="box-none"
      >
        <Animated.View
          role="dialog"
          aria-modal
          aria-label={m(shown.title)}
          accessible={false}
          className="overflow-hidden rounded-3xl bg-screen"
          style={[{ width, maxHeight: highest }, cardStyle]}
          onLayout={({ nativeEvent: { layout } }) =>
            onStage({ x: layout.x, y: layout.y, width: layout.width, height: stageHeight })
          }
        >
          <View className="bg-screen" style={{ height: stageHeight }}>
            <View className="flex-1 bg-primary/12" />
          </View>
          <ScrollView
            className="shrink grow-0"
            bounces={false}
            onContentSizeChange={(_width, height) =>
              setWords((was) => (was.content === height ? was : { ...was, content: height }))
            }
          >
            <View className="gap-2 px-5.5 pt-5">
              <PageTitle key={page} open={open} title={m(shown.title)} />
              <Text className="min-h-12 text-base text-foreground-muted">
                {m(shown.text.phone)}
              </Text>
              {props.note === null || !last ? null : (
                <Text className="text-sm text-foreground-muted">{m(props.note)}</Text>
              )}
              {props.error === null ? null : (
                <Text
                  accessibilityRole="alert"
                  accessibilityLiveRegion="polite"
                  className="text-sm text-danger-foreground"
                >
                  {props.error}
                </Text>
              )}
            </View>
          </ScrollView>
          <View
            className="flex-row flex-wrap items-center justify-end gap-1 px-5.5 pt-4 pb-5"
            onLayout={({ nativeEvent: { layout } }) =>
              setWords((was) =>
                was.buttons === layout.height ? was : { ...was, buttons: layout.height },
              )
            }
          >
            <View className="mr-auto -ml-1.5 flex-row">
              {count > 1
                ? guide.pages.map((_, index) => (
                    <Pressable
                      // oxlint-disable-next-line react/no-array-index-key -- a guide's pages never change places
                      key={index}
                      accessibilityRole="button"
                      accessibilityLabel={gt`Page ${{ page: index + 1 }} of ${{ count }}`}
                      accessibilityState={{ selected: index === page }}
                      hitSlop={{ top: 14, bottom: 14 }}
                      className="h-5 justify-center px-1.5"
                      onPress={() => props.onPage(index)}
                    >
                      <View
                        className={
                          index === page
                            ? "h-1.75 w-5 rounded-full bg-primary"
                            : "h-1.75 w-1.75 rounded-full bg-subtle-strong"
                        }
                      />
                    </Pressable>
                  ))
                : null}
            </View>
            <Button
              tone="text"
              size="compact"
              label={
                page === 0
                  ? guide.skip === undefined
                    ? gt({ context: "feature guide" })`Skip`
                    : m(guide.skip)
                  : gt({ context: "feature guide" })`Back`
              }
              onPress={() => (page === 0 ? props.onSkip() : props.onPage(page - 1))}
            />
            <Button
              tone="primary"
              size="compact"
              loading={props.busy}
              label={last ? m(guide.start) : gt({ context: "feature guide" })`Next`}
              onPress={() => (last ? props.onStart() : props.onPage(page + 1))}
            />
          </View>
        </Animated.View>
      </View>
    </>
  );
}

function PageTitle({ open, title }: { readonly open: boolean; readonly title: string }) {
  const view = useRef<ViewInstance>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the screen reader to the title of a page that opens, where a dialog begins
  useEffect(() => {
    const node = open ? findNodeHandle(view.current) : null;
    if (typeof node === "number") AccessibilityInfo.setAccessibilityFocus(node);
  }, [open]);
  return (
    <View ref={view} accessible accessibilityRole="header" accessibilityLabel={title}>
      <Text className="font-t3-bold text-xl">{title}</Text>
    </View>
  );
}
