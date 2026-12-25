import type { ReactNode } from "react";

/**
 * fwai: mobile has no Clerk. Upstream's account sheet imports Clerk's native views through this;
 * fwai's account page is the SettingsAuth route (`account/FwaiAccountRouteScreen`), so they
 * render nothing.
 */
export interface UserProfileCustomPage {
  readonly path: string;
  readonly label: string;
  readonly icon: string;
  readonly content: ReactNode;
}

export function AuthView(_props: {
  readonly isDismissible?: boolean;
  readonly onHostBack?: () => void;
}) {
  return null;
}

export function UserProfileView(_props: {
  readonly customPages?: readonly UserProfileCustomPage[];
  readonly isDismissible?: boolean;
  readonly onHostBack?: () => void;
}) {
  return null;
}
