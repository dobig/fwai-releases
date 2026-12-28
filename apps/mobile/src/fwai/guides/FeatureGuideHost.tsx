// fwai: shows feature guides (client-runtime `fwai/guides`) on the phone's home page, once each.
import { useAtomValue } from "@effect/atom-react";
import type { FeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import type { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { BackHandler, View } from "react-native";

import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { useFwaiAccount } from "../../features/cloud/fwaiAccount";
import { useSoftKeyboardShowing } from "../../features/keyboard/useSoftKeyboardShowing";
import { useAppActive } from "../../lib/appState";
import { personalAgent } from "../../state/personalAgent";
import { FeatureGuideCard } from "./FeatureGuideCard";
import { featureGuideContent, type StageBox } from "./featureGuideContent";
import { featureGuides } from "./featureGuideState";

type Guides = FeatureGuideController<(typeof FEATURE_GUIDES)[number]>;
type Showing = NonNullable<ReturnType<Guides["getSnapshot"]>>;

export function FeatureGuideHost({
  routeName,
  guides = featureGuides,
}: {
  readonly routeName: string | undefined;
  readonly guides?: Guides;
}) {
  const account = useFwaiAccount();
  const agentOn = useAtomValue(personalAgent.stateValueAtom).agent !== null;
  const active = useAppActive();
  const typing = useSoftKeyboardShowing();
  // Sign-in, onboarding, sheets and chats are other routes.
  const clear = active && !typing && routeName === "Home";
  const signedOut = account === null || account.status === "signedOut";
  const accountId = account?.status === "signedIn" ? account.user.id : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, which asks the relay and the disk, what the app shows now
  useEffect(() => {
    guides.setConditions({
      account: accountId === null && !signedOut ? "loading" : { id: accountId },
      context: { agentOn },
      clear,
    });
  }, [guides, accountId, signedOut, agentOn, clear]);

  const showing = useSyncExternalStore(guides.subscribe, guides.getSnapshot);
  if (showing === null) return null;
  return (
    <RenderErrorBoundary
      resetKeys={[showing.guide.id]}
      renderFallback={() => <GiveUp onGiveUp={guides.close} />}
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
  const { guide, shown } = showing;
  const { Stage } = featureGuideContent(guide.id);
  const [page, setPage] = useState(0);
  const [left, setLeft] = useState<"skipped" | "started" | null>(null);
  const [stage, setStage] = useState<StageBox | null>(null);
  const open = shown && left === null;
  const skip = () => setLeft((was) => was ?? "skipped");
  const goBack = useEffectEvent(skip);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Android's back button closes the guide while it is open
  useEffect(() => {
    if (!open) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      goBack();
      return true;
    });
    return () => subscription.remove();
  }, [open]);
  return (
    <View
      className="absolute inset-0"
      pointerEvents={open ? "auto" : "none"}
      accessibilityViewIsModal={open}
      accessibilityElementsHidden={!open}
      importantForAccessibility={open ? "yes" : "no-hide-descendants"}
      onAccessibilityEscape={skip}
    >
      <FeatureGuideCard
        guide={guide}
        open={open}
        page={page}
        onStage={setStage}
        onPage={setPage}
        onSkip={skip}
        onStart={() => setLeft((was) => was ?? "started")}
      />
      <Stage
        page={page}
        phase={left !== null ? "leaving" : shown ? "open" : "preparing"}
        started={left === "started"}
        stage={stage}
        onReady={() => void guides.onScreen()}
        onGone={guides.close}
      />
    </View>
  );
}
