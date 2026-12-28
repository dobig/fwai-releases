// fwai: shows feature guides (client-runtime `fwai/guides`) on web and desktop, once each.
import { useAtomValue } from "@effect/atom-react";
import type { FeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import type { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation, useParams, useRouter } from "@tanstack/react-router";
import { useEffect, useState, useSyncExternalStore } from "react";

import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { isAppModalPage, isShellLessPage } from "../../components/sidebar/mainAppLocation";
import { useFwaiAccount } from "../../fwaiAccount/useFwaiAccount";
import { personalAgent } from "../../state/personalAgent";
import { isSharedEnvironmentAtom } from "../../state/sharing";
import { FeatureGuideDialog } from "./FeatureGuideDialog";
import { featureGuideContent } from "./featureGuideContent";
import { featureGuides } from "./featureGuideState";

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
  return (
    <FeatureGuides
      guides={featureGuides}
      account={accountId === null && !signedOut ? "loading" : accountId}
      agentOn={agentOn}
      clear={clear}
    />
  );
}

export function FeatureGuides(props: {
  readonly guides: Guides;
  /** The signed-in account's id; null is nobody, `loading` not known yet. */
  readonly account: string | null;
  readonly agentOn: boolean;
  readonly clear: boolean;
}) {
  const { account, agentOn, clear, guides } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, which asks the relay and the disk, what the app shows now
  useEffect(() => {
    guides.setConditions({
      account: account === "loading" ? account : { id: account },
      context: { agentOn },
      clear,
    });
  }, [guides, account, agentOn, clear]);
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
  const router = useRouter();
  const { guide, shown } = showing;
  const { Stage, start } = featureGuideContent(guide.id);
  const [page, setPage] = useState(0);
  const [left, setLeft] = useState<"skipped" | "started" | null>(null);
  const [stage, setStage] = useState<HTMLElement | null>(null);
  return (
    <>
      <FeatureGuideDialog
        guide={guide}
        open={shown && left === null}
        page={page}
        returnsFocus={left !== "started"}
        onStage={setStage}
        onPage={setPage}
        onSkip={() => setLeft("skipped")}
        onStart={() => {
          setLeft("started");
          start(router);
        }}
      />
      <Stage
        page={page}
        phase={left !== null ? "leaving" : shown ? "open" : "preparing"}
        started={left === "started"}
        stage={stage}
        onReady={() => void guides.onScreen()}
        onGone={guides.close}
      />
    </>
  );
}
