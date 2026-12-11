// fwai: upstream's first-run "sign in to T3 Connect" step needs Clerk and T3 accounts; fwai
// signs in through the gateway, so first-run setup goes straight to the welcome page.
import type { ReactNode } from "react";

export function NoDesktopSignInStep({
  children,
}: {
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  return children;
}
