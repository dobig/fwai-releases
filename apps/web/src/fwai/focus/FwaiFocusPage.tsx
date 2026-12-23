// fwai: the Focus view (/focus): everything on every connected computer that waits on the user, on
// one screen. It reads request details only while it is on screen and the page is visible.
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type {
  FocusBatchDecision,
  FocusBatchTarget,
} from "@t3tools/client-runtime/fwai/focus/focusBatch";
import {
  type FocusProjectRef,
  type FocusTarget,
  resolveFocusTarget,
} from "@t3tools/client-runtime/fwai/focus/focusTarget";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Navigate } from "@tanstack/react-router";
import { useMessages } from "gt-react";
import { useContext, useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { isElectron } from "../../env";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { FocusCompletedSection } from "./FocusCompleted";
import { FocusComposer } from "./FocusComposer";
import {
  batchTargetKey,
  entryTarget,
  failureText,
  FocusDecisionCard,
  FocusGroupCard,
} from "./FocusDecisionCards";
import { FocusProjectBar } from "./FocusProjectBar";
import { focusBatchResponder, useFocusActions } from "./focusActions";
import { FOCUS_COPY, focusCount } from "./focusCopy";
import { useFocusEnabled } from "./focusSetting";
import {
  focus,
  focusEnvironmentsAtom,
  focusFixtureAtom,
  focusProjectsAtom,
  focusSettleableAtom,
  focusSnapshotAtom,
} from "./focusState";
import { filterDecisions, pendingProjects, sameProject } from "./focusView";

/** `/focus`: home instead while Focus is off or this build has none. */
export function FwaiFocusRoute() {
  if (!useFocusEnabled()) return <Navigate to="/" replace />;
  return <FocusPage />;
}

function FocusPage() {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const snapshot = useAtomValue(focusSnapshotAtom);
  const settleable = useAtomValue(focusSettleableAtom);
  const projects = useAtomValue(focusProjectsAtom);
  const environments = useAtomValue(focusEnvironmentsAtom);
  const fixture = useAtomValue(focusFixtureAtom);
  const actions = useFocusActions();
  const [filter, setFilter] = useState<FocusProjectRef | null>(null);
  const [target, setTarget] = useState<FocusTarget | null>(null);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  const [settleError, setSettleError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- request details are read only while Focus is on screen and the page is visible
  useEffect(() => {
    const sync = () => registry.set(focus.foregroundAtom, document.visibilityState === "visible");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      registry.set(focus.foregroundAtom, false);
    };
  }, [registry]);

  const decisions = filterDecisions(snapshot.decisions, filter);
  const groups = decisions.flatMap((decision) =>
    decision.kind === "approvalGroup" ? [decision] : [],
  );
  const includedTargets = (group: (typeof groups)[number]["group"]) =>
    group.entries.map(entryTarget).filter((entry) => !excluded.has(batchTargetKey(entry)));
  const allTargets = groups.flatMap((decision) => includedTargets(decision.group));
  const resolution = resolveFocusTarget(target, {
    tasks: snapshot.tasks,
    projects,
    environments,
  });

  const runBatch = async (
    key: string,
    targets: ReadonlyArray<FocusBatchTarget>,
    decision: FocusBatchDecision,
  ) => {
    if (targets.length === 0) return;
    setBusy((current) => new Set(current).add(key));
    const responder = focusBatchResponder(fixture);
    const results = await responder.run(targets, decision);
    setErrors((current) => {
      const next = new Map(current);
      for (const { target: answered, outcome } of results) {
        const failure = outcome === "failed" ? responder.failure(answered) : undefined;
        const text = failure === undefined ? null : failureText(failure, m);
        if (text === null) next.delete(batchTargetKey(answered));
        else next.set(batchTargetKey(answered), text);
      }
      return next;
    });
    setBusy((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  };

  const onFilter = (project: FocusProjectRef | null) => {
    setFilter(project);
    if (project !== null) {
      setTarget({ kind: "project", ...project });
    } else if (target?.kind === "project" && filter !== null && sameProject(target, filter)) {
      setTarget(null);
    }
  };
  const onReply = (ref: ScopedThreadRef) => setTarget({ kind: "task", ref });
  const settle = async (refs: ReadonlyArray<ScopedThreadRef>) => {
    setSettleError(null);
    const results = await Promise.all(refs.map((ref) => actions.settle(ref)));
    const failures = results.flatMap((result) => {
      const text = failureText(result, m, FOCUS_COPY.notSettled);
      return text === null ? [] : [text];
    });
    setSettleError(
      failures.length === 0 ? null : m(focusCount.settleFailed(failures.length, failures[0]!)),
    );
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, m(FOCUS_COPY.title))}
      role="main"
      className="relative flex h-dvh min-h-0 flex-col overflow-hidden overscroll-y-none"
    >
      <WorkspacePageHeader electron={isElectron}>
        <h1 className="min-w-0 truncate text-sm font-medium text-foreground">
          {m(FOCUS_COPY.title)}
        </h1>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto w-full max-w-2xl px-4 pb-6">
          <FocusProjectBar
            projects={pendingProjects(snapshot.decisions, projects, environments)}
            running={snapshot.running}
            offline={snapshot.offline}
            filter={filter}
            onFilter={onFilter}
          />
          {decisions.length > 0 ? (
            <section aria-label={m(focusCount.waiting(decisions.length))} className="mt-2">
              {groups.length >= 2 ? (
                <div className="mb-2 flex justify-end">
                  <Button
                    size="sm"
                    disabled={busy.has("all") || allTargets.length === 0}
                    onClick={() => void runBatch("all", allTargets, "accept")}
                  >
                    {m(focusCount.allowAll(allTargets.length))}
                  </Button>
                </div>
              ) : null}
              <ul className="flex flex-col gap-2">
                {decisions.map((decision) => (
                  <li
                    key={decision.key}
                    className="[contain-intrinsic-size:auto_96px] [content-visibility:auto]"
                  >
                    {decision.kind === "approvalGroup" ? (
                      <FocusGroupCard
                        group={decision.group}
                        excluded={excluded}
                        onToggle={(key, included) =>
                          setExcluded((current) => {
                            const next = new Set(current);
                            if (included) next.delete(key);
                            else next.add(key);
                            return next;
                          })
                        }
                        busy={busy.has(decision.key) || busy.has("all")}
                        errors={errors}
                        onRun={(targets, choice) => void runBatch(decision.key, targets, choice)}
                      />
                    ) : (
                      <FocusDecisionCard decision={decision} actions={actions} onReply={onReply} />
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <FocusCompletedSection
            completed={
              filter === null
                ? snapshot.completed
                : snapshot.completed.filter((item) =>
                    sameProject(filter, {
                      environmentId: item.task.ref.environmentId,
                      projectId: item.task.projectId,
                    }),
                  )
            }
            settleable={settleable}
            error={settleError}
            onSettle={(refs) => void settle(refs)}
          />
        </div>
      </div>
      <FocusComposer
        target={target}
        onTarget={setTarget}
        resolution={resolution}
        tasks={snapshot.tasks}
        projects={projects}
        environments={environments}
        send={actions.send}
      />
    </SidebarInset>
  );
}
