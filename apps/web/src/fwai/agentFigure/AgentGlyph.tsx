import {
  AGENT_GLYPH_FACE,
  AGENT_GLYPH_FRAME,
  AGENT_GLYPH_HEAD,
  AGENT_GLYPH_STROKE_WIDTH,
  AGENT_GLYPH_VIEW_BOX,
} from "@t3tools/client-runtime/fwai/agent-figure-glyph";
import type { AgentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";

/** The agent's flat figure in the current text colour. `filled` hides what it stands over. */
export function AgentGlyph(props: {
  readonly mood: AgentFigureMood;
  readonly filled?: boolean;
  readonly strokeWidth?: number;
  readonly className?: string;
}) {
  return (
    <svg
      aria-hidden
      viewBox={AGENT_GLYPH_VIEW_BOX}
      fill="none"
      stroke="currentColor"
      strokeWidth={props.strokeWidth ?? AGENT_GLYPH_STROKE_WIDTH}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
    >
      <path d={AGENT_GLYPH_FRAME} />
      <rect {...AGENT_GLYPH_HEAD} className={props.filled ? "fill-background" : undefined} />
      {AGENT_GLYPH_FACE[props.mood].map(({ d, width }) => (
        <path key={d} d={d} strokeWidth={width} />
      ))}
    </svg>
  );
}
