// fwai: the 3D figure's colours, from the theme's primary colour.

export type Rgb = readonly [red: number, green: number, blue: number];
export type Hsl = readonly [hue: number, saturation: number, lightness: number];

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function rgbToHsl([red, green, blue]: Rgb): Hsl {
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const range = max - min;
  if (range === 0) return [0, 0, lightness];
  const saturation = range / (1 - Math.abs(2 * lightness - 1));
  const sector =
    max === red
      ? ((green - blue) / range + 6) % 6
      : max === green
        ? (blue - red) / range + 2
        : (red - green) / range + 4;
  return [sector / 6, saturation, lightness];
}

/**
 * Clothes in the theme's colour and a pale body with a hint of it. Lightness is held where cloth
 * and body stay apart; a black or white theme stays black or white, without the faint hue those
 * greys carry.
 */
export function agentFigureColors(primary: Rgb) {
  const [hue, rawSaturation, rawLightness] = rgbToHsl(primary);
  const grey = Math.max(...primary) - Math.min(...primary) < 0.06;
  const saturation = grey ? 0 : rawSaturation;
  const lightness = grey ? clamp(rawLightness, 0.2, 0.74) : clamp(rawLightness, 0.36, 0.62);
  const shade = (part: number, light: number): Hsl => [hue, Math.min(1, saturation * part), light];
  return {
    cloth: shade(1, lightness),
    trim: shade(1, lightness * 0.86),
    trousers: shade(0.45, 0.27),
    glow: shade(1, Math.min(0.72, lightness + 0.12)),
    sheen: shade(1, 0.8),
    body: shade(0.55, 0.945),
    shoe: shade(0.3, 0.95),
    screen: shade(0.4, 0.045),
    face: shade(1, 0.9),
    halo: shade(1, 0.6),
    floating: shade(1, Math.max(0.55, lightness)),
  };
}
