import { mayContainMath } from "@t3tools/shared/markdownMath";
import { useMemo, useState } from "react";
import { useWindowDimensions, type LayoutChangeEvent } from "react-native";

import { markdownWithWideMathBlocks } from "./wideMath";

/** The feed's side gutters, for the width guessed before the first layout. */
const GUTTERS = 32;

/**
 * `markdown` with formulas too wide for the text moved to blocks that scroll sideways, and the
 * `onLayout` that measures the text's width. Text without formulas is passed through unmeasured.
 */
export function useWideMath(markdown: string, enabled: boolean, fontSize: number) {
  const window = useWindowDimensions();
  const [measured, setMeasured] = useState<number | null>(null);
  const active = enabled && mayContainMath(markdown);
  const width = measured ?? window.width - GUTTERS;
  // The renderer scales its text with the system size.
  const fontPx = fontSize * window.fontScale;
  const shown = useMemo(
    () => (active ? markdownWithWideMathBlocks(markdown, width / fontPx) : markdown),
    [active, markdown, width, fontPx],
  );
  const onLayout = active
    ? (event: LayoutChangeEvent) => {
        const next = Math.round(event.nativeEvent.layout.width);
        if (next > 0) setMeasured(next);
      }
    : undefined;
  return { markdown: shown, onLayout };
}
