// fwai: the strip above Focus's list: projects with something waiting (a tap filters to one and
// aims the input at it), how many tasks run, and which computers are offline.
import type {
  FocusOfflineEnvironment,
  FocusRunningProject,
} from "@t3tools/client-runtime/fwai/focus/focusClassify";
import type { FocusProjectRef } from "@t3tools/client-runtime/fwai/focus/focusTarget";
import { useMessages } from "gt-react";
import { WifiOffIcon } from "lucide-react";

import { Button } from "../../components/ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../../components/ui/popover";
import { Toggle } from "../../components/ui/toggle";
import { FOCUS_COPY, focusCount } from "./focusCopy";
import { type FocusPendingProject, sameProject } from "./focusView";

export function FocusProjectBar(props: {
  readonly projects: ReadonlyArray<FocusPendingProject>;
  readonly running: ReadonlyArray<FocusRunningProject>;
  readonly offline: ReadonlyArray<FocusOfflineEnvironment>;
  readonly filter: FocusProjectRef | null;
  readonly onFilter: (project: FocusProjectRef | null) => void;
}) {
  const m = useMessages();
  const runningCount = props.running.reduce((sum, project) => sum + project.count, 0);
  if (props.projects.length === 0 && runningCount === 0 && props.offline.length === 0) return null;
  return (
    <div className="sticky top-0 z-10 -mx-4 bg-background/95 px-4 py-2 backdrop-blur-sm">
      <div className="flex items-center gap-1">
        <div
          role="toolbar"
          aria-label={m(FOCUS_COPY.projects)}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
        >
          {props.projects.map((project) => {
            const pressed = props.filter !== null && sameProject(props.filter, project);
            return (
              <Toggle
                key={project.key}
                size="sm"
                variant="pill"
                pressed={pressed}
                onPressedChange={(next) =>
                  props.onFilter(
                    next
                      ? { environmentId: project.environmentId, projectId: project.projectId }
                      : null,
                  )
                }
              >
                <span className="max-w-40 truncate">
                  {project.environmentName === null
                    ? project.title
                    : `${project.title} · ${project.environmentName}`}
                </span>
                <span className="text-xs text-muted-foreground tabular-nums">{project.count}</span>
              </Toggle>
            );
          })}
        </div>
        <span className="flex shrink-0 items-center gap-1">
          {runningCount > 0 ? (
            <Popover>
              <PopoverTrigger render={<Button size="xs" variant="ghost-muted" />}>
                {m(focusCount.running(runningCount))}
              </PopoverTrigger>
              <PopoverPopup side="bottom" align="end">
                <ul className="flex min-w-48 flex-col gap-1 py-1 text-sm">
                  {props.running.map((project) => (
                    <li
                      key={`${project.environmentId}:${project.projectId}`}
                      className="flex items-center gap-4"
                    >
                      <span className="min-w-0 flex-1 truncate">
                        {project.projectTitle ?? project.projectId}
                      </span>
                      <span className="text-muted-foreground tabular-nums">{project.count}</span>
                    </li>
                  ))}
                </ul>
              </PopoverPopup>
            </Popover>
          ) : null}
          {props.offline.map((environment) => (
            <span
              key={environment.environmentId}
              className="flex items-center gap-1 px-1.5 text-xs text-muted-foreground"
            >
              <WifiOffIcon aria-hidden className="size-3.5" />
              <span className="max-w-32 truncate">{environment.name}</span>
              {environment.taskCount > 0 ? (
                <span className="tabular-nums">{environment.taskCount}</span>
              ) : null}
              <span className="sr-only">{m(FOCUS_COPY.offline)}</span>
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}
