// fwai: what the user does to one of fwai Bot's jobs from the phone: opens it, or changes it.
import { CommonActions, StackActions, useNavigation } from "@react-navigation/native";
import { isExampleJob } from "@t3tools/client-runtime/fwai/bot-jobs/exampleJobs";
import { JOB_COPY, jobErrorText, jobText } from "@t3tools/client-runtime/fwai/bot-jobs/jobCopy";
import { jobMenu, type JobMenuId } from "@t3tools/client-runtime/fwai/bot-jobs/jobMenu";
import { jobPlaceNow } from "@t3tools/client-runtime/fwai/bot-jobs/jobPlace";
import { isPersonalAgentWindowThreadId } from "@t3tools/client-runtime/fwai/personal-agent-threads";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, FwaiJobAction, FwaiJobSummary, ThreadId } from "@t3tools/contracts";
import { FwaiJobsError } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Haptics from "expo-haptics";
import { useGT, useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { rootStackState } from "../../lib/root-stack-reset";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { personalAgentWindowAtom } from "../../state/personalAgent";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { sideChatReplyHighlighted } from "../chat/sideChatReply";
import { botJobs } from "./botJobsState";
import { offerUndo } from "./undoNotice";
import { watchForAct } from "./userActed";
import { showInWindow } from "./windowPlace";

const isJobsError = Schema.is(FwaiJobsError);
const SHEETS = new Set(["BotJobs", "BotJob"]);

/** Says why when it did not work; resolves whether it did. */
export function useApplyToJob(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const apply = useAtomCommand(botJobs.apply, { reportFailure: false });
  return async (job: FwaiJobSummary, action: FwaiJobAction): Promise<boolean> => {
    // The tour's: it can be tried, and no server hears of it.
    if (isExampleJob(job.id)) return true;
    const result = await apply({
      environmentId,
      input: { operationId: uuidv4(), job: job.id, action },
    });
    if (result._tag === "Success") return true;
    // The user did nothing they would wait for.
    if (action.type === "seen") return false;
    const error = isAtomCommandInterrupted(result) ? null : squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Couldn't update “${{ name: job.name }}”`,
      jobErrorText(isJobsError(error) ? error.reason : undefined, m),
    );
    return false;
  };
}

/** Closes the workbench and a job's details, from outside the screens. */
export function useCloseJobSheets() {
  const navigation = useNavigation();
  return () => {
    const routes = rootStackState(navigation)?.routes ?? [];
    const sheets = routes.length - 1 - routes.findLastIndex(({ name }) => !SHEETS.has(name));
    if (sheets > 0) navigation.dispatch(StackActions.pop(sheets));
  };
}

/** Threads and details of jobs, from the window or from a sheet over it. */
export function useOpenJob(environmentId: EnvironmentId) {
  const m = useMessages();
  const navigation = useNavigation();
  const apply = useApplyToJob(environmentId);

  const seen = (job: FwaiJobSummary) => {
    if (job.unread === true) void apply(job, { type: "seen" });
  };
  const openThread = (threadId: ThreadId) => {
    void Haptics.selectionAsync();
    openPage("Thread", { environmentId, threadId });
  };
  /** The sheets about jobs that are open, on top of the page they were opened from. */
  const sheetsOpen = () => {
    const { routes } = navigation.getState() ?? { routes: [] };
    return routes.length - 1 - routes.findLastIndex(({ name }) => !SHEETS.has(name));
  };
  /** Takes the place of the sheets, so Back goes straight to the window. */
  const openPage = (name: string, params: object) => {
    const sheets = sheetsOpen();
    if (sheets === 0) navigation.dispatch(StackActions.push(name, params));
    else if (sheets === 1) navigation.dispatch(StackActions.replace(name, params));
    else {
      navigation.dispatch((state) => {
        const kept = state.routes.slice(0, state.routes.length - sheets);
        return CommonActions.reset({
          ...state,
          routes: [...kept, { name, params }],
          index: kept.length,
        });
      });
    }
  };
  const closeSheets = () => {
    const sheets = sheetsOpen();
    if (sheets > 0) navigation.dispatch(StackActions.pop(sheets));
  };
  /** The Bot's window: the page under the sheets, or where it is known to be. */
  const windowUnder = (): { readonly threadId: ThreadId; readonly shown: boolean } | null => {
    const routes = navigation.getState()?.routes ?? [];
    const page = routes[routes.length - 1 - sheetsOpen()];
    const { environmentId: of, threadId } = (page?.params ?? {}) as {
      readonly environmentId?: string;
      readonly threadId?: string;
    };
    if (of === environmentId && threadId !== undefined && isPersonalAgentWindowThreadId(threadId))
      return { threadId: threadId as ThreadId, shown: page?.name === "Thread" };
    const known = appAtomRegistry.get(personalAgentWindowAtom);
    return known?.environmentId === environmentId
      ? { threadId: known.threadId, shown: false }
      : null;
  };
  const openDetail = (job: FwaiJobSummary) => {
    seen(job);
    navigation.navigate("BotJob", { environmentId, jobId: job.id });
  };
  return {
    seen,
    openThread,
    openPage,
    /** Before something else opens a page: in the same turn, so the page comes in their place. */
    closeSheets,
    openDetail,
    /** The conversation of whoever does it, or the Bot's window where it speaks of the job. */
    openJob: async (job: FwaiJobSummary) => {
      if (isExampleJob(job.id)) return;
      seen(job);
      const online =
        appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(environmentId)) ===
        "connected";
      const place = await jobPlaceNow(job, {
        hasMovedOn: watchForAct(),
        isListed: (threadId) =>
          appAtomRegistry.get(
            environmentThreadShells.threadShellAtom({ environmentId, threadId }),
          ) !== null,
        read: async () => (online ? botJobs.readNow(appAtomRegistry, environmentId, job.id) : null),
      });
      // The reader may have closed the sheet by the time that is known.
      if (place === null || !navigation.isFocused()) return;
      if (place.kind === "owner") return openThread(place.threadId);
      const under = windowUnder();
      if (under === null) return;
      const window = { environmentId, threadId: under.threadId };
      if (under.shown) closeSheets();
      else openPage("Thread", window);
      showInWindow(window, place.messageId, sideChatReplyHighlighted);
      if (place.ownerGone) Dialog.alert(m(JOB_COPY.ownerGone));
    },
  };
}

export interface JobMenuItem {
  readonly id: JobMenuId | "detail";
  readonly title: string;
  readonly destructive?: boolean;
  readonly run: () => void;
}

/** What can be done to a job in its state; calling it off asks first. */
export function useJobMenu(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const apply = useApplyToJob(environmentId);
  const unchain = async (job: FwaiJobSummary) => {
    const jobs = appAtomRegistry.get(botJobs.listAtom(environmentId))?.jobs.values() ?? [];
    const other = [...jobs].find(({ chain, id }) => chain === job.chain && id !== job.id);
    if (!(await apply(job, { type: "unchain" })) || other === undefined) return;
    offerUndo(
      gt`Removed “${{ name: job.name }}” from its chain`,
      () => void apply(job, { type: "chain", to: other.id }),
    );
  };
  return (job: FwaiJobSummary): ReadonlyArray<JobMenuItem> =>
    jobMenu(job).map(({ id, label, action }) => ({
      id,
      title: m(label),
      destructive: id === "drop",
      run: () =>
        void (id !== "drop"
          ? id === "unchain"
            ? unchain(job)
            : apply(job, action)
          : Dialog.confirm({
              title: m(jobText.dropTitle(job.name)),
              confirmText: m(label),
              cancelText: gt`Cancel`,
              destructive: true,
              onConfirm: () => void apply(job, action),
            })),
    }));
}
