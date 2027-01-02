// fwai: fwai's settings pages, their search rows and where they sit in upstream's settings nav.
import { CHAT_BOT_CEILING_COPY, CHAT_COPY } from "@t3tools/client-runtime/state/chat";
import { FWAI_BOT_NAME } from "@t3tools/contracts";
import { msg } from "gt-react";

import { FOCUS_COPY } from "../../../fwai/focus/focusCopy";
import { fwaiWebFeatureOpen } from "../../../fwai/fwaiFeatureEnvironment";
import { FWAI_FOCUS } from "../../../fwaiFeatures";

import type { SettingsPath, SettingsSearchItem, SettingsSearchScope } from "../settingsSearch";

/** Pages only fwai has. Thread sharing (#20) lives on upstream's Sharing & access page. */
export type FwaiSettingsPath = "/settings/agent" | "/settings/plugins";

/** Where fwai's sharing sections live: upstream's Sharing & access, the single sharing entry. */
export const FWAI_SHARING_SETTINGS_PATH = "/settings/access" satisfies SettingsPath;

/**
 * `/settings/secrets` is fwai's vault. Upstream lists it only for secret providers, which fwai
 * keeps off on the server.
 */
export const FWAI_VAULT_SETTINGS = true;

export const FWAI_SETTINGS_SECTION_LABELS: Readonly<Record<FwaiSettingsPath, string>> = {
  "/settings/agent": FWAI_BOT_NAME,
  "/settings/plugins": msg("Plugins"),
};

export const FWAI_SETTINGS_CATEGORY_SCOPES: Readonly<
  Record<FwaiSettingsPath, SettingsSearchScope | null>
> = {
  "/settings/agent": null,
  "/settings/plugins": null,
};

/** fwai's old Sharing page; its links open Sharing & access on the same section. */
export const FWAI_RENAMED_SETTINGS_PATHS: Readonly<Record<string, SettingsPath>> = {
  "/settings/sharing": FWAI_SHARING_SETTINGS_PATH,
};

/** What fwai adds to settings availability: Labs → Plugins on in an own live environment. */
export interface FwaiSettingsSearchAvailability {
  readonly fwaiPluginsOn?: boolean;
}

/** Settings → Plugins, in the nav and in search, only while Labs → Plugins is on somewhere. */
export const fwaiSettingsPathAvailable = (
  path: SettingsPath,
  availability: FwaiSettingsSearchAvailability,
) => path !== "/settings/plugins" || availability.fwaiPluginsOn === true;

/** fwai's pages, listed just before the vault (Secrets) in the group that holds it. */
export function withFwaiSettingsNav<Group extends { readonly paths: ReadonlyArray<SettingsPath> }>(
  groups: ReadonlyArray<Group>,
): ReadonlyArray<Group> {
  const fwaiPaths: ReadonlyArray<SettingsPath> = ["/settings/agent", "/settings/plugins"];
  return groups.map((group) => {
    const at = group.paths.indexOf("/settings/secrets");
    return at === -1
      ? group
      : { ...group, paths: [...group.paths.slice(0, at), ...fwaiPaths, ...group.paths.slice(at)] };
  });
}

export const FWAI_SETTINGS_SEARCH_ITEMS = [
  {
    id: "professional-mode",
    title: msg("Professional mode"),
    to: "/settings/general",
    searchTerms: [msg("Interface"), msg("general simple developer projects branches terminal")],
  },
  {
    id: "notifications-only-when-needed",
    title: msg("Only when a thread needs you"),
    to: "/settings/general",
    searchTerms: [msg("notification sound quiet completion finished approval input failure")],
  },
  {
    id: "shared-by-me",
    title: msg("Shared by me"),
    to: FWAI_SHARING_SETTINGS_PATH,
    searchTerms: ["share organization colleagues team project revoke collaborators viewers"],
    cloudOnly: true,
  },
  {
    id: "personal-agent",
    title: FWAI_BOT_NAME,
    to: "/settings/agent",
    searchTerms: [
      msg({ context: "settings search keyword" })`personal agent`,
      "personal agent assistant ask colleagues permissions read act environment on off",
    ],
    cloudOnly: true,
  },
  {
    id: "agent-cost",
    title: msg("Quota project"),
    to: "/settings/agent",
    hidden: !fwaiWebFeatureOpen("botJobs"),
    searchTerms: ["fwai bot cost quota billing project allowance usage"],
    cloudOnly: true,
  },
  {
    id: "agent-requests",
    title: msg("Requests to your agent"),
    to: "/settings/agent",
    searchTerms: ["approve reject forward answer agent requests inbox"],
    cloudOnly: true,
  },
  {
    id: "agent-blocked",
    title: msg("Blocked people"),
    to: "/settings/agent",
    searchTerms: ["block unblock agent requests colleagues"],
    cloudOnly: true,
  },
  {
    id: "plugins",
    title: msg("Plugins"),
    to: "/settings/plugins",
    searchTerms: ["plugins apps extensions install zip url folder approve update enable disable"],
  },
  {
    id: "plugins-labs",
    title: msg("Plugins"),
    to: "/settings/labs",
    searchTerms: ["labs beta plugins apps extensions on off"],
  },
  {
    id: "secrets",
    title: msg("Secrets"),
    to: "/settings/secrets",
    searchTerms: ["vault passwords tokens notes credentials login api keys domains"],
  },
  {
    id: "secrets-sync",
    title: msg("Sync secrets"),
    to: "/settings/secrets",
    searchTerms: ["vault sync machines devices encrypted rotate key revoke join"],
    cloudOnly: true,
  },
  {
    id: "messages-and-group-chats",
    title: CHAT_COPY.switchTitle,
    to: "/settings/general",
    searchTerms: [
      "messages chat group direct contacts colleagues conversations on off",
      "discoverable find me by email username add contact",
    ],
    cloudOnly: true,
  },
  {
    id: "group-ai-ceilings",
    title: CHAT_BOT_CEILING_COPY.title,
    to: "/settings/chat",
    searchTerms: ["group ai bots ceiling limit machine computer environment permissions"],
    cloudOnly: true,
  },
  {
    id: "org-share-requests",
    title: msg("Organization share requests"),
    to: FWAI_SHARING_SETTINGS_PATH,
    searchTerms: ["approve reject whole organization share owner"],
    cloudOnly: true,
  },
  {
    id: "focus-view",
    title: FOCUS_COPY.title,
    to: "/settings/labs",
    hidden: !FWAI_FOCUS,
    searchTerms: ["labs beta focus waiting approvals questions every task one screen"],
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
