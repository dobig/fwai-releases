import { describe, expect, it } from "vite-plus/test";

import {
  effectiveHiddenNavigationTabs,
  enabledNavigationTabs,
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
} from "../../features/layout/workspace/navigation-tab-order";
import type { Preferences } from "../../persistence/mobile-preferences";
import { fwaiHiddenByHand, withFwaiTabsHidden } from "../inbox/inboxTabs";
import { withFocusPlaced } from "./focusTabs";
import { focusAvailableForVariant, focusTabEnabledFor } from "./focusVariant";

// The bar as navigation-tabs.ts and WorkspaceTabsContext compute it, for a build's variant.
function bar(appVariant: unknown, saved: Preferences) {
  const focus = focusTabEnabledFor(focusAvailableForVariant(appVariant), saved);
  const order = resolveNavigationTabOrder(withFocusPlaced(saved.navigationTabOrder), []);
  const hidden = effectiveHiddenNavigationTabs(
    withFwaiTabsHidden(fwaiHiddenByHand(saved, []), false, true, focus),
    "threads",
    undefined,
    [],
  );
  return { tabs: enabledNavigationTabs(order, hidden, []), hidden, order };
}

describe("Focus visibility", () => {
  const on: Preferences = { fwaiFocusEnabled: true };

  it.each(["development", "preview"])("shows the tab after Threads in a %s build", (variant) => {
    expect(bar(variant, on).tabs.slice(0, 2)).toEqual(["threads", "focus"]);
  });

  it.each([
    ["production", "production"],
    ["missing", undefined],
    ["unknown", "staging"],
  ])("hides the tab in a %s build, whatever the device saved", (_name, variant) => {
    expect(focusAvailableForVariant(variant)).toBe(false);
    expect(bar(variant, on).tabs).not.toContain("focus");
  });

  it("stays off until Labs turns it on", () => {
    expect(bar("preview", {}).tabs).not.toContain("focus");
    expect(bar("preview", { fwaiFocusEnabled: false }).tabs).not.toContain("focus");
  });

  it("puts Focus after Threads in an order saved before it existed", () => {
    const saved: Preferences = { ...on, navigationTabOrder: ["inbox", "threads", "messages"] };
    expect(bar("preview", saved).order.slice(0, 3)).toEqual(["inbox", "threads", "focus"]);
  });

  it("moves the selection off Focus once its switch is turned off", () => {
    const off = bar("preview", { fwaiFocusEnabled: false });
    expect(resolveSelectedNavigationTab(off.order, off.hidden, "focus", [])).toBe("threads");
    const still = bar("preview", on);
    expect(resolveSelectedNavigationTab(still.order, still.hidden, "focus", [])).toBe("focus");
  });
});
