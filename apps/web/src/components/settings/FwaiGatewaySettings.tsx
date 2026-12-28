import type { EnvironmentId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { type FwaiPlanSummary, fetchFwaiPlanSummary } from "../../fwaiAccount/session";
import type { MessageResolver } from "../../i18n/messages";
import { useFwaiGatewayRouting } from "../../fwaiGateway/useFwaiGatewayRouting";
import {
  formatProjectQuota,
  quotaProjectName,
  quotaProjectsWith,
  useFwaiOrganizationQuota,
} from "../../fwaiGateway/useFwaiOrganizationQuota";
import { QuotaProjectSelect, projectName } from "../fwaiGateway/QuotaProjectSelect";
import { Switch } from "../ui/switch";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsRow } from "./settingsLayout";

const DESCRIPTION = msg(
  "Claude and Codex use your fwai plan instead of their own sign-in. Codex threads keep the route they started on.",
);

function formatPlan(plan: FwaiPlanSummary, m: MessageResolver): string | null {
  const parts = [
    plan.planLabel === null ? null : m(msg`Plan ${{ plan: plan.planLabel }}`),
    plan.fiveHourPercent === null
      ? null
      : m(msg`5h ${{ percent: Math.round(plan.fiveHourPercent) }}%`),
    plan.weeklyPercent === null
      ? null
      : m(msg`week ${{ percent: Math.round(plan.weeklyPercent) }}%`),
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

/** Routes this environment's Claude and Codex through fwai Gateway with the app's own account. */
export function FwaiGatewaySettings({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const routing = useFwaiGatewayRouting(environmentId);
  const active = routing.enabled && routing.connected;
  const quota = useFwaiOrganizationQuota(active);
  const [plan, setPlan] = useState<FwaiPlanSummary | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads plan and quota from the gateway while routing is on
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void fetchFwaiPlanSummary().then((summary) => {
      if (!cancelled) setPlan(summary);
    });
    return () => {
      cancelled = true;
    };
  }, [active]);

  if (!routing.canManage) return null;

  const defaultProjectId = routing.defaultProjectId ?? quota?.currentProjectId ?? null;
  const defaultProject =
    quota === null
      ? null
      : quotaProjectsWith(quota, defaultProjectId).find(
          (project) => project.id === defaultProjectId,
        );
  const statusText = !active
    ? null
    : quota !== null
      ? [
          quota.organizationName,
          defaultProject && quotaProjectName(defaultProject, m),
          defaultProject && formatProjectQuota(defaultProject, m),
        ]
          .filter(Boolean)
          .join(" · ")
      : plan === null
        ? null
        : formatPlan(plan, m);
  const accountDefault = quota === null ? null : projectName(quota, quota.currentProjectId, m);

  return (
    <SettingsGroup>
      <SettingsRow
        title={gt`Route through fwai Gateway`}
        description={
          routing.failed && routing.status ? (
            <span className="text-destructive">{routing.status}</span>
          ) : (
            (routing.status ?? m(DESCRIPTION))
          )
        }
        status={statusText || null}
        control={
          <Switch
            checked={routing.enabled}
            disabled={routing.busy || routing.unavailableReason !== null}
            aria-label={gt`Route through fwai Gateway`}
            onCheckedChange={(checked) => void routing.setEnabled(Boolean(checked))}
          />
        }
      />
      {routing.enabled ? (
        <>
          <SettingsRow
            title="Claude"
            description={gt`Route Claude through fwai Gateway.`}
            control={
              <Switch
                checked={routing.claude}
                aria-label={gt`Route Claude through fwai Gateway`}
                onCheckedChange={(checked) =>
                  void routing.setProviderEnabled("claudeAgent", Boolean(checked))
                }
              />
            }
          />
          <SettingsRow
            title="Codex"
            description={gt`Route new Codex threads through fwai Gateway. Existing threads keep their route.`}
            control={
              <Switch
                checked={routing.codex}
                aria-label={gt`Route Codex through fwai Gateway`}
                onCheckedChange={(checked) =>
                  void routing.setProviderEnabled("codex", Boolean(checked))
                }
              />
            }
          />
          {quota !== null && quotaProjectsWith(quota, routing.defaultProjectId).length > 0 ? (
            <SettingsRow
              title={gt`Default quota project`}
              description={gt`Threads use this project's quota unless they pick their own in the thread card.`}
              control={
                <QuotaProjectSelect
                  quota={quota}
                  value={routing.defaultProjectId}
                  followLabel={
                    accountDefault
                      ? gt`Account default (${{ project: accountDefault }})`
                      : gt`Account default`
                  }
                  onChange={routing.setDefaultProjectId}
                  ariaLabel={gt`Default quota project`}
                  className="w-full sm:w-56"
                />
              }
            />
          ) : null}
        </>
      ) : null}
    </SettingsGroup>
  );
}
