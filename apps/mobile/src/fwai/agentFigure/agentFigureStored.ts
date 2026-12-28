// fwai: how the personal agent's figure looks on this phone and where it is, as preferences keep it.
import type { AgentFigureMode, AgentFigurePlace } from "@t3tools/client-runtime/fwai/agent-figure";

export interface AgentFigurePreferences {
  readonly mode: AgentFigureMode;
  readonly place: AgentFigurePlace;
  /** Its middle and feet as parts of the screen; null sits it on the new-chat button. */
  readonly spot: { readonly x: number; readonly y: number } | null;
}

export const DEFAULT_AGENT_FIGURE: AgentFigurePreferences = {
  mode: "live",
  place: "float",
  spot: null,
};

export function isAgentFigurePreferences(value: unknown): value is AgentFigurePreferences {
  if (typeof value !== "object" || value === null) return false;
  if (!("mode" in value) || (value.mode !== "live" && value.mode !== "static")) return false;
  if (!("place" in value) || (value.place !== "float" && value.place !== "bar")) return false;
  if (!("spot" in value)) return false;
  const { spot } = value;
  return (
    spot === null ||
    (typeof spot === "object" &&
      "x" in spot &&
      "y" in spot &&
      typeof spot.x === "number" &&
      typeof spot.y === "number")
  );
}
