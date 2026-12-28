// fwai: the agent's flat icon with the sign that it has something for the user: a red antenna.
import type { AgentFigureMood } from "@t3tools/client-runtime/fwai/agent-figure";
import { AGENT_GLYPH_VIEW_BOX } from "@t3tools/client-runtime/fwai/agent-figure-glyph";
import {
  AGENT_GLYPH_SIGNAL as SIGNAL,
  AGENT_UNREAD_RED,
} from "@t3tools/client-runtime/fwai/agent-unread-mark";
import type { CSSProperties } from "react";

import { AgentGlyph } from "./AgentGlyph";
import type { AgentUnreadSign } from "./agentUnreadSign";
import "./agentUnread.css";

const MOTION = {
  "--fwai-hop-ms": `${SIGNAL.hopMs}ms`,
  "--fwai-hop-times": SIGNAL.hopTimes,
  "--fwai-ring-ms": `${SIGNAL.ringMs}ms`,
  "--fwai-ring-times": SIGNAL.ringTimes,
  "--fwai-ring-opacity": SIGNAL.ringOpacity,
  "--fwai-ring-from": SIGNAL.ringFrom,
  "--fwai-ring-to": SIGNAL.ringTo,
} as CSSProperties;

export function AgentUnreadIcon(props: {
  readonly mood: AgentFigureMood;
  readonly sign: AgentUnreadSign;
}) {
  const { arriving, lit } = props.sign;
  return (
    <span
      // A second arrival starts the motion over.
      key={arriving}
      data-fwai-agent-arriving={arriving > 0 ? "" : undefined}
      className="relative block size-full"
      style={MOTION}
    >
      <AgentGlyph mood={props.mood} filled className="size-full" />
      {lit ? (
        <svg
          aria-hidden
          data-fwai-agent-unread=""
          viewBox={AGENT_GLYPH_VIEW_BOX}
          fill={AGENT_UNREAD_RED}
          className="absolute inset-0 size-full overflow-visible"
        >
          <circle cx={SIGNAL.x} cy={SIGNAL.y} r={SIGNAL.halo} fillOpacity={SIGNAL.haloOpacity} />
          <circle cx={SIGNAL.x} cy={SIGNAL.y} r={SIGNAL.dot} />
          {arriving > 0
            ? [0, SIGNAL.ringLagMs].map((lag) => (
                <circle
                  key={lag}
                  data-fwai-agent-ring=""
                  cx={SIGNAL.x}
                  cy={SIGNAL.y}
                  r={SIGNAL.ring}
                  fill="none"
                  stroke={AGENT_UNREAD_RED}
                  strokeWidth={SIGNAL.ringWidth}
                  style={{ animationDelay: `${lag}ms` }}
                />
              ))
            : null}
        </svg>
      ) : null}
    </span>
  );
}

/** On the small icon in the header, where nothing moves. */
export function AgentHeaderDot() {
  return (
    <span
      data-fwai-agent-unread=""
      className="pointer-events-none absolute -top-0.5 -right-0.5 size-2 rounded-full"
      style={{ backgroundColor: AGENT_UNREAD_RED }}
    />
  );
}
