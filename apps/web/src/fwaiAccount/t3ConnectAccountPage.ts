import { type ReactNode, useState } from "react";

// fwai: upstream opens these pages in Clerk's profile modal (components/clerk/T3ConnectAccountPages),
// which fwai accounts do not have; callers hide their account links when `open` is null.
export type T3ConnectAccountPageUrl = "mobile-clients" | "t3-connect" | "t3-chat";

const NO_ACCOUNT_PAGE: {
  readonly open: ((page?: T3ConnectAccountPageUrl) => void) | null;
  readonly portals: ReactNode;
} = { open: null, portals: null };

export function useT3ConnectAccountPage() {
  const [accountPage] = useState(NO_ACCOUNT_PAGE);
  return accountPage;
}
