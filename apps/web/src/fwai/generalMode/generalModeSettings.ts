// fwai: Settings in general mode (dobig/fwai_code#830): which pages and rows it lists and what it
// calls them. A page left out keeps working when opened by its link.
import { type Msg, msg } from "gt-react";

import type {
  SettingsPath,
  SettingsSearchItem,
  SettingsSearchItemId,
} from "../../components/settings/settingsSearch";
import { useProfessionalMode } from "./professionalMode";

/** An allow-list, so a page upstream adds stays out of general mode until someone picks it. */
const GENERAL_MODE_PATHS: ReadonlySet<SettingsPath> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/voice",
  "/settings/agent",
  "/settings/providers",
  "/settings/scheduled-tasks",
  "/settings/connections",
  "/settings/access",
  "/settings/secrets",
  "/settings/about",
  "/settings/archived",
]);

/** Rows general mode leaves out of the pages it lists. */
const PROFESSIONAL_ROWS: ReadonlySet<string> = new Set([
  "project-grouping",
  "navigation-entries",
  "project-order",
  "working-shelf",
  "terminal-close-confirmation",
  "agent-requests",
  "thread-details-items",
  "sidebar-row-layout",
] satisfies ReadonlyArray<SettingsSearchItemId>);

const AI_ACCOUNTS = msg("AI accounts");
const PERSONAL_ASSISTANT = msg("Personal assistant");

const PAGE_LABELS: Readonly<Partial<Record<SettingsPath, string>>> = {
  "/settings/providers": AI_ACCOUNTS,
  "/settings/agent": PERSONAL_ASSISTANT,
};
const ROW_TITLES: Readonly<Partial<Record<SettingsSearchItemId, string>>> = {
  providers: AI_ACCOUNTS,
  "personal-agent": PERSONAL_ASSISTANT,
};
export function generalModeSettingsNav<
  Group extends { readonly paths: ReadonlyArray<SettingsPath> },
>(groups: ReadonlyArray<Group>): ReadonlyArray<Group> {
  return groups.flatMap((group) => {
    const paths = group.paths.filter(
      (path) => GENERAL_MODE_PATHS.has(path) && path !== "/settings/agent",
    );
    // The assistant leads the agents' pages; main lists it by the vault.
    if (paths.includes("/settings/providers")) paths.unshift("/settings/agent");
    return paths.length === 0 ? [] : [{ ...group, paths }];
  });
}

/** The rows the settings search and the command palette offer; the old names still find them. */
export function generalModeSettingsItems(
  items: ReadonlyArray<SettingsSearchItem>,
): ReadonlyArray<SettingsSearchItem> {
  const titles: Readonly<Record<string, string | undefined>> = ROW_TITLES;
  return items.flatMap((item) => {
    if (!GENERAL_MODE_PATHS.has(item.to) || PROFESSIONAL_ROWS.has(item.id)) return [];
    const pageLabel = PAGE_LABELS[item.to];
    if (pageLabel === undefined) return [item];
    return [
      {
        ...item,
        title: titles[item.id] ?? item.title,
        searchTerms: [...(item.searchTerms ?? []), item.title, pageLabel],
      },
    ];
  });
}

interface SettingsMode {
  /** Labels that replace a settings page's own. */
  readonly labels: Readonly<Partial<Record<SettingsPath, string | Msg>>>;
  /** Titles that replace a settings row's own. */
  readonly titles: Readonly<Partial<Record<SettingsSearchItemId, string>>>;
  readonly nav: <Group extends { readonly paths: ReadonlyArray<SettingsPath> }>(
    groups: ReadonlyArray<Group>,
  ) => ReadonlyArray<Group>;
  readonly items: (items: ReadonlyArray<SettingsSearchItem>) => ReadonlyArray<SettingsSearchItem>;
}

const PERSONAL_AGENT_PAGE = msg({ context: "settings page of the personal agent" })`Agent`;

const PROFESSIONAL: SettingsMode = {
  labels: { "/settings/agent": PERSONAL_AGENT_PAGE },
  titles: {},
  nav: (groups) => groups,
  items: (items) =>
    items.map((item) =>
      item.to === "/settings/agent"
        ? { ...item, searchTerms: [...(item.searchTerms ?? []), PERSONAL_AGENT_PAGE] }
        : item,
    ),
};
const GENERAL: SettingsMode = {
  labels: PAGE_LABELS,
  titles: ROW_TITLES,
  nav: generalModeSettingsNav,
  items: generalModeSettingsItems,
};

/** What Settings lists and calls its pages in the current mode. */
export function useSettingsMode(): SettingsMode {
  return useProfessionalMode() ? PROFESSIONAL : GENERAL;
}

export function useSettingsModeLabel(pathname: string): string | Msg | undefined {
  const labels: Readonly<Record<string, string | Msg>> = useSettingsMode().labels;
  return labels[pathname.replace(/\/+$/, "")];
}

/**
 * General mode has no "Applying settings for <project> on <machine>" line while it offers no
 * choice an office worker has: with several environments, or a project already picked, it stays,
 * as it is the only way to change them.
 */
export function useHidesSettingsScope(
  scopeKind: string | undefined,
  environmentCount: number,
): boolean {
  const professional = useProfessionalMode();
  return (
    !professional && environmentCount <= 1 && (scopeKind === "all" || scopeKind === "environment")
  );
}

const NO_ISSUES: ReadonlyArray<never> = [];

/** General mode lists no Tools page, so it does not say an MCP server needs attention either. */
export function useModeMcpIssues<T>(issues: ReadonlyArray<T>): ReadonlyArray<T> {
  return useProfessionalMode() ? issues : NO_ISSUES;
}
