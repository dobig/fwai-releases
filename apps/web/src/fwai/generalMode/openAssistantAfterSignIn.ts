// fwai: a new sign-in shows the new-chat page while its assistant is still being set up. Once this
// window has turned it on, the page gives way to it, unless the user began anything there
// (dobig/fwai_code#849).
import type { ScopedThreadRef } from "@t3tools/contracts";
import { type AnyRouter, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { waitForThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { isOpening } from "./assistantHome";
import { forgetSignedInHere, isSignedInHere } from "./generalModeSignIn";
import { readProfessionalMode } from "./professionalMode";

/** After this, a window still on the page was left there; what turned on since is no news. */
const SET_UP_TIME_MS = 2 * 60_000;

const CONTROLS =
  'a, button, input, textarea, select, summary, label, [contenteditable="true"], [role="button"], [role="option"], [role^="menuitem"], [role="combobox"], [role="textbox"]';
const DIALOGS = '[role="dialog"], [role="alertdialog"], [role="menu"]';
/** A notice is a dialog to assistive technology, but the user opened nothing. */
const NOTICES = '[data-slot^="toast-viewport"]';
const MODIFIERS: ReadonlySet<string> = new Set(["Alt", "AltGraph", "Control", "Meta", "Shift"]);

/** Whether an event means the user began something, not that they came back to the window. */
function beginsSomething(event: Event): boolean {
  if (event instanceof KeyboardEvent) return !MODIFIERS.has(event.key);
  if (event.type !== "pointerdown") return true;
  return event.target instanceof Element && event.target.closest(CONTROLS) !== null;
}

const BEGINNINGS = [
  "input",
  "keydown",
  "pointerdown",
  "contextmenu",
  "compositionstart",
  "paste",
  "drop",
];

const hasOpenDialog = () =>
  Array.from(document.querySelectorAll(DIALOGS)).some(
    (dialog) =>
      dialog.closest(NOTICES) === null && dialog.checkVisibility({ visibilityProperty: true }),
  );

const draftIdOf = (pathname: string) => /^\/draft\/([^/]+)\/?$/.exec(pathname)?.[1];

/**
 * Follows the new-chat page from `/`, and the draft it turns into, until the user begins something
 * or leaves it. `isUntouched` answers for now; once false it stays false. The Welcome page comes
 * before it, so going there first is not leaving.
 */
function watchNewChatPage(router: AnyRouter, onTouched: () => void) {
  let draftId: string | undefined;
  let touched = false;
  let stop = () => {};
  const touch = () => {
    if (touched) return;
    touched = true;
    stop();
    onTouched();
  };
  const visit = (pathname: string) => {
    if (draftId === undefined && isOpening(pathname)) return;
    const next = draftIdOf(pathname);
    if (next === undefined || (draftId !== undefined && next !== draftId)) return touch();
    draftId = next;
  };
  const onEvent = (event: Event) => {
    const { pathname } = router.state.location;
    const beforePage = draftId === undefined && pathname !== "/" && isOpening(pathname);
    if (!beforePage && beginsSomething(event)) touch();
  };
  const unsubscribe = router.subscribe("onBeforeNavigate", (event) =>
    visit(event.toLocation.pathname),
  );
  for (const name of BEGINNINGS) window.addEventListener(name, onEvent, { capture: true });
  stop = () => {
    unsubscribe();
    for (const name of BEGINNINGS) window.removeEventListener(name, onEvent, { capture: true });
  };
  // Where the router is heading: the page may be on its way to its draft already.
  visit(router.latestLocation.pathname);
  return {
    isUntouched: () => {
      if (touched) return false;
      const { pathname } = router.state.location;
      visit(pathname);
      if (draftId === undefined && pathname !== "/") touch();
      // A desktop capture adds an attachment without any event here.
      const { getComposerDraft } = useComposerDraftStore.getState();
      const draft = draftId === undefined ? null : getComposerDraft(DraftId.make(draftId));
      if (hasOpenDialog() || composerDraftHasUserContent(draft)) touch();
      return !touched;
    },
    stop: () => {
      touched = true;
      stop();
    },
  };
}

/**
 * Waits on the page a new sign-in opened, null on any other. `open` puts the assistant this window
 * turned on in its place while it is untouched. Only the page load that signed in does so: a
 * restart with the set-up still pending is an ordinary launch.
 */
export function awaitAssistant(
  router: AnyRouter,
  accountId: string | null,
  threadKnown: (thread: ScopedThreadRef) => Promise<boolean> = waitForThreadShell,
) {
  if (accountId === null || !isSignedInHere(accountId)) return null;
  let opening = false;
  const timer = setTimeout(() => end(), SET_UP_TIME_MS);
  const over = () => {
    clearTimeout(timer);
    // Another account may have signed in while the thread was awaited.
    if (isSignedInHere(accountId)) forgetSignedInHere();
  };
  const page = watchNewChatPage(router, over);
  const end = () => {
    over();
    page.stop();
  };
  const mayOpen = () => page.isUntouched() && !readProfessionalMode();
  return {
    open: async (thread: ScopedThreadRef) => {
      if (opening) return;
      opening = true;
      // The page of a thread this client does not know yet goes back to `/`.
      const opens = mayOpen() && (await threadKnown(thread)) && mayOpen();
      end();
      if (!opens) return;
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(thread),
        replace: true,
      });
    },
    stop: () => {
      clearTimeout(timer);
      page.stop();
    },
  };
}

export function useOpenAssistantAfterSignIn(
  accountId: string | null,
): (thread: ScopedThreadRef) => void {
  const router = useRouter();
  const awaiting = useRef<ReturnType<typeof awaitAssistant>>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for what the user does on the page a new sign-in opened
  useEffect(() => {
    awaiting.current = awaitAssistant(router, accountId);
    return () => {
      awaiting.current?.stop();
      awaiting.current = null;
    };
  }, [accountId, router]);

  return (thread) => void awaiting.current?.open(thread);
}
