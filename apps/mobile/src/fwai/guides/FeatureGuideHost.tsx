// fwai: shows feature guides (client-runtime `fwai/guides`) on the phone, once each: dialogs on its home
// page, the tour in fwai Bot's window.
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { FeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import {
  type FEATURE_GUIDES,
  type PagedFeatureGuide,
  pagesToShow,
} from "@t3tools/client-runtime/fwai/guides/featureGuides";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { BackHandler, View } from "react-native";

import { RenderErrorBoundary } from "../../components/RenderErrorBoundary";
import { useFwaiAccount } from "../../features/cloud/fwaiAccount";
import { useSoftKeyboardShowing } from "../../features/keyboard/useSoftKeyboardShowing";
import { useAppActive } from "../../lib/appState";
import { personalAgent } from "../../state/personalAgent";
import { type PhoneRoute, useAgentWindowHere, useAgentWindowNews } from "./agentWindowHere";
import { FeatureGuideCard } from "./FeatureGuideCard";
import {
  featureGuideContent,
  type FeatureGuideContent,
  type StageBox,
} from "./featureGuideContent";
import { featureGuideRecheckAtom, featureGuides } from "./featureGuideState";
import { useFwaiBotInvitable } from "./fwaiBotInviteState";
import { agentJobsAtom } from "./fwaiBotJobsState";

type Guides = FeatureGuideController<(typeof FEATURE_GUIDES)[number]>;
type Showing = NonNullable<ReturnType<Guides["getSnapshot"]>>;

export function FeatureGuideHost({
  routes,
  guides = featureGuides,
}: {
  /** The pages that are open, the one on screen last. */
  readonly routes: ReadonlyArray<PhoneRoute>;
  readonly guides?: Guides;
}) {
  const account = useFwaiAccount();
  const agentOn = useAtomValue(personalAgent.stateValueAtom).agent !== null;
  const active = useAppActive();
  const typing = useSoftKeyboardShowing();
  const agentJobs = useAtomValue(agentJobsAtom);
  const agentWindow = useAgentWindowHere(routes.at(-1));
  const { asks, loaded } = useAgentWindowNews(agentWindow);
  const atAgentWindow = agentWindow !== null && loaded && !asks;
  // Sign-in, onboarding, sheets and other chats are other routes.
  const clear = active && !typing && (atAgentWindow || routes.at(-1)?.name === "Home");
  const signedOut = account === null || account.status === "signedOut";
  const accountId = account?.status === "signedIn" ? account.user.id : null;
  const agentInvitable = useFwaiBotInvitable(accountId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, which asks the relay and the disk, what the app shows now
  useEffect(() => {
    guides.setConditions({
      account: accountId === null && !signedOut ? "loading" : { id: accountId },
      context: { agentOn, agentInvitable, agentJobs, atAgentWindow },
      clear,
    });
  }, [guides, accountId, signedOut, agentOn, agentInvitable, agentJobs, atAgentWindow, clear]);
  useAtomMount(featureGuideRecheckAtom);

  const showing = useSyncExternalStore(guides.subscribe, guides.getSnapshot);
  if (showing === null) return null;
  return (
    <RenderErrorBoundary
      resetKeys={[showing.guide.id]}
      renderFallback={() => <GiveUp onGiveUp={guides.close} />}
    >
      <ShownGuide key={showing.guide.id} guides={guides} showing={showing} routes={routes} />
    </RenderErrorBoundary>
  );
}

/** Its content broke: the app goes on without it. */
function GiveUp({ onGiveUp }: { readonly onGiveUp: () => void }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the controller, outside React, that the guide is gone
  useEffect(onGiveUp, [onGiveUp]);
  return null;
}

function ShownGuide(props: {
  readonly guides: Guides;
  readonly showing: Showing;
  readonly routes: ReadonlyArray<PhoneRoute>;
}) {
  const { guides, routes } = props;
  const { guide, introduced, shown } = props.showing;
  const content = featureGuideContent(guide.id);
  if ("Tour" in content) {
    const { Tour } = content;
    return (
      <Tour
        shown={shown}
        introduced={introduced}
        routes={routes}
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
  const navigation = useNavigation();
  const { Stage, attempt, note = null } = content;
  const pages = pagesToShow(guide, introduced);
  const [page, setPage] = useState(0);
  const [left, setLeft] = useState<"skipped" | "started" | "done" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closed = useRef(false);
  const [stage, setStage] = useState<StageBox | null>(null);
  const open = shown && left === null;
  const leave = (how: NonNullable<typeof left>) => {
    closed.current = true;
    setLeft((was) => was ?? how);
  };
  const skip = () => leave("skipped");
  const press = async () => {
    if (attempt === undefined) return leave("started");
    guides.pressed(guide.id, true);
    setBusy(true);
    setError(null);
    const outcome = await attempt(navigation, () => !closed.current);
    if (outcome._tag !== "Done") guides.pressed(guide.id, false);
    setBusy(false);
    if (outcome._tag === "Failed") setError(outcome.error);
    else leave("done");
  };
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
        guide={{ ...guide, pages }}
        open={open}
        page={page}
        busy={busy}
        note={note}
        error={error}
        onStage={setStage}
        onPage={setPage}
        onSkip={skip}
        onStart={() => void press()}
      />
      <Stage
        page={page + guide.pages.length - pages.length}
        phase={left !== null ? "leaving" : shown ? "open" : "preparing"}
        started={left === "started"}
        stage={stage}
        onReady={() => void guides.onScreen()}
        onGone={guides.close}
      />
    </View>
  );
}
