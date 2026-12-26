import type { FwaiGatewayQuota } from "@t3tools/client-runtime/fwai-gateway";
import type { EnvironmentId, FwaiGatewayConnectionState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { flipFwaiGateway, fwaiGatewayFlipEnded } from "../../fwaiGateway/fwaiGatewaySwitch";
import { endGatewayAtSignOut, moveGatewayAccount } from "./moveGatewayAccount";

const environmentId = "own-computer" as EnvironmentId;
const connected = (username: string): FwaiGatewayConnectionState => ({
  status: "connected",
  username,
});

function startServer(state: FwaiGatewayConnectionState) {
  const server = {
    calls: [] as string[],
    account: "ada" as string | null,
    /** Changes when the mounted component goes, as at a sign-out. */
    mount: 0,
    state,
    routing: true as boolean | null,
    reauthorizing: false,
    beforeCode: async () => {},
    disconnectFails: false,
    quota: "available" as FwaiGatewayQuota,
    duringQuota: async () => {},
  };
  const disconnect = async () => {
    server.calls.push("disconnect");
    // The session is still there while the server logs it out.
    await Promise.resolve();
    if (server.disconnectFails) return { _tag: "Failure" };
    server.state = { status: "signed-out" };
    server.routing = false;
    return { _tag: "Success" };
  };
  const session = {
    environmentId,
    read: () => server,
    setReauthorizing: (due: boolean) => void (server.reauthorizing = due),
  };
  const signOut = () => {
    server.mount += 1;
    server.account = null;
    return endGatewayAtSignOut({
      ...session,
      isCurrent: () => server.account === null,
      commands: { disconnect },
    });
  };
  const move = (accountId: string) => {
    const { mount } = server;
    return moveGatewayAccount({
      ...session,
      accountId,
      username: accountId,
      isCurrent: () => server.account === accountId && server.mount === mount,
      readQuota: async () => {
        await server.duringQuota();
        return server.quota;
      },
      commands: {
        connect: async () => {
          server.calls.push("connect");
          await server.beforeCode();
          return { _tag: "Success", value: { userCode: "CODE" } };
        },
        approve: async () => {
          if (server.account !== accountId) throw new Error("Signed out of fwai.");
          server.calls.push(`approve ${accountId}`);
          server.state = connected(accountId);
        },
        disconnect,
        updateSettings: () => void server.calls.push("updateSettings"),
      },
    });
  };
  return { server, move, signOut };
}

function holdSwitch() {
  let release = () => {};
  const held = flipFwaiGateway(
    environmentId,
    "on",
    () => new Promise<null>((resolve) => (release = () => resolve(null))),
  );
  return async () => {
    release();
    await held;
  };
}

it("signs the next account in only where the previous one used the Gateway", async () => {
  const on = startServer(connected("grace"));
  await on.move("ada");
  expect(on.server.calls).toEqual(["disconnect", "connect", "approve ada"]);

  const off = startServer(connected("grace"));
  off.server.routing = null;
  await off.move("ada");
  expect(off.server.calls).toEqual([]);
  off.server.routing = false;
  await off.move("ada");
  expect(off.server.calls).toEqual(["disconnect"]);
});

it("does nothing once the user or another account has changed it meanwhile", async () => {
  const { server, move } = startServer({ status: "signed-out" });
  server.reauthorizing = true;
  const release = holdSwitch();
  const waiting = move("ada");
  // The switch the user turned off clears the wish to sign back in.
  server.reauthorizing = false;
  await release();
  await waiting;

  Object.assign(server, { state: connected("grace"), routing: true });
  const releaseAgain = holdSwitch();
  const stale = move("ada");
  server.account = null;
  await releaseAgain();
  await stale;
  expect(server.calls).toEqual([]);
});

it("signs in the account that arrives while the previous one's sign-in fails", async () => {
  const { server, move } = startServer(connected("linus"));
  let grace = Promise.resolve();
  server.beforeCode = async () => {
    server.beforeCode = async () => {};
    server.account = "grace";
    grace = move("grace");
  };
  await move("ada");
  await grace;
  expect(server.calls.slice(-3)).toEqual(["disconnect", "connect", "approve grace"]);
  expect(server.state).toEqual(connected("grace"));
  expect(server.reauthorizing).toBe(false);
});

it("ends the previous account's session but leaves the Gateway off without quota", async () => {
  const { server, move } = startServer(connected("grace"));
  server.quota = "none";
  await move("ada");
  expect(server.calls).toEqual(["disconnect"]);

  server.quota = "available";
  await move("ada");
  expect(server.calls).toEqual(["disconnect"]);
});

it("restores the Gateway once quota that could not be read can be", async () => {
  const { server, move } = startServer(connected("grace"));
  server.quota = "unknown";
  await move("ada");
  await move("ada");
  expect(server.calls).toEqual(["disconnect"]);

  server.quota = "available";
  await move("ada");
  expect(server.calls.slice(-2)).toEqual(["connect", "approve ada"]);
  expect(server.state).toEqual(connected("ada"));
});

it("leaves the restore to the user or the account that came while quota was read", async () => {
  const { server, move } = startServer({ status: "signed-out" });
  server.reauthorizing = true;
  server.duringQuota = async () => {
    server.account = "linus";
  };
  server.quota = "none";
  await move("ada");
  expect(server.calls).toEqual([]);
  expect(server.reauthorizing).toBe(true);

  server.account = "ada";
  server.quota = "available";
  server.duringQuota = async () => {
    server.reauthorizing = false;
  };
  await move("ada");
  expect(server.calls).toEqual([]);
});

it("keeps a session it could not end, and tries again on the next call", async () => {
  for (const quota of ["none", "available"] as const) {
    const { server, move } = startServer(connected("grace"));
    Object.assign(server, { disconnectFails: true, quota });
    await move("ada");
    expect(server.calls).toEqual(["disconnect"]);
    expect(server.reauthorizing).toBe(true);

    server.disconnectFails = false;
    await move("ada");
    expect(server.state.status).toBe(quota === "none" ? "signed-out" : "connected");
    expect(server.reauthorizing).toBe(false);
  }
});

it("leaves a restore to the same account's next sign-in once the one it began for is over", async () => {
  const { server, move } = startServer({ status: "signed-out" });
  Object.assign(server, { reauthorizing: true, quota: "none" });
  server.duringQuota = async () => {
    server.mount += 1;
  };
  await move("ada");
  expect(server.reauthorizing).toBe(true);

  Object.assign(server, { quota: "available", duringQuota: async () => {} });
  await move("ada");
  expect(server.calls).toEqual(["connect", "approve ada"]);
});

it("drops a restore once the account is connected some other way", async () => {
  const { server, move } = startServer(connected("ada"));
  server.reauthorizing = true;
  await move("ada");
  server.state = { status: "signed-out" };
  await move("ada");
  expect(server.calls).toEqual([]);
  expect(server.reauthorizing).toBe(false);
});

it("restores after a sign-out that the same account's next sign-in overtakes", async () => {
  const { server, move, signOut } = startServer(connected("ada"));
  const signingOut = signOut();
  server.account = "ada";
  await move("ada");
  await signingOut;
  expect(server.calls).toEqual(["disconnect", "connect", "approve ada"]);
  expect(server.state).toEqual(connected("ada"));
});

it("ends the session after a flip still running, unless an account signed in meanwhile", async () => {
  for (const account of [null, "ada"]) {
    const { server, signOut } = startServer(connected("ada"));
    const release = holdSwitch();
    const signingOut = signOut();
    server.account = account;
    await release();
    await signingOut;
    await fwaiGatewayFlipEnded(environmentId);
    expect(server.calls).toEqual(account === null ? ["disconnect"] : []);
  }
});

it("keeps a restore due when the account signs out before it is approved", async () => {
  const { server, move, signOut } = startServer({ status: "signed-out" });
  Object.assign(server, { reauthorizing: true, routing: false });
  let signingOut = Promise.resolve();
  server.beforeCode = async () => void (signingOut = signOut());
  await move("ada");
  await signingOut;
  expect(server.calls).not.toContain("approve ada");
  expect(server.reauthorizing).toBe(true);
});

it("restores after an error once, not again when that sign-in fails too", async () => {
  const { server, move } = startServer({ status: "error", message: "Signed out." });
  server.reauthorizing = true;
  await move("ada");
  expect(server.calls).toEqual(["connect", "approve ada"]);
  server.state = { status: "error", message: "Refused." };
  await move("ada");
  expect(server.calls).toEqual(["connect", "approve ada"]);
});
