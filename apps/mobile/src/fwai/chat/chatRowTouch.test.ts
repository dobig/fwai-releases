import { describe, expect, it } from "vite-plus/test";

import { chatRowTouchMoved } from "./chatRowTouch";

describe("chatRowTouchMoved", () => {
  it("takes a sideways drag across a formula for a drag, not a tap that answers the message", () => {
    expect(chatRowTouchMoved({ pageX: 381, pageY: 450 }, { pageX: 150, pageY: 450 })).toBe(true);
  });

  it("keeps a tap a tap when the finger shifts a little", () => {
    expect(chatRowTouchMoved({ pageX: 200, pageY: 300 }, { pageX: 204, pageY: 303 })).toBe(false);
  });
});
