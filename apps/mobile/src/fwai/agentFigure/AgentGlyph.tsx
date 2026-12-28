import type { AgentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import {
  AGENT_GLYPH_FACE,
  AGENT_GLYPH_FRAME,
  AGENT_GLYPH_HEAD,
  AGENT_GLYPH_STROKE_WIDTH,
  AGENT_GLYPH_VIEW_BOX,
} from "@t3tools/client-runtime/fwai/agent-figure-glyph";
import Svg, { Path, Rect } from "react-native-svg";

import { useControlTheme } from "../../components/ui/useControlTheme";

/** The agent's flat figure in the theme's colour. `filled` hides what it stands over. */
export function AgentGlyph(props: {
  readonly mood: AgentFigureMood;
  readonly size: number;
  readonly filled?: boolean;
  readonly tone?: "primary" | "icon";
}) {
  const { colors } = useControlTheme();
  return (
    <Svg
      width={props.size}
      height={props.size}
      viewBox={AGENT_GLYPH_VIEW_BOX}
      fill="none"
      stroke={props.tone === "icon" ? colors["--color-icon"] : colors["--color-primary"]}
      strokeWidth={AGENT_GLYPH_STROKE_WIDTH}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Path d={AGENT_GLYPH_FRAME} />
      <Rect {...AGENT_GLYPH_HEAD} fill={props.filled ? colors["--color-screen"] : "none"} />
      {AGENT_GLYPH_FACE[props.mood].map(({ d, width }) => (
        <Path key={d} d={d} strokeWidth={width ?? AGENT_GLYPH_STROKE_WIDTH} />
      ))}
    </Svg>
  );
}
