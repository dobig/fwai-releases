// fwai: the flat figure, drawn by each client's own SVG elements in the theme's colour, and the
// frame of the 3D one. Nothing here is imported at run time: the 3D figure's WebView bundles it.
import type { AgentFigureMood } from "./agentFigureState.ts";

/**
 * The canvas the scene is framed for, and how far down it the hips are, to sit on an edge by.
 * `headroom` is a part of its height drawn above it, for the jump and the rings of a new message.
 */
export const AGENT_FIGURE_FRAME = { aspect: 150 / 160, hip: 0.809, headroom: 0.14 } as const;

export interface AgentGlyphStroke {
  readonly d: string;
  readonly width?: number;
}

/** Room above the head for the antenna and the Z. */
export const AGENT_GLYPH_VIEW_BOX = "0 -2 24 24";
export const AGENT_GLYPH_STROKE_WIDTH = 2;
export const AGENT_GLYPH_HEAD = { x: 4, y: 6, width: 16, height: 12.5, rx: 2.5 } as const;
/** How far the head's lower edge is down the square icon, stroke included. */
export const AGENT_GLYPH_BOTTOM = (AGENT_GLYPH_HEAD.y + AGENT_GLYPH_HEAD.height + 1 + 2) / 24;
export const AGENT_GLYPH_FRAME = "M12 6V2H8M2 12h2M20 12h2";

export const AGENT_GLYPH_FACE: Readonly<Record<AgentFigureMood, ReadonlyArray<AgentGlyphStroke>>> =
  {
    awake: [{ d: "M9 11v2M15 11v2" }],
    working: [{ d: "M8.3 12h.01M12 12h.01M15.7 12h.01", width: 2.3 }],
    resting: [
      { d: "M7.6 11.6q1.3 1.5 2.6 0M13.8 11.6q1.3 1.5 2.6 0" },
      { d: "M17.6.4H21l-3.4 3.2H21", width: 1.5 },
    ],
  };
