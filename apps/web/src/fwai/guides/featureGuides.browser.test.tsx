// The guide on web and desktop: real IndexedDB, a real dialog; the relay is in memory.
import { createFeatureGuideController } from "@t3tools/client-runtime/fwai/guides/featureGuideController";
import { FEATURE_GUIDES } from "@t3tools/client-runtime/fwai/guides/featureGuides";
import type { FeatureGuideSeen } from "@t3tools/contracts/fwai/relayApi";
import type { TurnOnFwaiBotPorts } from "@t3tools/client-runtime/fwai/guides/turnOnFwaiBot";
import { EnvironmentId, type PersonalAgentState, type ServerProvider } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";

import { render, stubGlobal } from "../../../test/render";
import { useAgentFigureGuided } from "../agentFigure/agentFigureGuided";
import { loadFeatureGuideContent } from "./featureGuideContent";
import { FeatureGuides } from "./FeatureGuideHost";
import { featureGuideStore } from "./featureGuideStore";
import { loadFwaiBotInviteContent } from "./fwaiBotInviteContent";
import { hasOpenDialog, noOpenDialog } from "./openDialogs";

type RelayMode = "up" | "down" | "old" | "empty";
function makeRelay() {
  const seen: Array<FeatureGuideSeen> = [];
  const relay = {
    mode: "up" as RelayMode,
    seen,
    list: async () =>
      relay.mode === "down"
        ? ("unreachable" as const)
        : relay.mode === "old"
          ? ("unsupported" as const)
          : relay.mode === "empty"
            ? []
            : seen,
    mark: async (_account: string, mark: FeatureGuideSeen) => {
      if (relay.mode === "down" || relay.mode === "old") return false;
      // Kept once, as the relay does: two windows may both send a mark.
      if (!seen.some(({ guideId, end }) => guideId === mark.guideId && end === mark.end)) {
        seen.push(mark);
      }
      return true;
    },
  };
  return relay;
}

function FigureOverApp() {
  return useAgentFigureGuided() === "away" ? null : <output>figure over the app</output>;
}

/** One run of the app: everything in memory is new, the disk is the browser's. */
async function openApp(
  relay = makeRelay(),
  options: {
    readonly agentOn?: boolean;
    readonly agentInvitable?: boolean;
    readonly loaders?: Parameters<typeof loadFeatureGuideContent>[1];
  } = {},
) {
  const guides = createFeatureGuideController({
    guides: FEATURE_GUIDES,
    end: "computer",
    store: featureGuideStore,
    relay,
    prepare: ({ id }) => loadFeatureGuideContent(id, options.loaders),
    cover: { present: hasOpenDialog, gone: noOpenDialog },
  });
  const app = (agentOn: boolean) => (
    <>
      <button type="button">Composer</button>
      <FigureOverApp />
      <FeatureGuides
        guides={guides}
        account="alice"
        agentOn={agentOn}
        agentInvitable={!agentOn && options.agentInvitable === true}
        agentJobs="off"
        atAgentWindow={false}
        clear
      />
    </>
  );
  const screen = await render(app(options.agentOn ?? true));
  return {
    ...screen,
    router: screen.router!,
    guides,
    setAgent: (on: boolean) => screen.rerender(app(on)),
  };
}

const dialog = page.getByRole("dialog");
/** Longer than a guide takes to be looked up, loaded and shown. */
const looked = async (app: Awaited<ReturnType<typeof openApp>>) => {
  await app.guides.check();
  await expect.element(dialog).not.toBeInTheDocument();
};

/**
 * A browser that never ran fwai and whose user wants less motion: the guide then needs no GPU, which
 * this browser lacks.
 */
async function freshBrowser(): Promise<Disposable> {
  await new Promise<void>((resolve, reject) => {
    const deleting = indexedDB.deleteDatabase("fwai-feature-guides");
    deleting.onsuccess = () => resolve();
    deleting.onerror = () => reject(deleting.error);
  });
  const { matchMedia } = window;
  return stubGlobal("matchMedia", (query: string) =>
    query.includes("prefers-reduced-motion") ? matchMedia("all") : matchMedia.call(window, query),
  );
}

describe("shows only the first time (web)", () => {
  it.each(["up", "down", "old", "empty"] as const)(
    "not again after the app was torn down with nothing pressed, the relay %s",
    async (mode) => {
      using _browser = await freshBrowser();
      const relay = makeRelay();
      {
        await using _app = await openApp(relay);
        await expect.element(dialog).toBeVisible();
      }
      relay.mode = mode;
      await using app = await openApp(relay);
      await looked(app);
    },
  );

  it("not again after fwai Bot was turned off and on", async () => {
    using _browser = await freshBrowser();
    await using app = await openApp();
    await expect.element(dialog).toBeVisible();
    await page.getByRole("button", { name: "Skip" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await app.setAgent(false);
    await app.setAgent(true);
    await looked(app);
  });

  it("in one of two windows", async () => {
    using _browser = await freshBrowser();
    const relay = makeRelay();
    await using _one = await openApp(relay);
    await using _two = await openApp(relay);
    await expect.element(dialog.first()).toBeVisible();
    await Promise.all([_one.guides.check(), _two.guides.check()]);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    await expect.poll(() => relay.seen).toEqual([{ guideId: "fwai-bot", end: "computer" }]);
  });
});

it("is a dialog to use by keyboard: focus inside, Escape skips, focus back where it was", async () => {
  using _browser = await freshBrowser();
  await using app = await openApp(makeRelay(), { agentOn: false });
  const composer = app.getByRole("button", { name: "Composer" });
  (composer.element() as HTMLElement).focus();
  await app.setAgent(true);
  await expect.element(dialog).toHaveAccessibleName("Meet fwai Bot");
  await expect.element(page.getByRole("button", { name: "Next" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toHaveAccessibleName("Move or hide fwai Bot");
  await expect.element(dialog).toHaveAccessibleDescription(/Right-click/u);
  // Outside the dialog a click does nothing.
  await userEvent.click(document.body, { position: { x: 4, y: 4 }, force: true });
  await expect.element(dialog).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(composer).toHaveFocus();
});

it("waits while another dialog is open, and is not marked meanwhile", async () => {
  using _browser = await freshBrowser();
  const other = document.createElement("div");
  other.setAttribute("role", "dialog");
  other.textContent = "Something else";
  document.body.append(other);
  const relay = makeRelay();
  await using app = await openApp(relay);
  await expect.poll(() => app.guides.getSnapshot()).toBeNull();
  expect(relay.seen).toEqual([]);
  other.remove();
  await expect.element(dialog).toHaveAccessibleName("Meet fwai Bot");
});

it("takes the figure over the app away while it shows, and gives it back", async () => {
  using _browser = await freshBrowser();
  await using app = await openApp();
  const figure = app.getByText("figure over the app");
  await expect.element(dialog).toBeVisible();
  await expect.element(figure).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Skip" }).click();
  await expect.element(figure).toBeInTheDocument();
  expect(document.querySelector("[data-fwai-guide-figure]")).toBeNull();
});

describe("the invite to turn fwai Bot on", () => {
  const INVITE = "Meet fwai Bot";
  const button = page.getByRole("button", { name: "Turn on" });
  const LAPTOP = EnvironmentId.make("laptop");
  const state = (enabled: boolean) =>
    AsyncResult.success({
      enabled,
      relayLinked: true,
      providerInstanceId: null,
      modelSelection: null,
    } as PersonalAgentState);
  const claude = {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    enabled: true,
    installed: true,
    models: [{ slug: "usual" }],
  } as unknown as ServerProvider;
  /** The app with one computer that can run it; `enable` is that computer's answer. */
  const openInvite = async (change: Partial<TurnOnFwaiBotPorts> = {}) => {
    const content = await loadFwaiBotInviteContent({
      signedIn: () => true,
      computers: () => [{ environmentId: LAPTOP, connected: true, denied: false }],
      here: () => LAPTOP,
      providers: () => [claude],
      refresh: async () => {},
      isOn: () => false,
      getState: async () => state(false),
      enable: async () => state(true),
      ...change,
    });
    return openApp(makeRelay(), {
      agentOn: false,
      agentInvitable: true,
      loaders: { "fwai-bot-invite": async () => content },
    });
  };

  it("turns on, and fwai Bot's own guide follows without saying again who it is", async () => {
    using _browser = await freshBrowser();
    let turnedOn = async () => {};
    await using app = await openInvite({
      enable: async () => {
        await turnedOn();
        return state(true);
      },
    });
    turnedOn = () => app.setAgent(true);
    await expect.element(dialog).toHaveAccessibleName(INVITE);
    await button.click();
    await expect.element(dialog).toHaveAccessibleName("Move or hide fwai Bot");
    // The picture is that page's too, and there is no page to go back to.
    await expect
      .poll(() => document.querySelector('[data-fwai-bot-scene] [data-part="menu"][data-on]'))
      .not.toBeNull();
    await expect.element(page.getByRole("button", { name: "Back" })).not.toBeInTheDocument();
    await expect.element(page.getByRole("button", { name: "Start chatting" })).toBeVisible();
  });

  it("says that Codex can read any file, before it is turned on", async () => {
    using _browser = await freshBrowser();
    const codex = { ...claude, instanceId: "codex", driver: "codex" } as unknown as ServerProvider;
    await using _app = await openInvite({ providers: () => [codex] });
    await expect
      .element(
        dialog.getByText("On Codex, a colleague's request can read any file your account can."),
      )
      .toBeVisible();
  });

  it("stays with the reason when it failed, and can be left for good", async () => {
    using _browser = await freshBrowser();
    await using app = await openInvite({
      enable: async () =>
        AsyncResult.failure(Cause.fail(new Error("No answer from fwai Connect."))),
    });
    await button.click();
    await expect.element(page.getByRole("alert")).toHaveTextContent("No answer from fwai Connect.");
    await page.getByRole("button", { name: "Maybe later" }).click();
    await looked(app);
  });

  it("leads to what has to be set up first", async () => {
    using _browser = await freshBrowser();
    await using app = await openInvite({ providers: () => [] });
    await button.click();
    await expect.poll(() => app.router.state.location.pathname).toBe("/settings/providers");
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it("can be closed while it is turning on", async () => {
    using _browser = await freshBrowser();
    const answer = Promise.withResolvers<ReturnType<typeof state>>();
    await using app = await openInvite({ enable: () => answer.promise });
    await button.click();
    await expect.element(button).toHaveAttribute("aria-busy", "true");
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog).not.toBeInTheDocument();
    answer.resolve(state(false));
    await looked(app);
  });
});
