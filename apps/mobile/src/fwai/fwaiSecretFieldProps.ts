import { Platform } from "react-native";

/**
 * Keeps a secret out of autofill. iOS gets no content type: an empty or specific one makes iOS 27
 * resize the keyboard on every tap after a copy, which moves the field and closes the Paste menu.
 */
export const secretFieldAutofillProps =
  Platform.OS === "ios" ? {} : ({ autoComplete: "off", textContentType: "none" } as const);

interface SecretFieldEvents {
  readonly focus: (focused: boolean) => void;
  readonly feedDrag: (dragging: boolean) => void;
}

// Inputs and the feed import this module, which stays free of Reanimated (upstream tests mock it
// without shared values); `fwaiSecretKeyboard`, loaded with the thread screen, receives the events.
let events: SecretFieldEvents | null = null;

export function connectSecretFieldEvents(next: SecretFieldEvents) {
  events = next;
}

/** Spread on an iOS secret input so the thread keeps its layout while the input is focused. */
export const secretFieldFocusProps =
  Platform.OS === "ios"
    ? { onFocus: () => events?.focus(true), onBlur: () => events?.focus(false) }
    : {};

/** Autofill and focus props for a secret input in a thread that is not a SecretTextInput. */
export const secretFieldInputProps = { ...secretFieldAutofillProps, ...secretFieldFocusProps };

/** The feed's drag can dismiss the keyboard with the finger, which the composer must follow. */
export function setSecretFeedDragging(dragging: boolean) {
  if (Platform.OS === "ios") events?.feedDrag(dragging);
}
