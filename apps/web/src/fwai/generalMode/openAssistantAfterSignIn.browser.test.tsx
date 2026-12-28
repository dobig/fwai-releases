import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { AnyRouter } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { fakeTimers, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "../../hooks/useSettings";
import { clearNewSignIn, recordNewSignIn } from "./generalModeSignIn";
import { awaitAssistant } from "./openAssistantAfterSignIn";

const ASSISTANT = {
  environmentId: EnvironmentId.make("own"),
  threadId: ThreadId.make("assistant"),
};
const DRAFT = DraftId.make("draft-1");
const setProfessional = (fwaiProfessionalMode: boolean) =>
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fwaiProfessionalMode });

const PAGE = (
  <>
    <p>What can I help you with?</p>
    <textarea aria-label="Message" />
    <button type="button">Model</button>
  </>
);

/** The app at `path`, in general mode, after a sign-in in this window unless `signedIn` is off. */
async function openApp({
  path = "/",
  signedIn = true,
  during = async (_router: AnyRouter) => {},
} = {}) {
  setProfessional(false);
  if (signedIn) recordNewSignIn("ada");
  const screen = await render(PAGE, { router: path });
  const router = screen.router!;
  const going = during(router);
  const arrival = Promise.withResolvers<boolean>();
  const awaiting = awaitAssistant(router, "ada", () => arrival.promise);
  await going;
  return {
    screen,
    router,
    path: () => router.state.location.pathname,
    goTo: (to: string) => router.navigate({ to, replace: true }),
    turnOn: async () => awaiting?.open(ASSISTANT),
    arrive: (known = true) => arrival.resolve(known),
    async [Symbol.asyncDispose]() {
      awaiting?.stop();
      clearNewSignIn();
      useComposerDraftStore.getState().setPrompt(DRAFT, "");
      __resetClientSettingsPersistenceForTests();
      await screen[Symbol.asyncDispose]();
    },
  };
}
type App = Awaited<ReturnType<typeof openApp>>;

it.each(["/", "/draft/draft-1"])("opens the assistant once from an untouched %s", async (path) => {
  await using app = await openApp();
  if (path !== "/") await app.goTo(path);
  // Coming back to the window is not beginning anything.
  await userEvent.keyboard("{Meta}");
  await app.screen.getByText("What can I help you with?").click();
  const entries = app.router.history.length;
  app.arrive();
  await app.turnOn();
  expect(app.path()).toBe("/own/assistant");
  expect(app.router.history.length).toBe(entries);

  await app.goTo("/");
  await app.turnOn();
  expect(app.path()).toBe("/");
  expect(awaitAssistant(app.router, "ada")).toBeNull();
});

it("opens it after the Welcome page", async () => {
  await using app = await openApp();
  await app.goTo("/welcome");
  await app.screen.getByRole("button", { name: "Model" }).click();
  await app.goTo("/");
  app.arrive();
  await app.turnOn();
  expect(app.path()).toBe("/own/assistant");
});

function openDialog() {
  const dialog = Object.assign(document.createElement("div"), { textContent: "Dialog" });
  dialog.setAttribute("role", "dialog");
  document.body.append(dialog);
  return () => dialog.remove();
}

it.each<[string, (app: App) => unknown]>([
  ["typed", ({ screen }) => screen.getByLabelText("Message").fill("a")],
  ["clicked a control", ({ screen }) => screen.getByRole("button", { name: "Model" }).click()],
  ["pressed a key", () => userEvent.keyboard("j")],
  ["began a composition", () => window.dispatchEvent(new CompositionEvent("compositionstart"))],
  ["dropped a file", () => window.dispatchEvent(new DragEvent("drop"))],
  ["got a capture attached", () => useComposerDraftStore.getState().setPrompt(DRAFT, "a")],
  ["has a dialog open", openDialog],
  ["switched to professional mode", () => setProfessional(true)],
  [
    "opened another page and came back",
    async ({ goTo }) => {
      await goTo("/settings/general");
      await goTo("/draft/draft-1");
    },
  ],
])("stays when the user %s, before or while the thread arrives", async (_label, act) => {
  for (const when of ["before", "while"] as const) {
    await using app = await openApp();
    await app.goTo("/draft/draft-1");
    const early = when === "while" ? app.turnOn() : null;
    const undo = await act(app);
    const opened = early ?? app.turnOn();
    app.arrive();
    await opened;
    expect(app.path()).toBe("/draft/draft-1");
    if (typeof undo === "function") undo();
  }
});

it.each([
  ["on an ordinary launch", { signedIn: false }],
  ["on a page opened by its link", { path: "/settings/general" }],
])("stays %s", async (_label, options) => {
  await using app = await openApp(options);
  const before = app.path();
  app.arrive();
  await app.turnOn();
  expect(app.path()).toBe(before);
});

it("stays in a window left on the page long before", async () => {
  await using app = await openApp({ signedIn: false });
  using _timers = fakeTimers();
  recordNewSignIn("ada");
  const awaiting = awaitAssistant(app.router, "ada", async () => true);
  vi.advanceTimersByTime(3 * 60_000);
  await awaiting?.open(ASSISTANT);
  awaiting?.stop();
  expect(app.path()).toBe("/");
});

it("stays when the assistant's thread never arrives", async () => {
  await using app = await openApp();
  app.arrive(false);
  await app.turnOn();
  expect(app.path()).toBe("/");
});

it("knows a draft the page was already heading for, or that a sign-in happened on", async () => {
  const draft: string = "/draft/draft-1";
  const toDraft = async (router: AnyRouter) => router.navigate({ to: draft, replace: true });
  for (const options of [{ during: toDraft }, { path: "/draft/draft-1" }]) {
    for (const leaves of [false, true]) {
      await using app = await openApp(options);
      if (leaves) await app.goTo("/draft/draft-2");
      app.arrive();
      await app.turnOn();
      expect(app.path()).toBe(leaves ? "/draft/draft-2" : "/own/assistant");
    }
  }
});

it("stops listening once the user begins something, and once it opened", async () => {
  for (const begins of [true, false]) {
    const removed = vi.spyOn(window, "removeEventListener");
    await using app = await openApp({ signedIn: false });
    using _timers = fakeTimers();
    recordNewSignIn("ada");
    const awaiting = awaitAssistant(app.router, "ada", async () => true);
    removed.mockClear();
    if (begins) window.dispatchEvent(new CompositionEvent("compositionstart"));
    else await awaiting?.open(ASSISTANT);
    expect(removed.mock.calls.map(([name]) => name)).toContain("pointerdown");
    expect(vi.getTimerCount()).toBe(0);
    awaiting?.stop();
    removed.mockRestore();
  }
});
