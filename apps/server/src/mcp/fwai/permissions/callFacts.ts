// fwai: the handler-only facts (`ToolCondition`) a call's own arguments tell, the same for every
// gate (modeGate.ts, groupChatGate.ts) and for `fwai_tool_permissions`.
import { given } from "../argumentValues.ts";
import type { ToolCondition } from "./toolPermissions.ts";

/** Dropping a project's override falls back to the environment's, which may be wider. */
export const argumentCallFacts = (
  name: string,
  args: Readonly<Record<string, unknown>>,
): ReadonlySet<ToolCondition> =>
  name === "fwai_settings_update" &&
  given(args.projectId) &&
  Array.isArray(args.reset) &&
  args.reset.length > 0
    ? new Set(["settings.resetWidensProject"])
    : new Set();
