// The tour in the real app, over fwai Bot's real window and workbench; only the socket is fake.
import { createMemoryHistory } from "@tanstack/react-router";
import { createFeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import {
  type FeatureGuideMarks,
  NO_FEATURE_GUIDE_MARKS,
} from "@t3tools/client-runtime/fwai/guides/featureGuideMarks";
import { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import { type FwaiJobAsk, type FwaiJobAsks, ThreadId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// Loaded here, for its first transform is longer than a test may take.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { startWorkspaceFocus } from "~/lib/workspaceFocus";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  fakePushes,
  installFakeEnvironment,
  publishThread,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render, stubGlobal } from "../../../test/render";
import { loadFeatureGuideContent } from "./featureGuideContent";
import type { FeatureGuides } from "./FeatureGuideHost";

// The socket is the only fake layer, as in ChatView.browser.test.tsx.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- a scenario has no account and no relay, without which no guide shows
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

type Guides = Parameters<typeof FeatureGuides>[0]["guides"];
const account = vi.hoisted(() => ({ guides: null as unknown }));
// Everything but the account and its Bot, which need a relay.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the same; only what the host is told of the account is made up
vi.mock(import("./FeatureGuideHost"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useAgentWindowHere, useAgentWindowNews } = await import("./agentWindowHere");
  return {
    ...actual,
    FeatureGuideHost: () => {
      const here = useAgentWindowHere();
      const { asks, loaded } = useAgentWindowNews(here);
      return (
        <actual.FeatureGuides
          guides={account.guides as Guides}
          account="alice"
          agentOn
          agentInvitable={false}
          agentJobs="on"
          atAgentWindow={here !== null && loaded && !asks}
          clear
        />
      );
    },
  };
});

const BOT = "personal-agent-3f1c2b7a-9d40-4e1c-8a55-ac3e00001095";
const OTHER = "ordinary-thread";
const REAL_JOB = "Fix the checkout";
const NO_COUNTS = {
  waiting_for_user: 0,
  error: 0,
  done: 0,
  external: 0,
  parked: 0,
  dropped: 0,
  unread: 0,
};

// The app keeps its connection from one test to the next, and with it this list.
const asks = fakePushes<FwaiJobAsks>();

/** The app at a thread, with one real job, for somebody who saw these guides before. */
async function openApp(seen: ReadonlyArray<string>, at = BOT, invited = false) {
  await page.viewport(1400, 900);
  const stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([threadWithHistory(BOT, 1), threadWithHistory(OTHER, 1)], {
      capabilities: { botJobs: true, botJobAsks: true },
    }),
  );
  // Without a figure to draw: this browser has no GPU.
  const { matchMedia } = window;
  stack.use(
    stubGlobal("matchMedia", (query: string) =>
      query.includes("prefers-reduced-motion") ? matchMedia("all") : matchMedia.call(window, query),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.jobsSubscribe, () =>
      Stream.concat(
        Stream.make({
          type: "snapshot",
          jobs: [
            {
              id: "J3",
              version: 1,
              name: REAL_JOB,
              chain: null,
              state: "running",
              reason: null,
              stateSince: 0,
              checkedAt: 0,
              lastActiveAt: 0,
              waitingSince: null,
              openQuestions: 0,
              runningCount: 1,
              unmetConditions: 0,
              owner: null,
            },
          ],
          counts: { ...NO_COUNTS, running: 1, total: 1 },
          older: null,
        }),
        Stream.never,
      ),
    ),
  );
  const ask = (list: ReadonlyArray<FwaiJobAsk>) => asks.push({ asks: list });
  ask([]);
  stack.use(answerRpc(WS_METHODS.jobsAsks, () => asks.stream));
  /** What the workbench would ask for or change of a real job or schedule. */
  const asked: Array<string> = [];
  for (const method of [
    WS_METHODS.jobsApply,
    WS_METHODS.jobsGet,
    WS_METHODS.jobsOlder,
    WS_METHODS.scheduledTasksUpsert,
    WS_METHODS.scheduledTasksSetEnabled,
    WS_METHODS.scheduledTasksDelete,
    WS_METHODS.scheduledTasksRunNow,
  ]) {
    stack.use(
      answerRpc(method, () => {
        asked.push(method);
        return Effect.never;
      }),
    );
  }
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  let marks: FeatureGuideMarks = NO_FEATURE_GUIDE_MARKS;
  const relay: Array<FeatureGuideSeen> = seen.map((guideId) => ({ guideId, end: "phone" }));
  const guides = createFeatureGuideController({
    guides: FEATURE_GUIDES,
    end: "computer",
    store: {
      read: async () => marks,
      update: async (change) => {
        const next = change(marks);
        if (next !== null) marks = next;
        return next !== null;
      },
    },
    relay: {
      list: async () => relay,
      mark: async (_account, mark) => {
        relay.push(mark);
        return true;
      },
    },
    prepare: ({ id }) => loadFeatureGuideContent(id),
  });
  if (invited) guides.pressed("fwai-bot-invite", true);
  account.guides = guides;
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${at}`] }));
  await router.load();
  stack.defer(() => {
    useRightPanelStore.setState(useRightPanelStore.getInitialState(), true);
  });
  stack.defer(startWorkspaceFocus(router));
  const container = document.createElement("div");
  container.style.height = "100vh";
  stack.use(await render(<AppRoot router={router} />, { router: false, container }));
  return {
    ask,
    asked,
    guides,
    router,
    seen: () => relay.map(({ guideId }) => guideId),
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const bubble = page.getByRole("dialog").filter({ has: page.getByText(/^\d \/ \d$/u) });
const next = page.getByRole("button", { name: "Next", exact: true });
const at = (title: string) => expect.element(bubble).toHaveAccessibleName(title);
const example = page.getByText("Weekend sale poster");
const MEET = "Meet fwai Bot";
const CHAT = "Main window";
const WORKBENCH = "Workbench";
const ALL = "Click > to see all jobs";
const JOB = "Click a job to see details";
const DETAILS = "Job details";

it("somebody new is taken through all of it, pressing along, and gets their own workbench back", async () => {
  await using app = await openApp([]);
  await at(MEET);
  await expect.element(page.getByText("1 / 6")).toBeVisible();
  // Made up, in place of the user's own.
  await expect.element(example.first()).toBeVisible();
  await expect.element(page.getByText(REAL_JOB)).not.toBeInTheDocument();
  await next.click();
  await at(CHAT);
  await next.click();
  await at(WORKBENCH);
  await next.click();
  await at(ALL);
  // Only the press goes on: there is no other way, and elsewhere a press does nothing.
  await expect.element(next).not.toBeInTheDocument();
  await userEvent.click(example.first(), { force: true });
  await at(ALL);
  await page.getByRole("button", { name: "Show all jobs" }).click();
  await at(JOB);
  await expect.element(next).not.toBeInTheDocument();
  await userEvent.click(
    document.querySelector('[data-bot-jobs-panel] [data-job-row="J03"] button')!,
  );
  await at(DETAILS);
  await expect.element(page.getByText("6 / 6")).toBeVisible();
  await expect.element(page.getByText("List the regulars")).toBeVisible();
  // Answering it works, and goes nowhere.
  await page.getByText("All regulars").click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: "Get started" }).click();

  await expect.element(bubble).not.toBeInTheDocument();
  await expect.element(page.getByText(REAL_JOB)).toBeVisible();
  await expect.element(example).not.toBeInTheDocument();
  await expect.element(page.getByText("List the regulars")).not.toBeInTheDocument();
  expect(document.querySelector("[data-bot-jobs-panel]")).toBeNull();
  await expect.element(page.getByTestId("composer-editor")).toHaveFocus();
  expect(app.asked).toEqual([]);
  // That the user is in the window is all the server heard.
  expect(dispatchedCommands().filter(({ type }) => type !== "thread.visit")).toEqual([]);
  expect(JSON.stringify({ ...localStorage })).not.toContain("Weekend sale poster");
  expect(app.seen()).toEqual(["fwai-bot", "fwai-bot-jobs"]);
  await app.guides.check();
  expect(app.guides.getSnapshot()).toBeNull();
});

it("whoever met fwai Bot starts in its window; by keyboard, Escape leaves", async () => {
  await using app = await openApp(["fwai-bot"]);
  await at(CHAT);
  await expect.element(page.getByText("1 / 5")).toBeVisible();
  await expect.element(next).toHaveFocus();
  for (const title of [WORKBENCH, ALL]) {
    await userEvent.keyboard("{Enter}");
    await at(title);
  }
  // Tab goes to what is to be pressed, and reaches nothing else of the app.
  const all = page.getByRole("button", { name: "Show all jobs" });
  await expect.element(bubble).toHaveFocus();
  await userEvent.tab();
  await expect.element(all).toHaveFocus();
  await userEvent.tab();
  await expect.element(page.getByRole("button", { name: "Skip", exact: true })).toHaveFocus();
  await userEvent.tab();
  await expect.element(all).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await at(JOB);
  await userEvent.tab();
  await userEvent.keyboard("{Enter}");
  await at(DETAILS);
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(page.getByText(REAL_JOB)).toBeVisible();
  expect(app.seen()).toEqual(["fwai-bot", "fwai-bot-jobs"]);
  expect(app.asked).toEqual([]);
});

it("whoever just turned fwai Bot on from its invite starts in its window too", async () => {
  await using app = await openApp([], BOT, true);
  await at(CHAT);
  await expect.element(page.getByText("1 / 5")).toBeVisible();
  expect(app.seen()).toEqual(["fwai-bot", "fwai-bot-jobs"]);
});

it("waits for fwai Bot's window, and ends when the user leaves it", async () => {
  await using app = await openApp([], OTHER);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await app.guides.check();
  expect(app.guides.getSnapshot()).toBeNull();
  expect(app.seen()).toEqual([]);
  await app.router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: BOT },
  });
  await at(MEET);
  await app.router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: OTHER },
  });
  await expect.element(bubble).not.toBeInTheDocument();
  expect(app.guides.getSnapshot()).toBeNull();
});

it("makes way for what really comes up, and goes on when the user is done", async () => {
  await using app = await openApp(["fwai-bot"]);
  await at(CHAT);
  await next.click();
  await at(WORKBENCH);
  const goOn = page.getByRole("button", { name: "Continue tour" });

  publishThread(threadWithHistory(BOT, 2));
  await expect.element(goOn).toBeVisible();
  await expect.element(bubble).not.toBeInTheDocument();
  await expect.element(page.getByText(REAL_JOB)).toBeVisible();
  await goOn.click();
  await at(WORKBENCH);
  await expect.element(example).toBeVisible();

  app.ask([
    {
      id: "ask-1",
      threadId: ThreadId.make("a-task"),
      title: "Send the mail",
      above: [ThreadId.make(BOT)],
      since: 0,
      what: { kind: "question" },
    },
  ]);
  await expect.element(goOn).toBeDisabled();
  await expect.element(example).not.toBeInTheDocument();
  app.ask([]);
  await expect.element(goOn).toBeEnabled();
  await page.getByRole("region", { name: "Tour" }).getByRole("button", { name: "Close" }).click();
  await expect.element(goOn).not.toBeInTheDocument();
  expect(app.guides.getSnapshot()).toBeNull();
});
