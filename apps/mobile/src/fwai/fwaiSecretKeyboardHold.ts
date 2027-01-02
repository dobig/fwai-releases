// iOS 27 hides and restores the 27pt bar above the keys of a masked field on taps after a new
// copy. Following that height moves the card under the finger and closes the Paste menu, so a
// focused secret field keeps the layout at the height the keyboard settled at.

/** A focused secret field's keyboard shrinking by at most this much is the bar above the keys. */
export const SECRET_KEYBOARD_BAR_TOLERANCE = 40;

export interface SecretKeyboardHold {
  readonly focused: boolean;
  /** The feed is being dragged, which can dismiss the keyboard with the finger. */
  readonly dragging: boolean;
  /** The keyboard height the layout stays at, or null while it follows the keyboard. */
  readonly heldHeight: number | null;
}

/** `keyboardHeight` is the keyboard's height when it is fully shown and not moving, else 0. */
export type SecretKeyboardEvent =
  | { readonly type: "focus"; readonly focused: boolean; readonly keyboardHeight: number }
  | { readonly type: "drag"; readonly dragging: boolean; readonly keyboardHeight: number }
  /** A keyboard move starts, or iOS reports a frame change with no animation (`interactive`). */
  | { readonly type: "start" | "interactive"; readonly height: number }
  | { readonly type: "end"; readonly height: number };

export const SECRET_KEYBOARD_IDLE: SecretKeyboardHold = {
  focused: false,
  dragging: false,
  heldHeight: null,
};

function settledHold(state: SecretKeyboardHold, keyboardHeight: number): number | null {
  "worklet";
  if (state.heldHeight !== null) return state.heldHeight;
  return state.focused && !state.dragging && keyboardHeight > 0 ? keyboardHeight : null;
}

export function nextSecretKeyboardHold(
  state: SecretKeyboardHold,
  event: SecretKeyboardEvent,
): SecretKeyboardHold {
  "worklet";
  switch (event.type) {
    case "focus": {
      if (!event.focused) return { ...state, focused: false, heldHeight: null };
      const next = { ...state, focused: true };
      return { ...next, heldHeight: settledHold(next, event.keyboardHeight) };
    }
    case "drag": {
      const next = { ...state, dragging: event.dragging };
      return event.dragging
        ? { ...next, heldHeight: null }
        : { ...next, heldHeight: settledHold(next, event.keyboardHeight) };
    }
    case "start":
    case "interactive": {
      const held = state.heldHeight;
      const barOnly =
        held !== null &&
        event.height > 0 &&
        event.height <= held &&
        held - event.height <= SECRET_KEYBOARD_BAR_TOLERANCE;
      return { ...state, heldHeight: barOnly ? held : null };
    }
    case "end":
      // A closed keyboard has no focused field, even one removed without a blur.
      if (event.height === 0) return { ...state, focused: false, heldHeight: null };
      return { ...state, heldHeight: settledHold(state, event.height) };
  }
}

export interface SecretFeedFreezeState {
  /** A focused secret field on the focused screen holds the keyboard height. */
  readonly hold: boolean;
  readonly frozen: boolean;
  /** The send flow is scrolling to the end, which owns `freeze` meanwhile. */
  readonly scrolling: boolean;
  /** The hold set the current freeze. */
  readonly ownsFreeze: boolean;
}

/** The feed's `freeze` is shared with the send flow: the hold only clears a freeze it set. */
export function secretFeedFreezeStep(state: SecretFeedFreezeState): {
  readonly ownsFreeze: boolean;
  readonly setFreeze: boolean | null;
} {
  "worklet";
  if (state.scrolling) return { ownsFreeze: false, setFreeze: null };
  if (state.hold) return { ownsFreeze: true, setFreeze: state.frozen ? null : true };
  return { ownsFreeze: false, setFreeze: state.ownsFreeze ? false : null };
}
