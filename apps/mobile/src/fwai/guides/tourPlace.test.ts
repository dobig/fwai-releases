import { describe, expect, it } from "vite-plus/test";

import { bubbleTop, sheetToScreen } from "./tourPlace";

const PHONE = { width: 402, height: 874 };
const SAFE = { top: 62, bottom: 840 };

describe("where the bubble stands", () => {
  const top = (input: Partial<Parameters<typeof bubbleTop>[0]>) =>
    bubbleTop({ place: { spot: null }, press: false, height: 150, safe: SAFE, ...input });

  it("over the composer, not on it", () => {
    const spot = { x: 0, y: 116, width: 402, height: 758 };
    expect(top({ place: { spot, floor: 780 } }) + 150).toBeLessThanOrEqual(780);
  });

  it.each([
    ["under what is to be pressed", 100, (y: number) => y >= 180],
    ["over it where there is no room under it", 700, (y: number) => y + 150 <= 700],
  ])("%s", (_name, y, fits) => {
    const spot = { x: 16, y, width: 370, height: 80 };
    expect(fits(top({ place: { spot }, press: true }))).toBe(true);
  });

  it("stays on the screen when large text makes it taller than what is left", () => {
    const spot = { x: 8, y: 200, width: 386, height: 666 };
    expect(top({ place: { spot }, height: 900 })).toBeGreaterThanOrEqual(SAFE.top);
  });
});

/** Measured on an iPhone 17 with iOS 26.5, and read from its accessibility tree. */
describe("a row in a sheet, as the screen has it", () => {
  const row = { x: 17.7, y: 267.7, width: 367, height: 83 };
  it("in a sheet that floats", () => {
    const box = sheetToScreen(row, { width: 402, height: 695.3 }, PHONE, {
      version: 26,
      safeTop: 62,
    });
    expect(box.x).toBeCloseTo(25, 0);
    expect(box.y).toBeCloseTo(455.4, 0);
    expect(box.width).toBeCloseTo(352.4, 0);
  });
  it("in one pulled up all the way, and before iOS 26", () => {
    const whole = { width: 402, height: 802 };
    expect(sheetToScreen(row, whole, PHONE, { version: 26, safeTop: 62 }).y).toBeCloseTo(339.7, 0);
    const older = sheetToScreen(row, { width: 402, height: 695 }, PHONE, {
      version: 18,
      safeTop: 62,
    });
    expect(older).toMatchObject({ x: 17.7, width: 367 });
  });
});
