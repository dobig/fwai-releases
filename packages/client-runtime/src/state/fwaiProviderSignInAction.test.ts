import type { ProviderAuthState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type FwaiProviderSignInClient,
  runFwaiProviderSignInClientAction,
} from "./fwaiProviderSignInAction.ts";

const waiting = (patch: Partial<ProviderAuthState>): ProviderAuthState =>
  ({
    instanceId: "codex",
    phase: "waiting",
    flowId: "flow-1",
    authorizationUrl: "https://auth.acme.test/start",
    expiresAt: null,
    message: null,
    ...patch,
  }) as ProviderAuthState;

/** A client whose sign-in starts at `starting` and shows `shown` once it settles. */
const fakeClient = (shown: ProviderAuthState, patch: Partial<FwaiProviderSignInClient> = {}) => {
  const calls: Array<readonly [string, unknown]> = [];
  const client: FwaiProviderSignInClient = {
    start: async (input) => {
      calls.push(["start", input]);
      return { ...shown, phase: "starting", authorizationUrl: null, interaction: null };
    },
    settled: async (flowId) => {
      calls.push(["settled", flowId]);
      return shown;
    },
    respond: async (input) => void calls.push(["respond", input.response]),
    complete: async (input) => void calls.push(["complete", input.callbackUrl]),
    open: async (url) => {
      calls.push(["open", url]);
      return false;
    },
    ...patch,
  };
  return { client, calls };
};

describe("runFwaiProviderSignInClientAction", () => {
  it("starts it as Settings would, and says the user opens the page where the client cannot", async () => {
    const { client, calls } = fakeClient(waiting({}), { callbackMode: "server" });
    const answer = await runFwaiProviderSignInClientAction(client, {
      instanceId: "claude",
      methodId: "api",
    });
    expect(calls).toEqual([
      ["start", { instanceId: "claude", methodId: "api", callbackMode: "server" }],
      ["settled", "flow-1"],
      ["open", "https://auth.acme.test/start"],
    ]);
    expect(answer.outcome).toMatchObject({
      type: "ok",
      result: { opened: false, flow: { phase: "waiting", flowId: "flow-1" } },
    });
  });

  it("accepts the provider's prompt before opening its page, as the Open button does", async () => {
    const { client, calls } = fakeClient(
      waiting({
        interaction: {
          type: "browser",
          id: "consent",
          url: "https://auth.acme.test/consent",
          requiresConsent: true,
        },
      }),
      { open: async () => true },
    );
    const answer = await runFwaiProviderSignInClientAction(client, { instanceId: "claude" });
    expect(calls.slice(2)).toEqual([["respond", { type: "browser", action: "accept" }]]);
    expect(answer.outcome).toMatchObject({ result: { opened: true } });
  });

  it("leaves the prompt unanswered where the client cannot open the page itself", async () => {
    const { client, calls } = fakeClient(
      waiting({
        interaction: {
          type: "browser",
          id: "consent",
          url: "https://auth.acme.test/consent",
          requiresConsent: true,
        },
      }),
    );
    const { open: _open, ...browser } = client;
    const answer = await runFwaiProviderSignInClientAction(browser, { instanceId: "claude" });
    expect(calls.map(([name]) => name)).toEqual(["start", "settled"]);
    expect(answer.outcome).toMatchObject({ result: { opened: false } });
  });

  it("opens the page a code sign-in shows beside its form", async () => {
    const { client, calls } = fakeClient(
      waiting({
        authorizationUrl: "https://accounts.acme.test/signin",
        interaction: {
          type: "credentials",
          id: "code",
          fields: [{ name: "code", label: "Code", secret: false }],
        },
      }),
    );
    await runFwaiProviderSignInClientAction(client, { instanceId: "antigravity" });
    expect(calls.at(-1)).toEqual(["open", "https://accounts.acme.test/signin"]);
  });

  it("on the desktop catches the callback after answering, then finishes the sign-in", async () => {
    let received!: (url: string) => void;
    const callback = new Promise<string>((resolve) => {
      received = resolve;
    });
    const asked: Array<string> = [];
    const { client, calls } = fakeClient(waiting({}), {
      callbackMode: "client",
      receiveCallback: (url) => {
        asked.push(url);
        return callback;
      },
    });
    const answer = await runFwaiProviderSignInClientAction(client, { instanceId: "codex" });
    expect(answer.outcome).toMatchObject({ result: { opened: true } });
    expect(asked).toEqual([]);
    answer.afterAnswer();
    expect(asked).toEqual(["https://auth.acme.test/start"]);
    received("http://localhost:1455/auth/callback?code=x");
    await callback;
    await Promise.resolve();
    expect(calls.at(-1)).toEqual(["complete", "http://localhost:1455/auth/callback?code=x"]);
  });

  it("opens nothing for a terminal: the agent answers it with respond", async () => {
    const { client, calls } = fakeClient(
      waiting({
        authorizationUrl: null,
        interaction: { type: "terminal", id: "term", output: "Paste your token:" },
      }),
    );
    const answer = await runFwaiProviderSignInClientAction(client, { instanceId: "kiro" });
    expect(calls.map(([name]) => name)).toEqual(["start", "settled"]);
    expect(answer.outcome).toMatchObject({
      result: { opened: false, flow: { interaction: { type: "terminal" } } },
    });
  });
});
