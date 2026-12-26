// fwai: the menu entries general mode leaves out (dobig/fwai_code#829). Every thread and draft
// menu, on the row, in the chat header and in the command palette, is trimmed here.
import type { ContextMenuItem } from "@t3tools/contracts";

const HIDDEN_ITEMS: ReadonlySet<string> = new Set([
  "project-settings",
  "new-thread-on-branch",
  "link-threads",
  "auto-settle",
  "copy",
]);

/** `professionalMode` undefined keeps upstream's menu, for callers that know no mode. */
export function generalModeMenuItems<T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  professionalMode: boolean | undefined,
): ReadonlyArray<ContextMenuItem<T>> {
  if (professionalMode !== false) return items;
  const kept = items.filter((item) => !HIDDEN_ITEMS.has(item.id));
  const [first, ...rest] = kept;
  // What stood above the first separator may be gone.
  return first?.separatorBefore ? [{ ...first, separatorBefore: false }, ...rest] : kept;
}
