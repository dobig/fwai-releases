import { describe, expect, it } from "vite-plus/test";

import themes from "../../../generated-uniwind-default-theme-variables.json";

// The colour pairs the group chat screens put text in, read from the generated theme in light and
// dark. `--color-warning` is a pale band colour, not a text colour: text on it, or a badge, uses
// `warning-foreground`; links and AI labels use `primary-text`, which stays readable in dark.

function channels(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((at) => Number.parseInt(value.slice(at, at + 2), 16)) as [
    number,
    number,
    number,
  ];
}

function contrast(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = channels(hex).map((value) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [light, dark] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

const USED_PAIRS = [
  // The External badge and the approval box: warning text on its own band and on the screen.
  ["warning-foreground", "warning"],
  ["warning-foreground", "screen"],
  // AI badge, "Woke" chips, Stop / Cancel / Stop chain.
  ["primary-text", "screen"],
  ["primary-text", "grouped-card"],
] as const;

const MODES = ["light", "dark"] as const;
const color = (mode: (typeof MODES)[number], name: string) =>
  (themes[mode] as Record<string, string>)[`--color-${name}`]!;

describe("group chat colours", () => {
  it.each(MODES.flatMap((mode) => USED_PAIRS.map(([fg, bg]) => [mode, fg, bg] as const)))(
    "reads in %s: %s on %s",
    (mode, foreground, background) => {
      expect(contrast(color(mode, foreground), color(mode, background))).toBeGreaterThanOrEqual(
        4.5,
      );
    },
  );

  it.each(MODES)("never uses the band colour as text in %s", (mode) => {
    expect(contrast(color(mode, "warning"), color(mode, "screen"))).toBeLessThan(1.5);
  });
});
