import { expect, it } from "vite-plus/test";

import { shiftOfRows } from "./keepScroll";

const places = (rows: Record<string, number>) => new Map(Object.entries(rows));

it("follows what the reader sees when jobs above it come, go or move", () => {
  const seen = places({ J1: 0, J2: 48, J3: 96, J4: 144 });
  // A row above went away.
  expect(shiftOfRows(seen, places({ J1: -48, J2: 0, J3: 48, J4: 96 }))).toBe(-48);
  // One of those on screen was active again and is at the top of the list now.
  expect(shiftOfRows(seen, places({ J1: 48, J2: 96, J3: -900, J4: 144 }))).toBe(48);
  // One below them changed, or nothing they show is there any more.
  expect(shiftOfRows(seen, places({ J1: 0, J2: 48, J3: 96, J4: 192 }))).toBe(0);
  expect(shiftOfRows(seen, places({}))).toBe(0);
});
