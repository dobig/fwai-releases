// fwai: shows feature guides (client-runtime `fwai/guides`) on web and desktop, once each.
import { useAtomValue } from "@effect/atom-react";
import type { FeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import {
  type FEATURE_GUIDES,
  type PagedFeatureGuide,
  pagesToShow,
} from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { AgentJobs } from "@t3tools/client-runtime/fwai/guides/fwaiBotGuideChoice";
import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation, useParams, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { isAppModalPage, isShellLessPage } from "../../components/sidebar/mainAppLocation";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { personalAgent } from "../../state/personalAgent";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { useAgentWindowHere, useAgentWindowNews } from "./agentWindowHere";
import { FeatureGuideDialog } from "./FeatureGuideDialog";
import { featureGuideContent, type FeatureGuideContent } from "./featureGuideContent";
import { featureGuides } from "./featureGuideState";
import { agentJobsAtom } from "./fwaiBotJobsState";
import { useFwaiBotInvitable } from "./fwaiBotInviteState";

type Guides = FeatureGuideController<(typeof FEATURE_GUIDES)[number]>;
type Showing = NonNullable<ReturnType<Guides["getSnapshot"]>>;

const subscribeToVisibility = (listener: () => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
};
const isInFront = () => document.visibilityState === "visible";

/** Settings opens over the app like a dialog, so a guide waits for the page below it. */
function useScreenClear(): boolean {
  const inFront = useSyncExternalStore(subscribeToVisibility, isInFront);
  const pathname = useLocation({ select: (location) => location.pathname });
  const environmentId = useParams({
    strict: false,
    select: (params) =>
      typeof params.environmentId === "string" ? (params.environmentId as EnvironmentId) : null,
  });
  const shared = useAtomValue(isSharedEnvironmentAtom(environmentId ?? ("" as EnvironmentId)));
  return (
    inFront &&
    !(environmentId !== null && shared) &&
    !isAppModalPage(pathname) &&
    !isShellLessPage(pathname) &&
    !pathname.startsWith("/welcome")
  );
}

export function FeatureGuideHost() {
  const account = useFwaiAccount();
  const agentOn = useAtomValue(personalAgent.stateValueAtom).agent !== null;
  const clear = useScreenClear();
  const signedOut = account.status === "signedOut";
  const accountId = account.status === "signedIn" ? account.user.id : null;
  const agentInvitable = useFwaiBotInvitable(accountId);
  const agentJobs = useAtomValue(agentJobsAtom);
  const agentWindow = useAgentWindowHere();
  const { asks, loaded } = useAgentWindowNews(agentWindow);
  return (
    <FeatureGuides
      guides={featureGuides}
      account={accountId === null && !signedOut ? "loading" : accountId}
      agentOn={agentOn}
      agentInvitable={agentInvitable}
      agentJobs={agentJobs}
      atAgentWindow={agentWindow !== null && loaded && !asks}
      clear={clear}
    />
  );
}

export function FeatureGuides(props: {
  readonly guides: Guides;
  /** The signed-in account's id; null is nobody, `loading` not known yet. */
  readonly account: string | null;
  readonly agentOn: boolean;
  readonly agentInvitable: boolean;
  readonly agentJobs: AgentJobs;
  readonly atAgentWindow: boolean;
  readonly clear: boolean;
}) {
  const { account, agentInvitable, agentJobs, agentOn, atAgentWindow, clear, guides } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, which asks the relay and the disk, what the app shows now
  useEffect(() => {
    guides.setConditions({
      account: account === "loading" ? account : { id: account },
      context: { agentOn, agentInvitable, agentJobs, atAgentWindow },
      clear,
    });
  }, [guides, account, agentOn, agentInvitable, agentJobs, atAgentWindow, clear]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- back online, a guide the relay could not answer for may show, and marks it missed are sent
  useEffect(() => {
    const check = () => void guides.check();
    window.addEventListener("online", check);
    return () => window.removeEventListener("online", check);
  }, [guides]);

  const showing = useSyncExternalStore(guides.subscribe, guides.getSnapshot);
  if (showing === null) return null;
  return (
    <RenderErrorBoundary
      resetKeys={[showing.guide.id]}
      fallback={<GiveUp onGiveUp={guides.close} />}
    >
      <ShownGuide key={showing.guide.id} guides={guides} showing={showing} />
    </RenderErrorBoundary>
  );
}

/** Its content broke: the app goes on without it. */
function GiveUp({ onGiveUp }: { readonly onGiveUp: () => void }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, outside React, that the guide is gone
  useEffect(onGiveUp, [onGiveUp]);
  return null;
}

function ShownGuide({ guides, showing }: { readonly guides: Guides; readonly showing: Showing }) {
  const { guide, introduced, shown } = showing;
  const content = featureGuideContent(guide.id);
  if ("Tour" in content) {
    const { Tour } = content;
    return (
      <Tour
        shown={shown}
        introduced={introduced}
        onReady={() => void guides.onScreen()}
        onGone={guides.close}
      />
    );
  }
  if (!("pages" in guide)) return null;
  return (
    <PagedGuide
      guides={guides}
      guide={guide}
      shown={shown}
      introduced={introduced}
      content={content}
    />
  );
}

function PagedGuide({
  content,
  guide,
  guides,
  introduced,
  shown,
}: {
  readonly guides: Guides;
  readonly guide: PagedFeatureGuide & Pick<Showing["guide"], "id">;
  readonly shown: boolean;
  readonly introduced: boolean;
  readonly content: FeatureGuideContent;
}) {
  const router = useRouter();
  const { Stage } = content;
  const pages = pagesToShow(guide, introduced);
  const [page, setPage] = useState(0);
  const [left, setLeft] = useState<"skipped" | "started" | "done" | "elsewhere" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closed = useRef(false);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  const leave = (how: NonNullable<typeof left>) => {
    closed.current = true;
    setLeft((was) => was ?? how);
  };
  const press = async () => {
    if ("start" in content) {
      leave("started");
      content.start(router);
      return;
    }
    guides.pressed(guide.id, true);
    setBusy(true);
    setError(null);
    const outcome = await content.attempt(router, () => !closed.current);
    if (outcome._tag !== "Done") guides.pressed(guide.id, false);
    setBusy(false);
    if (outcome._tag === "Failed") setError(outcome.error);
    else leave(outcome._tag === "Done" ? "done" : "elsewhere");
  };
  return (
    <>
      <FeatureGuideDialog
        guide={{ ...guide, pages }}
        open={shown && left === null}
        page={page}
        busy={busy}
        note={content.note ?? null}
        error={error}
        returnsFocus={left !== "started" && left !== "elsewhere"}
        onStage={setStage}
        onPage={setPage}
        onSkip={() => leave("skipped")}
        onStart={() => void press()}
      />
      <Stage
        page={page + guide.pages.length - pages.length}
        phase={left !== null ? "leaving" : shown ? "open" : "preparing"}
        started={left === "started"}
        stage={stage}
        error={error}
        onReady={() => void guides.onScreen()}
        onGone={guides.close}
      />
    </>
  );
}
