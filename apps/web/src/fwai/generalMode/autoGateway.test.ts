import type { FwaiAccountState } from "@t3tools/client-runtime/account";
import type { FwaiGatewayQuota } from "@t3tools/client-runtime/fwai-gateway";
import type { EnvironmentId, FwaiGatewayConnectionState } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { flipFwaiGateway } from "../../fwaiGateway/fwaiGatewaySwitch";
import { advanceAutoGateway } from "./autoGateway";
import { finishNewSignIn, readNewSignInPending } from "./generalModeSignIn";
import { watchNewSignIns } from "./watchNewSignIns";

const SIGNED_OUT: FwaiAccountState = { status: "signedOut", error: null };
const SERVER_OFF: FwaiGatewayConnectionState = { status: "signed-out" };
const awaiting = (userCode: string): FwaiGatewayConnectionState => ({
  status: "pending",
  userCode,
  verificationUrl: "",
  expiresAt: "",
});
let codes = 0;
const signedIn = (id: string): FwaiAccountState => ({
  status: "signedIn",
  user: { id, username: `${id}-name`, email: null },
  access: "allowed",
});

beforeEach(() => {
  const stored = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  };
  vi.stubGlobal("window", { localStorage });
});
afterEach(() => vi.unstubAllGlobals());

/** One run of the app against a server that holds `gateway`; a second run is a restart. */
function startApp(stored: FwaiAccountState = SIGNED_OUT) {
  const calls: string[] = [];
  let account: FwaiAccountState = { status: "loading" };
  let notify = () => {};
  watchNewSignIns({
    getState: () => account,
    subscribe: (listener) => {
      notify = listener;
      return () => {};
    },
  });
  const app = {
    calls,
    modeChosen: true,
    professionalMode: false,
    environment: "own" as "own" | "none" | "loading",
    gateway: SERVER_OFF as FwaiGatewayConnectionState,
    routing: false,
    movesAccounts: true,
    reauthorizing: false,
    refuse: false,
    /** The gateway's answers; `duringQuota` runs while it is asked. */
    quota: "available" as FwaiGatewayQuota,
    quotaReads: 0,
    duringQuota: async () => {},
    /** Changes when the mounted component goes: at a sign-out, or as its session drops. */
    mount: 0,
    /** The server's answer to `connect` can overtake the state it pushes. */
    stateLags: false,
    saved: Promise.resolve() as Promise<void>,
    /** Runs while the server waits for the approval of the code it just gave out. */
    beforeApproval: async () => {},
    setAccount: (next: FwaiAccountState) => {
      if (next.status !== "signedIn") app.mount += 1;
      account = next;
      notify();
    },
    pending: (step: "gateway" | "assistant" = "gateway") =>
      account.status === "signedIn" && readNewSignInPending(step, account.user.id),
    /** What the mounted component does on every change of what it reads. */
    advance: async () => {
      if (account.status !== "signedIn") return;
      const { id, username } = account.user;
      const { mount } = app;
      const current = () => (account.status === "signedIn" ? account.user.id : null);
      await advanceAutoGateway({
        accountId: id,
        modeChosen: app.modeChosen,
        professionalMode: app.professionalMode,
        environment:
          app.environment !== "own"
            ? app.environment === "none"
              ? "none"
              : null
            : {
                id: "own-computer" as EnvironmentId,
                username,
                movesAccounts: app.movesAccounts,
                isCurrent: () => app.mount === mount && !app.professionalMode,
                read: () => ({
                  state: app.gateway,
                  routing: app.routing,
                  reauthorizing: app.reauthorizing,
                }),
                otherAccountSignedIn: () => (current() ?? id) !== id,
                readQuota: async () => {
                  app.quotaReads += 1;
                  await app.duringQuota();
                  return current() === id ? app.quota : "unknown";
                },
                commands: {
                  connect: async () => {
                    calls.push("connect");
                    // The server gives a second caller the code it already waits for.
                    const userCode =
                      app.gateway.status === "pending" ? app.gateway.userCode : `CODE-${++codes}`;
                    if (!app.stateLags) app.gateway = awaiting(userCode);
                    return { _tag: "Success", value: { userCode } };
                  },
                  approve: async () => {
                    await app.beforeApproval();
                    calls.push("approve");
                    if (app.refuse || current() !== id) throw new Error("Refused.");
                    app.gateway = { status: "connected", username };
                    app.routing = true;
                  },
                  disconnect: async () => {
                    calls.push("disconnect");
                    app.gateway = SERVER_OFF;
                    return { _tag: "Success" };
                  },
                  updateSettings: () => {
                    calls.push("updateSettings");
                    return app.saved;
                  },
                },
              },
      });
    },
    signIn: async (id: string) => {
      app.setAccount(signedIn(id));
      await app.advance();
    },
  };
  app.setAccount(stored);
  return app;
}
type App = ReturnType<typeof startApp>;
const TURNED_ON = ["connect", "approve"];

it("turns on at each sign-in, and stays off after the user turns it off", async () => {
  const app = startApp();
  await app.signIn("ada");
  expect(app.calls).toEqual(TURNED_ON);

  Object.assign(app, { gateway: SERVER_OFF, routing: false });
  // An access check or a token refresh reports the same account again.
  await app.signIn("ada");
  expect(app.calls).toEqual(TURNED_ON);
  const restarted = startApp(signedIn("ada"));
  await restarted.advance();
  expect(restarted.calls).toEqual([]);

  app.setAccount(SIGNED_OUT);
  await app.signIn("ada");
  expect(app.calls).toEqual([...TURNED_ON, ...TURNED_ON]);
  app.setAccount(SIGNED_OUT);
  Object.assign(app, { gateway: SERVER_OFF, routing: false });
  await app.signIn("grace");
  expect(app.calls).toHaveLength(6);
});

it("does nothing for an account signed in before the upgrade", async () => {
  const app = startApp(signedIn("ada"));
  await app.advance();
  expect(app.calls).toEqual([]);
});

it("stays off without quota, also once the account gets some", async () => {
  const app = startApp();
  app.quota = "none";
  await app.signIn("ada");
  expect(app.pending()).toBe(false);
  app.quota = "available";
  await app.advance();
  expect(app.calls).toEqual([]);
});

it("turns on once quota that could not be read can be, also after a restart", async () => {
  const app = startApp();
  app.quota = "unknown";
  await app.signIn("ada");
  await app.advance();
  expect([app.calls, app.quotaReads, app.pending()]).toEqual([[], 2, true]);
  const restarted = startApp(signedIn("ada"));
  await restarted.advance();
  expect(restarted.calls).toEqual(TURNED_ON);
});

it.each([
  ["signs out", (app: App) => app.setAccount(SIGNED_OUT)],
  ["is replaced", (app: App) => app.setAccount(signedIn("grace"))],
  ["chooses by hand", () => finishNewSignIn("gateway", "ada")],
  [
    "switches to professional mode",
    (app: App) => {
      app.professionalMode = true;
    },
  ],
] as const)(
  "leaves the Gateway alone when the account %s during the quota read",
  async (_, act) => {
    const app = startApp();
    app.duringQuota = async () => {
      app.duringQuota = async () => {};
      await act(app);
    };
    await app.signIn("ada");
    expect(app.calls).toEqual([]);
  },
);

it.each([
  ["its environment's session drops", (app: App): void => void (app.mount += 1)],
  [
    "the same account signs in again",
    (app: App) => {
      app.setAccount(SIGNED_OUT);
      app.setAccount(signedIn("ada"));
    },
  ],
] as const)("leaves the step to the next attempt when %s during the quota read", async (_, act) => {
  for (const quota of ["available", "none"] as const) {
    const app = startApp();
    app.quota = quota;
    app.duringQuota = async () => act(app);
    await app.signIn("ada");
    expect([app.calls, app.pending()]).toEqual([[], true]);
    Object.assign(app, { quota: "available", duringQuota: async () => {} });
    await app.advance();
    expect(app.calls).toEqual(TURNED_ON);
  }
});

it("does not try again after a refused authorization", async () => {
  const app = startApp();
  app.refuse = true;
  await app.signIn("ada");
  app.gateway = { status: "error", message: "Refused." };
  await app.advance();
  expect(app.calls).toEqual([...TURNED_ON, "disconnect"]);
});

it("cancels a refused code the server has not reported yet", async () => {
  const app = startApp();
  Object.assign(app, { refuse: true, stateLags: true });
  await app.signIn("ada");
  expect(app.calls).toEqual([...TURNED_ON, "disconnect"]);
});

it("waits for the saved mode and an environment it may change, across a reload", async () => {
  const app = startApp();
  app.modeChosen = false;
  await app.signIn("ada");
  const reloaded = startApp(signedIn("ada"));
  reloaded.environment = "loading";
  await reloaded.advance();
  expect([...app.calls, ...reloaded.calls]).toEqual([]);
  reloaded.environment = "own";
  await reloaded.advance();
  expect(reloaded.calls).toEqual(TURNED_ON);
});

it("forgets a sign-in made in professional mode, also for a later general mode", async () => {
  const app = startApp();
  app.professionalMode = true;
  await app.signIn("ada");
  expect(app.pending("assistant")).toBe(false);
  app.professionalMode = false;
  await app.advance();
  expect(app.calls).toEqual([]);
});

it("forgets an unfinished sign-in when the account signs out", async () => {
  const app = startApp();
  app.environment = "loading";
  await app.signIn("ada");
  app.setAccount(SIGNED_OUT);
  const restarted = startApp(signedIn("ada"));
  expect(restarted.pending()).toBe(false);
});

it("leaves the desktop's move between accounts, and a sign-in under way, alone", async () => {
  const app = startApp();
  app.gateway = { status: "connected", username: "someone-else" };
  await app.signIn("ada");
  for (const gateway of [SERVER_OFF, { status: "error", message: "Signed out." }]) {
    Object.assign(app, { gateway, reauthorizing: true });
    await app.advance();
    expect([app.calls, app.pending()]).toEqual([[], true]);
  }
  app.gateway = awaiting("STARTED-ELSEWHERE");
  await app.advance();
  expect(app.pending()).toBe(false);
  expect(app.calls).toEqual([]);
});

it("ends only the Gateway step where the session has no environment of its own", async () => {
  const app = startApp();
  app.environment = "none";
  await app.signIn("ada");
  expect([app.pending("gateway"), app.pending("assistant")]).toEqual([false, true]);
  app.environment = "own";
  await app.advance();
  expect(app.calls).toEqual([]);
});

it("only turns routing on when already signed in, and is not over before that is saved", async () => {
  const app = startApp();
  app.gateway = { status: "connected", username: "ada-name" };
  let save = () => {};
  app.saved = new Promise((resolve) => (save = resolve));
  const signIn = app.signIn("ada");
  await vi.waitFor(() => expect(app.calls).toEqual(["updateSettings"]));
  const other = async () => null;
  expect(await flipFwaiGateway("own-computer", "off", other)).toEqual({ ran: false });
  save();
  await signIn;
  expect(await flipFwaiGateway("own-computer", "off", other)).toMatchObject({ ran: true });
});

it("turns on for the next account when the previous one leaves during its attempt", async () => {
  const app = startApp();
  let grace = Promise.resolve();
  app.beforeApproval = async () => {
    app.beforeApproval = async () => {};
    app.setAccount(SIGNED_OUT);
    grace = app.signIn("grace");
  };
  await app.signIn("ada");
  await grace;
  // Ada's approval fails late; it must not cancel the code Grace's attempt then approves.
  expect(app.calls).toEqual(["connect", "approve", ...TURNED_ON]);
  expect(app.gateway).toEqual({ status: "connected", username: "grace-name" });
});

it("waits out the previous account's approved sign-in", async () => {
  const app = startApp();
  await app.signIn("ada");
  app.setAccount(SIGNED_OUT);
  Object.assign(app, { gateway: awaiting(`CODE-${codes}`), routing: false });
  await app.signIn("grace");
  expect(app.pending()).toBe(true);
  // The desktop's sign-out reaches the server.
  app.gateway = SERVER_OFF;
  await app.advance();
  expect(app.calls).toEqual([...TURNED_ON, ...TURNED_ON]);
});

it("runs after a flip that is still under way", async () => {
  const app = startApp();
  let endFlip = () => {};
  const flip = flipFwaiGateway(
    "own-computer",
    "on",
    () => new Promise<null>((resolve) => (endFlip = () => resolve(null))),
  );
  const signIn = app.signIn("ada");
  endFlip();
  await Promise.all([flip, signIn]);
  expect(app.calls).toEqual(TURNED_ON);
});

it("runs once without Web Locks, and once when the task itself fails", async () => {
  vi.stubGlobal("navigator", { locks: { request: async () => Promise.reject(new Error("No.")) } });
  const app = startApp();
  await app.signIn("ada");
  expect(app.calls).toEqual(TURNED_ON);

  vi.stubGlobal("navigator", {
    locks: { request: async (_name: string, task: () => Promise<void>) => task() },
  });
  app.setAccount(SIGNED_OUT);
  let reads = 0;
  Object.defineProperty(app, "gateway", {
    get: () => {
      reads += 1;
      throw new Error("Lost.");
    },
  });
  await expect(app.signIn("ada")).rejects.toThrow("Lost.");
  expect(reads).toBe(1);
});

it("takes a direct change of account for a sign-in, and keeps the steps apart", async () => {
  const app = startApp(signedIn("ada"));
  app.environment = "loading";
  await app.signIn("grace");
  finishNewSignIn("assistant", "grace");
  expect([app.pending("gateway"), app.pending("assistant")]).toEqual([true, false]);
});
