// fwai: threads in the Automations folder list by activity, so thread order and moves never
// order them. Pure, so tests need no React Native.
import { automationThreadOverride } from "@t3tools/client-runtime/state/fwai-automation-threads";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

const folder = automationThreadOverride<EnvironmentThreadShell>({
  now: () => new Date().toISOString(),
});

/** Lists in the Automations folder: not pinned, snoozed or waiting on the user. */
export function inAutomationFolder(thread: EnvironmentThreadShell): boolean {
  return folder(thread, `${thread.environmentId}:${thread.id}`)?.section === null;
}

/** `shells` the user orders: without those in the Automations folder. */
export function withoutAutomationFolder<T extends EnvironmentThreadShell>(
  shells: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const orderable = shells.filter((thread) => !inAutomationFolder(thread));
  return orderable.length === shells.length ? shells : orderable;
}
