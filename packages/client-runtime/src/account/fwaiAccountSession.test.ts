import {
  type FakeFwaiGatewayReply,
  type FakeFwaiGatewayRequest,
  makeFakeFwaiGateway,
} from "@t3tools/shared/testing/fwaiGatewayFake";
import { describe, expect, it } from "vite-plus/test";

import {
  createFwaiAccountSession,
  type FwaiAccountStorage,
  fwaiPasswordResetEmail,
} from "./fwaiAccountSession.ts";

const user = { id: "user_1", username: "ada", email: "ada@example.test" };

function loginBody(index: number, expiresIn = 0) {
  return {
    token_type: "Bearer",
    access_token: `access-${index}`,
    refresh_token: `refresh-${index}`,
    expires_in: expiresIn,
    installation_id: "inst_1",
    user,
  };
}

const allowed = {
  active: true,
  sub: "user_1",
  fwai_access: { allowed: true, via: "plan" },
};

function memoryStorage(initial: string | null = null) {
  let value = initial;
  const storage: FwaiAccountStorage = {
    load: async () => value,
    save: async (next) => {
      value = next;
    },
    clear: async () => {
      value = null;
    },
  };
  return { storage, read: () => value };
}

function setup(
  handle: (request: FakeFwaiGatewayRequest) => FakeFwaiGatewayReply | "transport-error",
  stored: string | null = null,
) {
  let clock = 1_000_000;
  const gateway = makeFakeFwaiGateway(handle);
  const memory = memoryStorage(stored);
  const session = createFwaiAccountSession({
    gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
    device: { deviceName: "laptop", platform: "web", appVersion: "0.1.0" },
    storage: memory.storage,
    httpClient: gateway.layer,
    now: () => clock,
  });
  return {
    session,
    gateway,
    memory,
    advance: (ms: number) => {
      clock += ms;
    },
    paths: () => gateway.requests.map((request) => request.path),
  };
}

describe("createFwaiAccountSession", () => {
  it("signs in, stores the session and checks fwai access", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/login"
        ? { status: 200, body: loginBody(1) }
        : { status: 200, body: allowed },
    );
    await t.session.start();
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });

    await t.session.signIn({ username: " ada ", password: "pw" });
    await t.session.checkAccess();

    expect(t.session.getState()).toEqual({
      status: "signedIn",
      user: { id: "user_1", username: "ada", email: "ada@example.test" },
      access: "allowed",
    });
    expect(t.gateway.requests[0]?.body).toMatchObject({ username: "ada", client_id: "fwai" });
    expect(t.gateway.requests[1]).toMatchObject({
      path: "/v1/auth/introspect",
      authorization: "Bearer access-1",
    });
    expect(JSON.parse(t.memory.read() ?? "null")).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAtEpochMs: null,
    });
  });

  it("completes a two-step login after a wrong code", async () => {
    const t = setup((request) => {
      switch (request.path) {
        case "/v1/auth/login":
          return {
            status: 409,
            body: {
              error: "email_code_required",
              challenge_id: "lch_1",
              email_hint: "a***@example.test",
              expires_in: 600,
              sent: true,
            },
          };
        case "/v1/auth/login/verify":
          return (request.body as { code: string }).code === "111111"
            ? { status: 200, body: loginBody(1) }
            : { status: 400, body: { error: "invalid_code" } };
        default:
          return { status: 200, body: allowed };
      }
    });
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    expect(t.session.getState()).toEqual({
      status: "codeRequired",
      emailHint: "a***@example.test",
      codeSent: true,
      error: null,
    });

    await t.session.verifyCode("000000");
    expect(t.session.getState()).toMatchObject({
      status: "codeRequired",
      error: "Incorrect code.",
    });

    await t.session.verifyCode("111111");
    await t.session.checkAccess();
    expect(t.session.getState()).toMatchObject({ status: "signedIn", access: "allowed" });
    expect(t.gateway.requests[2]?.body).toEqual({ challenge_id: "lch_1", code: "111111" });
  });

  it("returns to the password form when the challenge expires", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/login"
        ? {
            status: 409,
            body: {
              error: "email_code_required",
              challenge_id: "lch_1",
              email_hint: "a***@example.test",
              expires_in: 600,
              sent: false,
            },
          }
        : { status: 410, body: { error: "challenge_expired" } },
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.verifyCode("111111");
    expect(t.session.getState()).toEqual({
      status: "signedOut",
      error: "The code expired. Sign in again.",
    });
  });

  it("shows why a sign-in failed, again after the error was dismissed", async () => {
    const t = setup(() => ({ status: 401, body: { error: "invalid_credentials" } }));
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "wrong" });
    const failed = { status: "signedOut", error: "Incorrect username or password." };
    expect(t.session.getState()).toEqual(failed);

    // Leaving for the sign-up form and back, then failing the same way, shows the error again.
    t.session.dismissError();
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
    await t.session.signIn({ username: "ada", password: "wrong" });
    expect(t.session.getState()).toEqual(failed);
  });

  it("refreshes a non-expiring token after a 401 once, and not again for the same stale token", async () => {
    let refreshes = 0;
    const t = setup((request) => {
      if (request.path === "/v1/auth/login") return { status: 200, body: loginBody(1) };
      if (request.path === "/oauth/token") {
        refreshes += 1;
        return { status: 200, body: { ...loginBody(refreshes + 1), user: undefined } };
      }
      return { status: 200, body: allowed };
    });
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();

    const tokens = await Promise.all([
      t.session.refreshAccessToken("access-1"),
      t.session.refreshAccessToken("access-1"),
    ]);
    expect(tokens).toEqual(["access-2", "access-2"]);
    expect(await t.session.refreshAccessToken("access-1")).toBe("access-2");
    expect(refreshes).toBe(1);
    expect(await t.session.getAccessToken()).toBe("access-2");

    await t.session.signOut();
    expect(await t.session.refreshAccessToken("access-2")).toBeNull();
  });

  it("refreshes once for concurrent readers and stores the rotated refresh token", async () => {
    let refreshes = 0;
    const t = setup((request) => {
      if (request.path === "/v1/auth/login") return { status: 200, body: loginBody(1, 3_600) };
      if (request.path === "/oauth/token") {
        refreshes += 1;
        return { status: 200, body: { ...loginBody(refreshes + 1, 3_600), user: undefined } };
      }
      return { status: 200, body: allowed };
    });
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    expect(await t.session.getAccessToken()).toBe("access-1");

    t.advance(3_600_000);
    const tokens = await Promise.all([t.session.getAccessToken(), t.session.getAccessToken()]);
    expect(tokens).toEqual(["access-2", "access-2"]);
    expect(refreshes).toBe(1);

    t.advance(3_600_000);
    expect(await t.session.getAccessToken()).toBe("access-3");
    const refreshBodies = t.gateway.requests
      .filter((request) => request.path === "/oauth/token")
      .map((request) => request.body);
    expect(refreshBodies).toEqual([
      { grant_type: "refresh_token", refresh_token: "refresh-1" },
      { grant_type: "refresh_token", refresh_token: "refresh-2" },
    ]);
    expect(JSON.parse(t.memory.read() ?? "null")).toMatchObject({ refreshToken: "refresh-3" });
  });

  it("signs out when the refresh token is rejected", async () => {
    const t = setup((request) => {
      if (request.path === "/v1/auth/login") return { status: 200, body: loginBody(1, 60) };
      if (request.path === "/oauth/token") {
        return { status: 401, body: { error: "invalid_refresh_token" } };
      }
      return { status: 200, body: allowed };
    });
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();

    t.advance(60_000);
    expect(await t.session.getAccessToken()).toBeNull();
    expect(t.session.getState()).toEqual({
      status: "signedOut",
      error: "Your session ended. Sign in again.",
    });
    expect(t.memory.read()).toBeNull();
  });

  it("keeps the session when a refresh fails in transit", async () => {
    const t = setup((request) => {
      if (request.path === "/v1/auth/login") return { status: 200, body: loginBody(1, 60) };
      if (request.path === "/oauth/token") return "transport-error";
      return { status: 200, body: allowed };
    });
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();

    t.advance(60_000);
    await expect(t.session.getAccessToken()).rejects.toMatchObject({ _tag: "FwaiGatewayError" });
    expect(t.session.getState()).toMatchObject({ status: "signedIn" });
  });

  it("marks the account as needing a subscription when fwai access is not allowed", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/login"
        ? { status: 200, body: loginBody(1) }
        : { status: 200, body: { active: true, sub: "user_1", fwai_access: { allowed: false } } },
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    expect(t.session.getState()).toMatchObject({ status: "signedIn", access: "denied" });
  });

  it("signs out when introspection reports the account inactive", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/introspect"
        ? { status: 200, body: { active: false, fwai_access: { allowed: false, via: null } } }
        : { status: 200, body: loginBody(1) },
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    expect(t.session.getState()).toEqual({
      status: "signedOut",
      error: "This account is no longer active.",
    });
  });

  it("does not lock users out while the gateway has no introspection endpoint", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/introspect"
        ? { status: 404, body: { error: "not_found" } }
        : { status: 200, body: loginBody(1) },
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    expect(t.session.getState()).toMatchObject({ status: "signedIn", access: "unverified" });
  });

  it("refreshes and retries introspection once after a 401", async () => {
    let introspections = 0;
    const t = setup((request) => {
      if (request.path === "/v1/auth/login") return { status: 200, body: loginBody(1) };
      if (request.path === "/oauth/token") return { status: 200, body: loginBody(2) };
      introspections += 1;
      return introspections === 1
        ? { status: 401, body: { error: "invalid_token" } }
        : {
            status: 200,
            body: allowed,
          };
    });
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    expect(t.session.getState()).toMatchObject({ status: "signedIn", access: "allowed" });
    expect(t.gateway.requests.at(-1)?.authorization).toBe("Bearer access-2");
  });

  it("restores a stored session and re-checks access on foreground at most every 30s", async () => {
    const stored = JSON.stringify({
      accessToken: "access-9",
      refreshToken: "refresh-9",
      expiresAtEpochMs: null,
      user: { id: "user_1", username: "ada", email: null },
    });
    const t = setup(() => ({ status: 200, body: allowed }), stored);
    await t.session.start();
    await t.session.checkAccess();
    expect(t.session.getState()).toMatchObject({ status: "signedIn", access: "allowed" });

    await t.session.checkAccess();
    t.advance(30_000);
    await t.session.checkAccess();
    expect(t.paths()).toEqual(["/v1/auth/introspect", "/v1/auth/introspect"]);
  });

  it("reports the signed-in account to the cloud account service", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/login"
        ? { status: 200, body: loginBody(1) }
        : { status: 200, body: allowed },
    );
    const seen: Array<string | null | undefined> = [];
    const remove = t.session.addListener((resources) =>
      seen.push(resources.user === undefined ? undefined : (resources.user?.id ?? null)),
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.signOut();
    remove();

    expect(seen[0]).toBeUndefined();
    expect(seen).toContain("user_1");
    expect(seen.at(-1)).toBeNull();
  });

  it("revokes the gateway session and clears storage on sign-out", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/login"
        ? { status: 200, body: loginBody(1) }
        : request.path === "/v1/account/logout"
          ? { status: 204 }
          : { status: 200, body: allowed },
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    await t.session.signOut();

    expect(t.gateway.requests.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/account/logout",
      authorization: "Bearer access-1",
    });
    expect(t.memory.read()).toBeNull();
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
    expect(await t.session.getAccessToken()).toBeNull();
  });
});

describe("fwai account deletion", () => {
  async function signedIn(
    handle: (request: FakeFwaiGatewayRequest) => FakeFwaiGatewayReply | undefined,
  ) {
    const t = setup(
      (request) =>
        handle(request) ??
        (request.path === "/v1/auth/login"
          ? { status: 200, body: loginBody(1) }
          : { status: 200, body: allowed }),
    );
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });
    await t.session.checkAccess();
    return t;
  }

  it("deletes with the code, then signs out locally without a logout call", async () => {
    const order: Array<string> = [];
    const t = await signedIn((request) => {
      if (request.path === "/v1/account/deletion") {
        return { status: 200, body: { eligible: true, blockers: [] } };
      }
      if (request.path === "/v1/account/deletion/code")
        return { status: 202, body: { sent: true } };
      if (request.path === "/v1/account/delete") {
        order.push("delete");
        return { status: 204 };
      }
      return undefined;
    });

    expect(await t.session.deletionStatus()).toEqual({ _tag: "eligible" });
    expect(await t.session.sendDeletionCode()).toEqual({ _tag: "sent" });
    const result = await t.session.deleteAccount(" 123456 ", {
      signOut: async (signOutLocally) => {
        order.push(`cleanup while ${t.session.getState().status}`);
        await signOutLocally();
        order.push(`then ${t.session.getState().status}`);
      },
    });

    expect(result).toEqual({ _tag: "deleted" });
    expect(order).toEqual(["delete", "cleanup while signedIn", "then signedOut"]);
    expect(t.gateway.requests.at(-1)).toMatchObject({
      method: "POST",
      path: "/v1/account/delete",
      authorization: "Bearer access-1",
      body: { code: "123456" },
    });
    expect(t.paths()).not.toContain("/v1/account/logout");
    expect(t.memory.read()).toBeNull();
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
  });

  it("still signs out when the caller's cleanup fails before signing out", async () => {
    const t = await signedIn((request) =>
      request.path === "/v1/account/delete" ? { status: 204 } : undefined,
    );

    const result = await t.session.deleteAccount("123456", {
      signOut: async () => {
        throw new Error("chat store busy");
      },
    });

    expect(result).toEqual({ _tag: "deleted" });
    expect(t.memory.read()).toBeNull();
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
  });

  it("refreshes once and retries when the access token was revoked", async () => {
    const t = await signedIn((request) => {
      if (request.path === "/oauth/token") return { status: 200, body: loginBody(2) };
      if (request.path === "/v1/account/deletion") {
        return request.authorization === "Bearer access-1"
          ? { status: 401, body: { error: "invalid_access_token" } }
          : { status: 200, body: { eligible: true, blockers: [] } };
      }
      return undefined;
    });

    expect(await t.session.deletionStatus()).toEqual({ _tag: "eligible" });
    expect(
      t.gateway.requests
        .filter((request) => request.path === "/v1/account/deletion")
        .map((request) => request.authorization),
    ).toEqual(["Bearer access-1", "Bearer access-2"]);
    expect(t.session.getState()).toMatchObject({ status: "signedIn" });
  });

  it("signs out when the session cannot be refreshed or stays refused", async () => {
    const dead = await signedIn((request) =>
      request.path === "/oauth/token"
        ? { status: 401, body: { error: "invalid_refresh_token" } }
        : request.path === "/v1/account/deletion/code"
          ? { status: 401, body: { error: "invalid_access_token" } }
          : undefined,
    );
    expect(await dead.session.sendDeletionCode()).toMatchObject({ _tag: "failed" });
    expect(dead.session.getState()).toEqual({
      status: "signedOut",
      error: "Your session ended. Sign in again.",
    });

    const refused = await signedIn((request) =>
      request.path === "/oauth/token"
        ? { status: 200, body: loginBody(2) }
        : request.path === "/v1/account/delete"
          ? { status: 401, body: { error: "invalid_access_token" } }
          : undefined,
    );
    expect(await refused.session.deleteAccount("123456")).toMatchObject({ _tag: "failed" });
    expect(refused.paths().filter((path) => path === "/v1/account/delete")).toHaveLength(2);
    expect(refused.session.getState()).toEqual({
      status: "signedOut",
      error: "Your session ended. Sign in again.",
    });
    expect(refused.memory.read()).toBeNull();
  });

  it("reports the blockers from the status, the code and the delete", async () => {
    const blockers = ["org_owner_with_members", "balance_remaining"];
    const t = await signedIn((request) =>
      request.path === "/v1/account/deletion"
        ? { status: 200, body: { eligible: false, blockers } }
        : request.path === "/v1/account/deletion/code" || request.path === "/v1/account/delete"
          ? { status: 409, body: { error: "deletion_blocked", blockers } }
          : undefined,
    );

    expect(await t.session.deletionStatus()).toEqual({ _tag: "blocked", blockers });
    expect(await t.session.sendDeletionCode()).toEqual({ _tag: "blocked", blockers });
    expect(await t.session.deleteAccount("123456")).toEqual({ _tag: "blocked", blockers });
    expect(t.session.getState()).toMatchObject({ status: "signedIn" });
  });

  it("keeps the session on a wrong code, a cooldown or a missing address", async () => {
    let codeReply: FakeFwaiGatewayReply = { status: 429, body: { error: "code_send_cooldown" } };
    const t = await signedIn((request) =>
      request.path === "/v1/account/deletion/code"
        ? codeReply
        : request.path === "/v1/account/delete"
          ? { status: 400, body: { error: "invalid_code" } }
          : undefined,
    );

    expect(await t.session.sendDeletionCode()).toEqual({ _tag: "cooldown" });
    codeReply = { status: 409, body: { error: "no_email" } };
    expect(await t.session.sendDeletionCode()).toEqual({ _tag: "noEmail" });
    expect(await t.session.deleteAccount("000000")).toEqual({ _tag: "invalidCode" });
    expect(t.session.getState()).toMatchObject({ status: "signedIn" });
    expect(t.memory.read()).not.toBeNull();
  });

  it("says so when a deleted account tries to sign in", async () => {
    const t = setup(() => ({ status: 403, body: { error: "account_deleted" } }));
    await t.session.start();
    await t.session.signIn({ username: "ada", password: "pw" });

    expect(t.session.getState()).toEqual({
      status: "signedOut",
      error: "This account has been deleted.",
    });
  });
});

describe("createFwaiAccountSession register", () => {
  const form = {
    username: " ada ",
    email: " ada@example.test ",
    password: "correct horse",
    inviteCode: "",
  };
  const challenge = {
    status: 409,
    body: {
      error: "email_code_required",
      challenge_id: "lch_1",
      email_hint: "a***@example.test",
      expires_in: 600,
      sent: true,
    },
  };

  it("revokes the sign-up session and signs in, which asks for the mailed code", async () => {
    const t = setup((request) => {
      switch (request.path) {
        case "/v1/auth/register":
          return { status: 201, body: loginBody(9) };
        case "/v1/account/logout":
          return { status: 204 };
        case "/v1/auth/login":
          return challenge;
        default:
          return { status: 200, body: allowed };
      }
    });
    await t.session.start();

    expect(await t.session.register(form, "optional")).toEqual({
      _tag: "created",
      username: "ada",
    });
    expect(t.session.getState()).toEqual({
      status: "codeRequired",
      emailHint: "a***@example.test",
      codeSent: true,
      error: null,
    });
    expect(t.gateway.requests[0]?.body).toEqual({
      username: "ada",
      email: "ada@example.test",
      password: "correct horse",
      device_name: "laptop",
      platform: "web",
      app_version: "0.1.0",
      client_id: "fwai",
    });
    expect(t.gateway.requests).toContainEqual(
      expect.objectContaining({ path: "/v1/account/logout", authorization: "Bearer access-9" }),
    );
    expect(t.gateway.requests).toContainEqual(
      expect.objectContaining({
        path: "/v1/auth/login",
        body: expect.objectContaining({ username: "ada", password: "correct horse" }),
      }),
    );
    expect(t.memory.read()).toBeNull();
  });

  it("signs straight in when the gateway asks for no code, even if revoking failed", async () => {
    const t = setup((request) => {
      switch (request.path) {
        case "/v1/auth/register":
          return { status: 201, body: loginBody(9) };
        case "/v1/account/logout":
          return "transport-error";
        case "/v1/auth/login":
          return { status: 200, body: loginBody(1) };
        default:
          return { status: 200, body: allowed };
      }
    });
    await t.session.start();

    await t.session.register({ ...form, inviteCode: " FRIEND " }, "required");
    await t.session.checkAccess();

    expect(t.gateway.requests[0]?.body).toMatchObject({ invite_code: "FRIEND" });
    expect(t.session.getState()).toMatchObject({ status: "signedIn", access: "allowed" });
    expect(JSON.parse(t.memory.read() ?? "null")).toMatchObject({ accessToken: "access-1" });
  });

  it("returns to the sign-in form with the error when the follow-up sign-in fails", async () => {
    const t = setup((request) =>
      request.path === "/v1/auth/register"
        ? { status: 201, body: loginBody(9) }
        : request.path === "/v1/auth/login"
          ? { status: 429, body: { error: "too_many_attempts", retry_after: 30 } }
          : { status: 204 },
    );
    await t.session.start();

    expect(await t.session.register(form, "hidden")).toEqual({
      _tag: "created",
      username: "ada",
    });
    expect(t.session.getState()).toEqual({
      status: "signedOut",
      error: "Too many attempts. Try again in 30 seconds.",
    });
  });

  it("stays on the sign-up form when the gateway refuses it", async () => {
    let reply: { status: number; body: unknown } = {
      status: 409,
      body: { error: "email_already_exists" },
    };
    const t = setup(() => reply);
    await t.session.start();

    expect(await t.session.register(form, "optional")).toEqual({
      _tag: "rejected",
      error: "An account with this email already exists. Sign in instead.",
      inviteCodeRequired: false,
    });
    reply = { status: 400, body: { error: "invite_code_required" } };
    expect(await t.session.register(form, "optional")).toEqual({
      _tag: "rejected",
      error: "An invite code is required to sign up.",
      inviteCodeRequired: true,
    });
    expect(t.paths()).toEqual(["/v1/auth/register", "/v1/auth/register"]);
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
  });

  it("checks the form before sending it", async () => {
    const t = setup(() => ({ status: 500 }));
    await t.session.start();

    expect(await t.session.register({ ...form, password: "short" }, "optional")).toMatchObject({
      _tag: "rejected",
      error: "Use at least 8 characters for the password.",
    });
    expect(await t.session.register({ ...form, username: "a@b" }, "optional")).toMatchObject({
      error: "Usernames cannot contain @.",
    });
    expect(await t.session.register(form, "required")).toMatchObject({
      error: "An invite code is required to sign up.",
    });
    expect(t.paths()).toEqual([]);
  });

  it("shows the invite code as the gateway's switches say, and as optional when it cannot tell", async () => {
    let reply: { status: number; body?: unknown } | "transport-error" = {
      status: 200,
      body: { invite_code_required: true, referral_codes_enabled: true },
    };
    const t = setup(() => reply);
    expect(await t.session.registrationOptions()).toBe("required");
    reply = { status: 200, body: { invite_code_required: false, referral_codes_enabled: true } };
    expect(await t.session.registrationOptions()).toBe("optional");
    reply = { status: 200, body: { invite_code_required: false, referral_codes_enabled: false } };
    expect(await t.session.registrationOptions()).toBe("hidden");
    reply = "transport-error";
    expect(await t.session.registrationOptions()).toBe("optional");
    reply = { status: 404 };
    expect(await t.session.registrationOptions()).toBe("optional");
    expect(t.gateway.requests[0]).toMatchObject({
      method: "GET",
      path: "/v1/auth/registration",
      authorization: undefined,
    });
  });
});

describe("createFwaiAccountSession password reset", () => {
  it("sends the code to the email from the sign-in field, and answers alike for any address", async () => {
    const t = setup(() => ({ status: 202, body: { sent: true } }));
    await t.session.start();

    const email = fwaiPasswordResetEmail(" ada@example.test ");
    expect(await t.session.sendPasswordResetCode(email)).toEqual({
      _tag: "sent",
      email: "ada@example.test",
    });
    expect(await t.session.sendPasswordResetCode("nobody@example.test")).toEqual({
      _tag: "sent",
      email: "nobody@example.test",
    });
    expect(fwaiPasswordResetEmail("ada")).toBe("");
    expect(t.gateway.requests).toEqual([
      expect.objectContaining({
        method: "POST",
        path: "/v1/auth/password/forgot",
        authorization: undefined,
        body: { email: "ada@example.test" },
      }),
      expect.objectContaining({ body: { email: "nobody@example.test" } }),
    ]);
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
  });

  it("keeps the email step when the address is missing or the gateway cannot be reached", async () => {
    let reply: FakeFwaiGatewayReply | "transport-error" = "transport-error";
    const t = setup(() => reply);
    await t.session.start();

    expect(await t.session.sendPasswordResetCode(" ")).toEqual({
      _tag: "failed",
      error: "Enter your email address.",
    });
    expect(await t.session.sendPasswordResetCode("ada")).toEqual({
      _tag: "failed",
      error: "Enter a valid email address.",
    });
    expect(t.paths()).toEqual([]);
    expect(await t.session.sendPasswordResetCode("ada@example.test")).toEqual({
      _tag: "failed",
      error: "Could not reach the fwai account server. Try again.",
    });
    reply = { status: 503 };
    expect(await t.session.sendPasswordResetCode("ada@example.test")).toEqual({
      _tag: "failed",
      error: "The fwai account server had a problem. Try again.",
    });
  });

  it("retries a wrong code, then resets without signing in or keeping anything", async () => {
    const t = setup((request) => {
      if (request.path === "/v1/auth/password/forgot") return { status: 202, body: { sent: true } };
      if (request.path === "/v1/auth/password/reset") {
        return (request.body as { code: string }).code === "222222"
          ? { status: 204 }
          : { status: 400, body: { error: "invalid_code" } };
      }
      return request.path === "/v1/auth/login"
        ? { status: 200, body: loginBody(1) }
        : { status: 200, body: allowed };
    });
    await t.session.start();
    await t.session.sendPasswordResetCode("ada@example.test");

    const input = { email: " ada@example.test ", code: "111111", newPassword: "new password" };
    expect(await t.session.resetPassword(input)).toEqual({
      _tag: "rejected",
      error: "Incorrect code.",
      resendCode: false,
    });
    expect(await t.session.resetPassword({ ...input, code: " 222222 " })).toEqual({
      _tag: "reset",
      email: "ada@example.test",
    });
    expect(t.gateway.requests.at(-1)).toMatchObject({
      path: "/v1/auth/password/reset",
      body: { email: "ada@example.test", code: "222222", new_password: "new password" },
    });
    expect(t.session.getState()).toEqual({ status: "signedOut", error: null });
    expect(t.memory.read()).toBeNull();

    await t.session.signIn({ username: "ada@example.test", password: "new password" });
    expect(t.session.getState()).toMatchObject({ status: "signedIn" });
  });

  it("asks for a new code once the code expired or took too many tries, and then resets", async () => {
    let resetReply: FakeFwaiGatewayReply = { status: 410, body: { error: "code_expired" } };
    const t = setup((request) =>
      request.path === "/v1/auth/password/forgot"
        ? { status: 202, body: { sent: true } }
        : resetReply,
    );
    await t.session.start();
    const input = { email: "ada@example.test", code: "111111", newPassword: "new password" };

    expect(await t.session.resetPassword(input)).toEqual({
      _tag: "rejected",
      error: "The code expired. Send a new code.",
      resendCode: true,
    });
    resetReply = { status: 429, body: { error: "too_many_attempts" } };
    expect(await t.session.resetPassword(input)).toEqual({
      _tag: "rejected",
      error: "Too many incorrect codes. Send a new code.",
      resendCode: true,
    });

    expect(await t.session.sendPasswordResetCode(input.email)).toMatchObject({ _tag: "sent" });
    resetReply = { status: 204 };
    expect(await t.session.resetPassword({ ...input, code: "333333" })).toMatchObject({
      _tag: "reset",
    });
    expect(t.paths()).toEqual([
      "/v1/auth/password/reset",
      "/v1/auth/password/reset",
      "/v1/auth/password/forgot",
      "/v1/auth/password/reset",
    ]);
  });

  it("checks the new password before sending it and keeps the form on other failures", async () => {
    let reply: FakeFwaiGatewayReply | "transport-error" = "transport-error";
    const t = setup(() => reply);
    await t.session.start();
    const input = { email: "ada@example.test", code: "111111", newPassword: "new password" };

    expect(await t.session.resetPassword({ ...input, newPassword: "short" })).toEqual({
      _tag: "rejected",
      error: "Use at least 8 characters for the password.",
      resendCode: false,
    });
    expect(await t.session.resetPassword({ ...input, code: " " })).toMatchObject({
      error: "Fill in every field.",
    });
    expect(t.paths()).toEqual([]);
    expect(await t.session.resetPassword(input)).toEqual({
      _tag: "rejected",
      error: "Could not reach the fwai account server. Try again.",
      resendCode: false,
    });
    reply = { status: 400, body: { error: "weak_password" } };
    expect(await t.session.resetPassword(input)).toMatchObject({
      error: "Use at least 8 characters for the password.",
      resendCode: false,
    });
  });
});
