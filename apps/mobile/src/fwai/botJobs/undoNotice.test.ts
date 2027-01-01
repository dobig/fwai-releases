import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { dismissUndo, offerUndo, readUndo } from "./undoNotice";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  dismissUndo();
  vi.useRealTimers();
});

it("takes the last change back once, while it is offered", () => {
  const [first, second] = [vi.fn(), vi.fn()];
  offerUndo("one", first);
  const old = readUndo()!;
  vi.advanceTimersByTime(5_000);
  offerUndo("two", second);
  old.undo();
  expect(first).not.toHaveBeenCalled();
  // The first one's time is not the second's.
  vi.advanceTimersByTime(5_000);
  const last = readUndo()!;
  last.undo();
  last.undo();
  expect(second).toHaveBeenCalledTimes(1);
  offerUndo("three", first);
  vi.advanceTimersByTime(8_000);
  expect(readUndo()).toBeNull();
});
