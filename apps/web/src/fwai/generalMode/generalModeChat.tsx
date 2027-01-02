// fwai: what general mode changes on the chat page (dobig/fwai_code#829).
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import { msg, T, useGT } from "gt-react";
import type { ComponentProps } from "react";

import type { EnvironmentOption } from "../../components/BranchToolbar.logic";
import { ThreadDetailsPanel as UpstreamThreadDetailsPanel } from "../../components/chat/ThreadDetailsPanel";
import { DEFAULT_COMPOSER_PLACEHOLDER } from "../../composerPlaceholder";
import { isElectron } from "../../env";
import { useEnvironments } from "../../state/environments";
import { BotJobsCard } from "../botJobs/BotJobsCard";
import { useIsBotJobsWindow } from "../botJobs/botJobsState";
import { useProfessionalMode } from "./professionalMode";

/** General mode has no thread details, open or not; fwai Bot's window has its jobs there in both. */
export function ThreadDetailsPanel(props: ComponentProps<typeof UpstreamThreadDetailsPanel>) {
  const professional = useProfessionalMode();
  const { environmentId, threadId } = props;
  if (useIsBotJobsWindow({ environmentId, threadId })) return <BotJobsCard {...props} />;
  return professional ? <UpstreamThreadDetailsPanel {...props} /> : null;
}

const NO_COMPUTERS: ReadonlyArray<EnvironmentOption> = [];

/**
 * The computers the strip under the composer offers. With a single computer general mode shows
 * none; the desktop app calls its own "This computer".
 */
export function useComposerComputers(
  options: ReadonlyArray<EnvironmentOption>,
): ReadonlyArray<EnvironmentOption> {
  const professionalMode = useProfessionalMode();
  const { environments } = useEnvironments();
  const gt = useGT();
  if (professionalMode) return options;
  if (environments.length < 2) return NO_COMPUTERS;
  if (!isElectron) return options;
  const thisComputer = gt`This computer`;
  return options.map((option) => (option.isPrimary ? { ...option, label: thisComputer } : option));
}

const BOT_COMPOSER_PLACEHOLDER = msg("Message fwai Bot");
const GENERAL_COMPOSER_PLACEHOLDER = msg("Describe what you want done, or drop files here…");

/** In fwai Bot's window it only says who reads it. */
export function useComposerPlaceholder(threadId: string | null): string {
  const professional = useProfessionalMode();
  if (threadId !== null && isPersonalAgentWindowThreadId(threadId)) return BOT_COMPOSER_PLACEHOLDER;
  return professional ? DEFAULT_COMPOSER_PLACEHOLDER : GENERAL_COMPOSER_PLACEHOLDER;
}

export function GeneralModeHeadline() {
  return (
    <h1 className="w-full text-center font-semibold text-2xl text-foreground tracking-tight sm:text-3xl">
      <T>What can I help you with?</T>
    </h1>
  );
}
