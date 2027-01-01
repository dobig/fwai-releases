// fwai: Settings → fwai Bot: the project whose quota its window uses. The window's own card holds
// its jobs instead, so the choice every other thread has on its card is here.
import { useAtomValue } from "@effect/atom-react";
import { JOB_COPY } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { useThreadQuota } from "../../components/chat/ThreadQuotaPicker";
import { QuotaProjectSelect } from "../../components/fwaiGateway/QuotaProjectSelect";
import { SettingsRow } from "../../components/settings/settingsLayout";
import { quotaProjectName } from "../../fwaiGateway/useFwaiOrganizationQuota";
import { useQuietThreadProjection } from "../../state/entities";
import { fwaiGatewayThreadOf } from "../fwaiChatView";
import { botJobs } from "./botJobsState";

export function BotCostRow({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
}) {
  const available = useAtomValue(botJobs.availableAtom(environmentId));
  return available && threadId !== null ? (
    <CostRow environmentId={environmentId} threadId={threadId} />
  ) : null;
}

function CostRow({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const m = useMessages();
  const projection =
    useQuietThreadProjection(scopeThreadRef(environmentId, threadId))?.projection ?? null;
  const thread = fwaiGatewayThreadOf(
    projection,
    projection?.providerThreads.find(({ id }) => id === projection.thread.activeProviderThreadId),
  );
  const choice = useThreadQuota(environmentId, threadId, thread);
  if (choice === null || thread === null) return null;
  const title = m(JOB_COPY.quotaProject);
  return (
    <SettingsRow
      id="agent-cost"
      title={title}
      description={gt`fwai Bot's usage counts toward this project's quota.`}
      control={
        choice.canOperate ? (
          <QuotaProjectSelect
            quota={choice.quota}
            value={thread.projectId}
            followLabel={
              choice.defaultProject === undefined
                ? gt({ context: "option, follow the default quota project" })`Default`
                : gt`Default (${{ project: quotaProjectName(choice.defaultProject, m) }})`
            }
            onChange={choice.choose}
            ariaLabel={title}
            className="w-56"
          />
        ) : null
      }
    />
  );
}
