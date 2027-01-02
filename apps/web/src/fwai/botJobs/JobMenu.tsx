// fwai: the "more" button of a job or a schedule of fwai Bot's, and what a job's holds.
import { jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import type { FwaiJobSummary, ScopedThreadRef } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { EllipsisIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { ThreadDetailsControl } from "../../components/chat/ThreadDetailsControl";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../../components/ui/menu";
import { useJobMenu } from "./jobActions";

export function MoreMenu({
  name,
  children,
}: {
  readonly name: string;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  return (
    <Menu>
      <MenuTrigger
        render={
          <ThreadDetailsControl
            part="icon"
            size="icon-xs"
            variant="ghost"
            aria-label={m(jobText.moreActions(name))}
            data-subagent-action=""
            tone="muted"
            className="shrink-0"
          />
        }
      >
        <EllipsisIcon className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="end">{children}</MenuPopup>
    </Menu>
  );
}

export function JobMenu({
  windowRef,
  job,
  canChange,
  inDetails = false,
}: {
  readonly windowRef: ScopedThreadRef;
  readonly job: FwaiJobSummary;
  readonly canChange: boolean;
  /** The job is shown in full already. */
  readonly inDetails?: boolean;
}) {
  const actions = useJobMenu(windowRef, canChange)(job);
  return (
    <MoreMenu name={job.name}>
      {actions.map(({ id, label, icon: Icon, destructive, disabled, run }, index) =>
        inDetails && index === 0 ? null : (
          <Fragment key={id}>
            <MenuItem
              disabled={disabled}
              {...(destructive ? { variant: "destructive" as const } : {})}
              onClick={run}
            >
              <Icon /> {label}
            </MenuItem>
            {index === 0 ? <MenuSeparator /> : null}
          </Fragment>
        ),
      )}
    </MoreMenu>
  );
}
