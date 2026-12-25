import type { NavigationTab } from "../../features/layout/workspace/navigation-tab-order";

/** fwai: the Focus tab leaves the bar while its Labs switch is off or the build lacks it. */
export function withFocusTabHidden(
  hidden: ReadonlyArray<NavigationTab>,
  enabled: boolean,
): ReadonlyArray<NavigationTab> {
  return enabled || hidden.includes("focus") ? hidden : [...hidden, "focus"];
}

/** An order saved before Focus existed gets it right after Threads, where the default has it. */
export function withFocusPlaced(saved: readonly unknown[] | undefined) {
  if (!saved?.length || saved.includes("focus")) return saved;
  const threads = saved.indexOf("threads");
  return [...saved.slice(0, threads + 1), "focus", ...saved.slice(threads + 1)];
}
