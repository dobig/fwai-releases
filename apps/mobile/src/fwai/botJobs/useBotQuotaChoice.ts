// fwai: Settings > fwai Bot: the organization project, or the personal plan, whose quota the Bot's
// conversation uses. The web app has the same choice for every thread on its card; the phone has
// it for the Bot only, for members of an organization whose Bot runs through fwai Gateway.
import type { MenuAction } from "@react-native-menu/menu";
import { useAtomValue } from "@effect/atom-react";
import {
  fetchFwaiOrganizationQuota,
  formatProjectQuota,
  fwaiGatewayRouteOf,
  quotaProjectName,
  quotaProjectsWith,
  threadRoutesThroughGateway,
  type FwaiOrganizationQuota,
} from "@t3tools/client-runtime/fwai-gateway";
import { JOB_COPY } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useState } from "react";

import { fwaiGatewayClientOptions } from "../../features/cloud/useFwaiGatewayRouting";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { botJobs } from "./botJobsState";

const NO_THREAD = Atom.make(null);
const FOLLOW_DEFAULT = "__default__";

/** The organization's projects while `active`; null outside one and until they are read. */
function useOrganizationQuota(active: boolean): FwaiOrganizationQuota | null {
  const [quota, setQuota] = useState<FwaiOrganizationQuota | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the projects' quota from the gateway, which pushes nothing
  useEffect(() => {
    const options = active ? fwaiGatewayClientOptions() : null;
    if (options === null) return;
    let left = false;
    void fetchFwaiOrganizationQuota(options).then((next) => {
      if (!left) setQuota(next);
    });
    return () => {
      left = true;
    };
  }, [active]);
  return active ? quota : null;
}

export interface BotQuotaChoice {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
}

/** Null where there is nothing to choose. */
export function useBotQuotaChoice(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  driver: string | undefined,
): BotQuotaChoice | null {
  const gt = useGT();
  const m = useMessages();
  const available = useAtomValue(botJobs.availableAtom(environmentId));
  const settings = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.settings;
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, "quota project update");
  const wanted = available && canManage && settings?.fwaiGatewayEnabled === true;
  const gateway = useEnvironmentQuery(
    wanted ? serverEnvironment.fwaiGatewayState({ environmentId, input: {} }) : null,
  );
  const quota = useOrganizationQuota(wanted && gateway.data?.status === "connected");
  // Only the conversation itself says which project it uses and how Codex reaches its provider.
  const detail = useAtomValue(
    quota === null || threadId === null
      ? NO_THREAD
      : environmentThreadDetails.quietThreadAtom({ environmentId, threadId }),
  );
  if (
    detail === null ||
    driver === undefined ||
    settings === undefined ||
    quota === null ||
    !threadRoutesThroughGateway(settings, {
      driver,
      codexRoute: fwaiGatewayRouteOf(
        detail.projection.providerThreads.find(
          ({ id }) => id === detail.projection.thread.activeProviderThreadId,
        ),
      ),
    })
  ) {
    return null;
  }
  const { thread } = detail.projection;
  const chosenId = thread.fwaiGatewayProjectId ?? null;
  const defaultId = settings.fwaiGatewayProjectId;
  const projects = quotaProjectsWith(quota, chosenId, defaultId);
  if (projects.length === 0) return null;
  const byId = (id: string | null) => projects.find((project) => project.id === id);
  const fallback = byId(defaultId) ?? byId(quota.currentProjectId);
  const chosen = byId(chosenId);
  const defaultLabel =
    fallback === undefined
      ? gt({ context: "option, follow the default quota project" })`Default`
      : gt`Default (${{ project: quotaProjectName(fallback, m) }})`;
  return {
    label: m(JOB_COPY.quotaProject),
    value: chosen === undefined ? defaultLabel : quotaProjectName(chosen, m),
    disabled: !canOperate,
    actions: [
      {
        id: FOLLOW_DEFAULT,
        title: defaultLabel,
        state: chosen === undefined ? "on" : undefined,
      },
      ...projects.map((project): MenuAction => {
        const use = project.usable ? formatProjectQuota(project, m) : gt`No quota`;
        return {
          id: project.id,
          title: quotaProjectName(project, m),
          ...(use === null ? {} : { subtitle: use }),
          state: project.id === chosen?.id ? "on" : undefined,
          attributes: { disabled: !project.usable },
        };
      }),
    ],
    onSelect: (id) =>
      void updateMetadata({
        environmentId,
        input: { threadId: thread.id, fwaiGatewayProjectId: id === FOLLOW_DEFAULT ? null : id },
      }),
  };
}
