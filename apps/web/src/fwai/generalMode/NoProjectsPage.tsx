// fwai: `/` without a project (dobig/fwai_code#840). General mode goes straight to the new-chat page:
// it opens the scratch project, and the page underneath starts a chat in the first project it sees.
import { deadlineAfter } from "@t3tools/client-runtime/clock";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useState } from "react";

import { NoProjectsHero } from "../../components/NoProjectsHero";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { newChatComputer } from "./newChatComputer";
import { useProfessionalMode } from "./professionalMode";

const CONNECT_TIMEOUT_MS = 5_000;
const OPEN_TIMEOUT_MS = 5_000;

export function NoProjectsPage() {
  return useProfessionalMode() ? <NoProjectsHero /> : <OpenNewChat />;
}

function useTimedOut(timeoutMs: number): boolean {
  const [deadline] = useState(() => deadlineAfter(timeoutMs));
  return useDeadlinePassed(deadline);
}

function OpenNewChat() {
  const { environments } = useEnvironments();
  const primaryId = usePrimaryEnvironmentId();
  const waited = useTimedOut(CONNECT_TIMEOUT_MS);
  const [failed, setFailed] = useState<ReadonlySet<EnvironmentId>>(new Set());
  // Kept until it fails, so a computer that connects meanwhile does not get a second one.
  const [opening, setOpening] = useState<EnvironmentId | null>(null);

  if (opening === null) {
    const next = newChatComputer({ computers: environments, primaryId, failed, waited });
    if (next === "wait") return null;
    // No computer can hold a chat: the only way on is upstream's page.
    if (next === "none") return <NoProjectsHero />;
    setOpening(next.open);
    return null;
  }
  return (
    <OpenScratchProject
      key={opening}
      environmentId={opening}
      onFailed={() => {
        setFailed((ids) => new Set([...ids, opening]));
        setOpening(null);
      }}
    />
  );
}

function OpenScratchProject(props: {
  readonly environmentId: EnvironmentId;
  readonly onFailed: () => void;
}) {
  const { openScratchProject } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const router = useRouter();
  const timedOut = useTimedOut(OPEN_TIMEOUT_MS);

  const open = useEffectEvent(async (cancelled: () => boolean) => {
    const project = await openScratchProject(props.environmentId);
    // Professional mode was switched on meanwhile, and its page stays put.
    if (cancelled()) return;
    if (project === null) return props.onFailed();
    // The page underneath passes over an archived project.
    if (project.archivedAt != null && router.state.location.pathname === "/")
      await handleNewThread(scopeProjectRef(project.environmentId, project.id), {
        replace: true,
      }).catch(props.onFailed);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server for the scratch project once a computer can hold it
  useEffect(() => {
    let cancelled = false;
    void open(() => cancelled);
    return () => {
      cancelled = true;
    };
  }, []);

  return timedOut ? <NoProjectsHero /> : null;
}
