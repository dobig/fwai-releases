import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { T, Var, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, GaugeIcon } from "lucide-react";

import type { FwaiQuotaProject } from "../../fwaiAccount/session";
import { useFwaiGatewayRouting } from "../../fwaiGateway/useFwaiGatewayRouting";
import {
  formatProjectQuota,
  quotaProjectName,
  quotaProjectsWith,
  useFwaiOrganizationQuota,
} from "../../fwaiGateway/useFwaiOrganizationQuota";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  Menu,
  MenuItemLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import type { FwaiGatewayThreadRoute } from "./FwaiGatewayThreadRouteTag";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "./threadDetailsPanelStyles";

/** What the thread card needs to know about a thread's fwai Gateway routing. */
export interface ThreadFwaiGateway {
  readonly driver: string;
  /** The provider a Codex thread started on; null before it has started. */
  readonly codexRoute: FwaiGatewayThreadRoute | null;
  readonly projectId: string | null;
}

const FOLLOW_DEFAULT = "__default__";

function UsageText({ project }: { readonly project: FwaiQuotaProject | undefined }) {
  const gt = useGT();
  const m = useMessages();
  if (project === undefined) return null;
  const text = project.usable ? formatProjectQuota(project, m) : gt`No allowance`;
  if (text === null) return null;
  return <span className="ms-auto ps-4 text-muted-foreground text-xs tabular-nums">{text}</span>;
}

/**
 * The organization projects, or the personal plan, whose quota a thread can use, and which it does.
 * Null outside an organization and while the thread does not go through fwai Gateway.
 */
export function useThreadQuota(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  thread: ThreadFwaiGateway | null,
) {
  const routing = useFwaiGatewayRouting(environmentId);
  const quota = useFwaiOrganizationQuota(routing.enabled && routing.connected);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, "quota project update");
  if (thread === null || threadId === null || quota === null || !routing.enabled) return null;
  const routed =
    thread.driver === "claudeAgent"
      ? routing.routesDriver("claudeAgent")
      : thread.driver === "codex"
        ? thread.codexRoute === "gateway" ||
          (thread.codexRoute === null && routing.routesDriver("codex"))
        : false;
  const projects = quotaProjectsWith(quota, thread.projectId, routing.defaultProjectId);
  if (!routed || projects.length === 0) return null;
  const byId = (id: string | null) => projects.find((project) => project.id === id);
  return {
    quota,
    projects,
    canOperate,
    defaultProject: byId(routing.defaultProjectId) ?? byId(quota.currentProjectId),
    selected: byId(thread.projectId),
    /** Null follows the default. It applies from the next message. */
    choose: (projectId: string | null) =>
      void updateMetadata({
        environmentId,
        input: { threadId, fwaiGatewayProjectId: projectId },
      }),
  };
}

/**
 * "Cost from <project>": the organization project, or the personal plan, whose quota this thread
 * uses. Only for organization members while the thread goes through fwai Gateway; applies from
 * the next message.
 */
export function ThreadQuotaPicker({
  environmentId,
  threadId,
  thread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly thread: ThreadFwaiGateway;
}) {
  const gt = useGT();
  const m = useMessages();
  const available = useThreadQuota(environmentId, threadId, thread);
  if (available === null) return null;
  const { canOperate, choose, defaultProject, projects, selected } = available;
  const shown = selected ?? defaultProject;

  return (
    <ThreadDetailsSection
      headingId="thread-details-quota-heading"
      title={gt`Quota`}
      showHeading={false}
    >
      <Menu>
        <MenuTrigger
          disabled={!canOperate}
          render={<ThreadDetailsControl size="sm" variant="ghost" aria-label={gt`Quota project`} />}
        >
          <GaugeIcon aria-hidden="true" className={THREAD_DETAILS_PANEL_ICON_CLASS} />
          <span className={`min-w-0 truncate ${THREAD_DETAILS_PANEL_LABEL_CLASS}`}>
            {shown ? (
              <T>
                Cost from <Var>{quotaProjectName(shown, m)}</Var>
              </T>
            ) : (
              <T>Cost from your default project</T>
            )}
          </span>
          <ChevronDownIcon
            aria-hidden="true"
            className={`ms-auto ${THREAD_DETAILS_PANEL_CHEVRON_CLASS}`}
          />
        </MenuTrigger>
        <MenuPopup align="end" className="min-w-(--anchor-width)">
          <MenuRadioGroup
            value={thread.projectId ?? FOLLOW_DEFAULT}
            onValueChange={(value) => choose(value === FOLLOW_DEFAULT ? null : String(value))}
          >
            <MenuRadioItem value={FOLLOW_DEFAULT}>
              <MenuItemLabel>
                {defaultProject
                  ? gt`Default (${{ project: quotaProjectName(defaultProject, m) }})`
                  : gt({ context: "option, follow the default quota project" })`Default`}
              </MenuItemLabel>
              <UsageText project={defaultProject} />
            </MenuRadioItem>
            <MenuSeparator />
            {projects.map((project) => (
              <MenuRadioItem key={project.id} value={project.id} disabled={!project.usable}>
                <MenuItemLabel>{quotaProjectName(project, m)}</MenuItemLabel>
                <UsageText project={project} />
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </ThreadDetailsSection>
  );
}
