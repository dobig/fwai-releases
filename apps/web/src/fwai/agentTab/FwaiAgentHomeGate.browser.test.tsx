import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { removeLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { AGENT_HOME_KEY, startFwaiAgentHome } from "./agentHome";
import { AgentHomeGateView, FwaiAgentHomeGate } from "./FwaiAgentHomeGate";

const AGENT = {
  environmentId: EnvironmentId.make("studio"),
  threadId: ThreadId.make("personal-agent-main"),
};

/**
 * The app starting at `launchPath` with the home page switch as given; `leave` is the router
 * reporting a later move.
 */
function setup(launchPath: string, home = true) {
  if (home) setLocalStorageItem(AGENT_HOME_KEY, true, Schema.Boolean);
  else removeLocalStorageItem(AGENT_HOME_KEY);
  let onResolved = (_event: { readonly toLocation: { readonly pathname: string } }) => {};
  startFwaiAgentHome({
    state: { location: { pathname: launchPath } },
    subscribe: (_event: string, listener: typeof onResolved) => {
      onResolved = listener;
      return () => {};
    },
  } as unknown as AnyRouter);
  return {
    leave: (pathname: string) => onResolved({ toLocation: { pathname } }),
    [Symbol.dispose]: () => removeLocalStorageItem(AGENT_HOME_KEY),
  };
}

const view = (agentState: {
  readonly agent: typeof AGENT | null;
  readonly loaded: boolean;
  readonly failed: boolean;
}) => (
  <AgentHomeGateView
    enabled
    account="signedIn"
    agentState={agentState}
    fallback={<p>new draft</p>}
  />
);

describe("Agent as home page", () => {
  it("is off by default: a launch at / starts a draft as before", async () => {
    using _launch = setup("/", false);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiAgentHomeGate fallback={<p>new draft</p>} />
      </AppAtomRegistryProvider>,
      { router: "/" },
    );
    await expect.element(screen.getByText("new draft")).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/");
  });

  it("never waits on a signed-out launch, even when on", async () => {
    using _launch = setup("/");
    await using screen = await render(
      <AppAtomRegistryProvider>
        <FwaiAgentHomeGate fallback={<p>new draft</p>} />
      </AppAtomRegistryProvider>,
      { router: "/" },
    );
    await expect.element(screen.getByText("new draft")).toBeVisible();
  });

  it("keeps a launch that started with it off on Threads after it is turned on", async () => {
    using _launch = setup("/", false);
    setLocalStorageItem(AGENT_HOME_KEY, true, Schema.Boolean);
    await using screen = await render(view({ agent: AGENT, loaded: true, failed: false }), {
      router: "/",
    });
    await expect.element(screen.getByText("new draft")).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/");
  });

  it("opens the agent's window from a launch at / when on", async () => {
    using _launch = setup("/");
    await using screen = await render(view({ agent: AGENT, loaded: true, failed: false }), {
      router: "/",
    });
    await expect
      .poll(() => screen.router?.state.location.pathname)
      .toBe("/studio/personal-agent-main");
    expect(screen.container.textContent).not.toContain("new draft");
  });

  it.each([
    ["off", { agent: null, loaded: true, failed: false }],
    ["unreadable", { agent: null, loaded: false, failed: true }],
  ] as const)("starts in Threads when the agent is %s", async (_label, agentState) => {
    using _launch = setup("/");
    await using screen = await render(view(agentState), { router: "/" });
    await expect.element(screen.getByText("new draft")).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/");
  });

  it("leaves / alone once the launch moved on, so picking Threads stays on Threads", async () => {
    using launch = setup("/");
    launch.leave("/studio/personal-agent-main");
    await using screen = await render(view({ agent: AGENT, loaded: true, failed: false }), {
      router: "/",
    });
    await expect.element(screen.getByText("new draft")).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/");
  });
});
