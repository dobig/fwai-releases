// fwai: the sign that fwai Bot has something for the user, a new message or a request that waits:
// its antenna turns red.
// Numbers only, so that the 3D scene's WebView can bundle it.

export const AGENT_UNREAD_RED = "#ff3347";
/** Two jumps and the rings, after which only the lit antenna stays. */
export const AGENT_ARRIVAL_SECONDS = 3.6;
/** What a host waits before an arrival is over; the flat icon's last ring ends just before. */
export const AGENT_ARRIVAL_MS = 3_700;

/** The sign on the flat icon, in the units of `AGENT_GLYPH_VIEW_BOX`. */
export const AGENT_GLYPH_SIGNAL = {
  x: 8,
  y: 2,
  dot: 2.9,
  halo: 5.4,
  haloOpacity: 0.2,
  ring: 3.6,
  ringWidth: 1,
  /** A ring grows from and to these parts of its size. */
  ringFrom: 0.4,
  ringTo: 2.1,
  ringOpacity: 0.9,
  ringMs: 1_100,
  ringTimes: 3,
  ringLagMs: 350,
  hopMs: 550,
  hopTimes: 2,
} as const;
