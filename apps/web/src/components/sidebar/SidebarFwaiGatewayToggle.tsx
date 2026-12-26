import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useProfessionalMode } from "../../fwai/generalMode/professionalMode";
import { useFwaiGatewayRouting } from "../../fwaiGateway/useFwaiGatewayRouting";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** One-click fwai Gateway switch for this device's environment, above the sidebar utilities. */
export function SidebarFwaiGatewayToggle() {
  const environmentId = usePrimaryEnvironmentId();
  const professionalMode = useProfessionalMode();
  if (environmentId === null || !professionalMode) return null;
  return <Toggle environmentId={environmentId} />;
}

function Toggle({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const routing = useFwaiGatewayRouting(environmentId);
  const navigate = useNavigate();
  if (!routing.canManage) return null;
  const detail =
    routing.status ??
    (routing.enabled
      ? gt`Claude and Codex use your fwai plan.`
      : gt`Using each provider's own sign-in.`);
  return (
    <div className="flex items-center justify-between gap-2 px-2 py-1.5">
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              className="min-w-0 cursor-pointer text-left text-xs text-muted-foreground hover:text-foreground"
              onClick={() => void navigate({ to: "/settings/providers" })}
            />
          }
        >
          <span className="block text-foreground">
            {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
            fwai Gateway
          </span>
          {routing.busy ? (
            <span className="block truncate">{routing.status}</span>
          ) : routing.failed ? (
            <span className="block truncate text-destructive">
              <T>
                Off · <Var>{routing.status}</Var>
              </T>
            </span>
          ) : (
            <span className="block truncate">
              {routing.enabled
                ? gt({ context: "fwai Gateway is on" })`On`
                : gt({ context: "fwai Gateway is off" })`Off`}
            </span>
          )}
        </TooltipTrigger>
        <TooltipPopup side="top">{detail}</TooltipPopup>
      </Tooltip>
      <Switch
        size="sm"
        checked={routing.enabled}
        disabled={routing.busy || routing.unavailableReason !== null}
        aria-label={gt`Route through fwai Gateway`}
        onCheckedChange={(checked) => void routing.setEnabled(Boolean(checked))}
      />
    </div>
  );
}
