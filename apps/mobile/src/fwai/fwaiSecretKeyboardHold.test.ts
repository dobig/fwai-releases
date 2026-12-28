import { describe, expect, it } from "vite-plus/test";

import {
  nextSecretKeyboardHold,
  SECRET_KEYBOARD_IDLE,
  secretFeedFreezeStep,
  type SecretKeyboardEvent,
  type SecretKeyboardHold,
} from "./fwaiSecretKeyboardHold";

const run = (events: ReadonlyArray<SecretKeyboardEvent>, from = SECRET_KEYBOARD_IDLE) =>
  events.reduce<SecretKeyboardHold>(nextSecretKeyboardHold, from);

// What iOS 27.3 reported for a focused masked field: the keyboard opens at 328, then a tap after
// a new copy hides the 27pt bar (an interactive frame change, then a move to 301).
const focusAndOpen: ReadonlyArray<SecretKeyboardEvent> = [
  { type: "focus", focused: true, keyboardHeight: 0 },
  { type: "start", height: 328 },
  { type: "end", height: 328 },
];
const barHides: ReadonlyArray<SecretKeyboardEvent> = [
  { type: "interactive", height: 301 },
  { type: "start", height: 301 },
  { type: "end", height: 301 },
];
const held = run(focusAndOpen);

describe("nextSecretKeyboardHold", () => {
  it("keeps the opened height through the bar hiding and coming back", () => {
    expect(held.heldHeight).toBe(328);
    const hidden = run(barHides, held);
    expect(hidden.heldHeight).toBe(328);
    const back = run(
      [
        { type: "start", height: 328 },
        { type: "end", height: 328 },
      ],
      hidden,
    );
    expect(back.heldHeight).toBe(328);
  });

  it("holds a field focused while the keyboard is already open", () => {
    const next = run([
      { type: "end", height: 328 },
      { type: "focus", focused: true, keyboardHeight: 328 },
    ]);
    expect(next.heldHeight).toBe(328);
  });

  it("follows the keyboard until it has finished opening", () => {
    const opening = run([
      { type: "focus", focused: true, keyboardHeight: 0 },
      { type: "start", height: 328 },
    ]);
    expect(opening.heldHeight).toBeNull();
  });

  it("follows the keyboard for an unfocused field", () => {
    const next = run([
      { type: "start", height: 328 },
      { type: "end", height: 328 },
    ]);
    expect(next.heldHeight).toBeNull();
  });

  it.each<[string, ReadonlyArray<SecretKeyboardEvent>]>([
    ["the keyboard closes", [{ type: "start", height: 0 }]],
    ["the field loses focus", [{ type: "focus", focused: false, keyboardHeight: 328 }]],
    ["the keyboard grows", [{ type: "start", height: 336 }]],
    ["a much shorter keyboard replaces it", [{ type: "start", height: 209 }]],
    ["the feed is dragged", [{ type: "drag", dragging: true, keyboardHeight: 328 }]],
  ])("follows the keyboard again when %s", (_, events) => {
    expect(run(events, held).heldHeight).toBeNull();
  });

  it("holds the new height once a real change settles", () => {
    const rotated = run(
      [
        { type: "start", height: 209 },
        { type: "end", height: 209 },
      ],
      held,
    );
    expect(rotated.heldHeight).toBe(209);
  });

  it("holds again when a drag ends with the keyboard still open", () => {
    const dragged = run([{ type: "drag", dragging: true, keyboardHeight: 328 }], held);
    expect(run([{ type: "end", height: 328 }], dragged).heldHeight).toBeNull();
    expect(run([{ type: "drag", dragging: false, keyboardHeight: 328 }], dragged).heldHeight).toBe(
      328,
    );
  });

  it("forgets a focused field once the keyboard has closed", () => {
    const closed = run(
      [
        { type: "start", height: 0 },
        { type: "end", height: 0 },
      ],
      held,
    );
    expect(closed.focused).toBe(false);
    // The composer opens the keyboard next; a field removed without a blur must not hold it.
    expect(run([{ type: "end", height: 336 }], closed).heldHeight).toBeNull();
    expect(run([{ type: "focus", focused: true, keyboardHeight: 328 }], closed).heldHeight).toBe(
      328,
    );
  });

  it("does not hold after the keyboard closes during a drag", () => {
    const closed = run(
      [
        { type: "drag", dragging: true, keyboardHeight: 328 },
        { type: "interactive", height: 120 },
        { type: "start", height: 0 },
        { type: "end", height: 0 },
        { type: "drag", dragging: false, keyboardHeight: 0 },
      ],
      held,
    );
    expect(closed.heldHeight).toBeNull();
  });
});

describe("secretFeedFreezeStep", () => {
  const idle = { hold: false, frozen: false, scrolling: false, ownsFreeze: false };

  it("freezes the feed for a hold and clears only that freeze", () => {
    expect(secretFeedFreezeStep({ ...idle, hold: true })).toEqual({
      ownsFreeze: true,
      setFreeze: true,
    });
    expect(secretFeedFreezeStep({ ...idle, frozen: true, ownsFreeze: true })).toEqual({
      ownsFreeze: false,
      setFreeze: false,
    });
  });

  it("never clears a freeze the send flow set", () => {
    expect(secretFeedFreezeStep({ ...idle, frozen: true })).toEqual({
      ownsFreeze: false,
      setFreeze: null,
    });
  });

  it("leaves freeze to the send flow while it scrolls, even during a hold", () => {
    const scrolling = { ...idle, hold: true, frozen: true, scrolling: true, ownsFreeze: true };
    expect(secretFeedFreezeStep(scrolling)).toEqual({ ownsFreeze: false, setFreeze: null });
    expect(secretFeedFreezeStep({ ...idle, frozen: true, scrolling: true })).toEqual({
      ownsFreeze: false,
      setFreeze: null,
    });
  });

  it("takes freeze back after the scroll when the hold is still on", () => {
    expect(secretFeedFreezeStep({ ...idle, hold: true, frozen: false })).toEqual({
      ownsFreeze: true,
      setFreeze: true,
    });
    expect(secretFeedFreezeStep({ ...idle, hold: true, frozen: true })).toEqual({
      ownsFreeze: true,
      setFreeze: null,
    });
  });
});
