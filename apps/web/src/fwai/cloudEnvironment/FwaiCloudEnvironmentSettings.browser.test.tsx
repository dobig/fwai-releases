import {
  createFwaiCloudEnvironmentController,
  type FwaiCloudEnvironmentController,
  hiddenFwaiCloudEnvironmentId,
  makeFwaiCloudEnvironmentApi,
} from "@t3tools/client-runtime/fwai-cloud-environment";
import { approveFwaiDeviceCode } from "@t3tools/client-runtime/fwai-gateway";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "~/index.css";

import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { FwaiCloudEnvironmentSwitch } from "./FwaiCloudEnvironmentSettings";

const CLOUD = "https://cloud.test";
const GATEWAY = "https://gateway.test";
const ENV = "env-cloud-dobig";
const NAME = "dobig 的云端环境";

interface FakeOptions {
  readonly entitled?: boolean;
  readonly routed?: boolean;
  /** Answers to start, in order; a number is an error status with `capacity_full`. */
  readonly starts?: ReadonlyArray<number | "code" | "no-code">;
  /** The control plane reports this stage and never gets further. */
  readonly stuckAt?: string;
}

/** A control plane and a gateway behind one fetch, and a client whose environments are in memory. */
function fakeWorld(options: FakeOptions = {}) {
  const requests: string[] = [];
  const approved: unknown[] = [];
  let state: "none" | "starting" | "running" | "stopped" = "none";
  let bound = false;
  let polls = 0;
  const starts = [...(options.starts ?? ["code"])];
  const saved = new Set<string>();
  const routed = new Set<string>();
  const registered: string[] = [];

  const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push(`${request.method} ${url.origin}${url.pathname}`);
    if (request.headers.get("authorization") !== "Bearer account-token") {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (url.origin === GATEWAY && url.pathname === "/v1/auth/introspect") {
      return Response.json({
        active: true,
        sub: "u1",
        fwai_access: { allowed: true },
        fwai_cloud_environment: options.entitled ?? true,
      });
    }
    if (url.origin === GATEWAY && url.pathname === "/v1/oauth/device/approve") {
      approved.push(await request.json());
      bound = true;
      return new Response(null, { status: 204 });
    }
    if (url.origin === CLOUD && url.pathname === "/v1/cloud-environment") {
      polls += 1;
      if (options.stuckAt !== undefined && state !== "none") {
        return Response.json({ state: "starting", stage: options.stuckAt, bound: false });
      }
      // The container comes up on the second poll after a start.
      if (state === "starting" && polls >= 2) state = "running";
      return Response.json({
        state,
        environmentId: state === "none" ? undefined : ENV,
        displayName: NAME,
        bound,
      });
    }
    if (url.origin === CLOUD && url.pathname === "/v1/cloud-environment/start") {
      const answer = starts.shift() ?? "no-code";
      if (typeof answer === "number") {
        return Response.json({ error: "capacity_full" }, { status: answer });
      }
      state = "starting";
      polls = 0;
      if (answer === "code") {
        bound = false;
        return Response.json({
          state,
          pendingDeviceCode: { userCode: "WXYZ-1234", expiresAt: "2026-12-14T00:00:00Z" },
        });
      }
      return Response.json({ state });
    }
    if (url.origin === CLOUD && url.pathname === "/v1/cloud-environment/stop") {
      state = "stopped";
      // Like serve: start and stop answer with the state, as GET does.
      return Response.json({ state, environmentId: ENV, displayName: NAME, bound });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };

  const httpClient = FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fakeFetch as typeof fetch)),
  );
  const gateway = { gatewayUrl: GATEWAY, clientId: "fwai" };
  const getAccessToken = async () => "account-token";
  const controller: FwaiCloudEnvironmentController = createFwaiCloudEnvironmentController({
    api: makeFwaiCloudEnvironmentApi({ cloudUrl: CLOUD, gateway, httpClient }),
    getAccessToken,
    // The same gateway call the app's own approval makes (fwaiAccount/session.ts).
    approveDeviceCode: (userCode) =>
      approveFwaiDeviceCode({ gateway, getAccessToken, httpClient }, userCode),
    client: {
      isSaved: (id) => saved.has(id),
      discover: async (id) => state === "running" && id === ENV,
      register: async (id, label) => {
        registered.push(`${id}:${label}`);
        saved.add(id);
      },
      isConnected: (id) => saved.has(id),
      enableGatewayRouting: async (id) => {
        if (options.routed === false) return false;
        routed.add(id);
        return true;
      },
      remove: async (id) => {
        saved.delete(id);
      },
    },
    timing: { pollMs: 5 },
  });
  return { controller, requests, approved, saved, routed, registered };
}

async function renderSwitch(
  controller: FwaiCloudEnvironmentController | null,
  options: {
    readonly signedIn?: boolean;
    readonly ownEnvironmentRouting?: boolean | null;
  } = {},
) {
  return render(
    <AppAtomRegistryProvider>
      <FwaiCloudEnvironmentSwitch
        controller={controller}
        signedIn={options.signedIn ?? true}
        ownEnvironmentRouting={
          options.ownEnvironmentRouting === undefined ? true : options.ownEnvironmentRouting
        }
      />
    </AppAtomRegistryProvider>,
  );
}

const toggle = () => page.getByRole("switch", { name: "Connect to cloud environment" });

describe("Connect to cloud environment", () => {
  it("is hidden without a control plane, without an account, or with routing off on its own environment", async () => {
    const world = fakeWorld();
    {
      await using _screen = await renderSwitch(null);
      await expect.element(page.getByText("Cloud environment")).not.toBeInTheDocument();
    }
    {
      await using _screen = await renderSwitch(world.controller, { signedIn: false });
      await expect.element(page.getByText("Cloud environment")).not.toBeInTheDocument();
    }
    {
      await using _screen = await renderSwitch(world.controller, { ownEnvironmentRouting: false });
      await expect.element(page.getByText("Cloud environment")).not.toBeInTheDocument();
    }
    expect(world.requests).toEqual([]);
  });

  it("shows on hosted web, which has no environment of its own", async () => {
    const world = fakeWorld();
    await using _screen = await renderSwitch(world.controller, { ownEnvironmentRouting: null });
    await expect.element(toggle()).toBeEnabled();
    await expect.element(toggle()).not.toBeChecked();
  });

  it("asks for an administrator when the account has no grant", async () => {
    const world = fakeWorld({ entitled: false });
    await using _screen = await renderSwitch(world.controller);
    await expect
      .element(page.getByText("Needs an administrator to turn this on for your account."))
      .toBeVisible();
    await expect.element(toggle()).toBeDisabled();
    expect(world.requests).toEqual([`GET ${GATEWAY}/v1/auth/introspect`]);
  });

  it("turns on: starts, approves with the account, connects and routes; then off and on again", async () => {
    const world = fakeWorld({ starts: ["code", "no-code"] });
    await using _screen = await renderSwitch(world.controller);
    await expect.element(toggle()).toBeEnabled();
    await expect.element(toggle()).not.toBeChecked();

    await userEvent.click(toggle());
    await expect
      .element(page.getByText(`Connected to ${NAME}. Agents there use your fwai plan.`))
      .toBeVisible();
    await expect.element(toggle()).toBeChecked();
    expect(world.approved).toEqual([{ user_code: "WXYZ-1234", approve: true }]);
    expect(world.registered).toEqual([`${ENV}:${NAME}`]);
    expect(world.routed.has(ENV)).toBe(true);

    await userEvent.click(toggle());
    await expect.element(toggle()).not.toBeChecked();
    await expect.element(toggle()).toBeEnabled();
    expect(world.requests).toContain(`POST ${CLOUD}/v1/cloud-environment/stop`);
    expect(world.saved.has(ENV)).toBe(false);
    expect(hiddenFwaiCloudEnvironmentId(world.controller.getState())).toBe(ENV);

    await userEvent.click(toggle());
    await expect
      .element(page.getByText(`Connected to ${NAME}. Agents there use your fwai plan.`))
      .toBeVisible();
    // The same environment comes back, and no second approval is needed.
    expect(world.registered).toEqual([`${ENV}:${NAME}`, `${ENV}:${NAME}`]);
    expect(world.approved).toHaveLength(1);
    expect(hiddenFwaiCloudEnvironmentId(world.controller.getState())).toBeNull();
  });

  it("says what the control plane is doing while it starts", async () => {
    const world = fakeWorld({ starts: ["no-code"], stuckAt: "creating" });
    await using _screen = await renderSwitch(world.controller);
    await expect.element(toggle()).toBeEnabled();
    await userEvent.click(toggle());
    await expect
      .element(page.getByText("Creating your environment… The first start takes a few minutes."))
      .toBeVisible();
    await expect.element(toggle()).toBeDisabled();
    world.controller.reset();
  });

  it("shows a refused start and retries it", async () => {
    const world = fakeWorld({ starts: [503, "code"] });
    await using _screen = await renderSwitch(world.controller);
    await expect.element(toggle()).toBeEnabled();

    await userEvent.click(toggle());
    await expect
      .element(page.getByText("The cloud is full right now. Try again later."))
      .toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Retry" }));
    await expect
      .element(page.getByText(`Connected to ${NAME}. Agents there use your fwai plan.`))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("stays visible while on, so it can be turned off after routing is", async () => {
    const world = fakeWorld();
    await world.controller.setEnabled(true);
    await using _screen = await renderSwitch(world.controller, { ownEnvironmentRouting: false });
    await expect.element(toggle()).toBeChecked();
  });

  it("omits the fwai plan copy when connected without gateway routing", async () => {
    const world = fakeWorld({ routed: false });
    await using _screen = await renderSwitch(world.controller, { ownEnvironmentRouting: null });
    await userEvent.click(toggle());
    await expect.element(page.getByText(`Connected to ${NAME}.`, { exact: true })).toBeVisible();
    expect(world.routed.size).toBe(0);
  });
});
