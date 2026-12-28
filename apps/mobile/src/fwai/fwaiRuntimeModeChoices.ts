// fwai: the personal agent's window runs in the mode the server gave it; the sheet shows that one.
import type { RuntimeMode } from "@t3tools/contracts";
import { msg } from "gt-react-native";

const FIXED_MODE = msg("fwai Bot always works in this mode. It cannot be changed.");

/** Whether the sheet offers a mode, as a `flatMap` step. */
export const fwaiRuntimeModeOffered =
  (fixed: boolean | undefined, runtimeMode: RuntimeMode) =>
  <Choice extends { readonly mode: RuntimeMode; readonly description: string }>(
    choice: Choice,
  ): Choice[] => {
    if (fixed !== true) return [choice];
    return choice.mode === runtimeMode ? [{ ...choice, description: FIXED_MODE }] : [];
  };
