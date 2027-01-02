import type { FwaiAttestationReport, OrchestrationV2ProviderThread } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe, expect, it } from "vite-plus/test";

import {
  FWAI_PERSONAL_QUOTA_ID,
  formatProjectQuota,
  fwaiGatewayRouteOf,
  fwaiSignInAgainNotice,
  hasFwaiGatewayQuota,
  organizationQuotaFromResponse,
  quotaProjectName,
  quotaProjectsWith,
  readFwaiGatewayQuota,
  runFwaiGatewayAccountClientAction,
  syncFwaiEnvironmentAttestation,
  threadRoutesThroughGateway,
} from "./fwaiGateway.ts";

const thread = (driver: string, modelProviderId?: string) =>
  ({
    driver,
    ...(modelProviderId === undefined ? {} : { nativeMetadata: { modelProviderId } }),
  }) as unknown as OrchestrationV2ProviderThread;

describe("fwaiGatewayRouteOf", () => {
  it("reads the provider a Codex thread started on", () => {
    expect(fwaiGatewayRouteOf(thread("codex", "fwai_gateway"))).toBe("gateway");
    expect(fwaiGatewayRouteOf(thread("codex", "openai"))).toBe("direct");
  });

  it("claims nothing for other providers or threads from before the provider was recorded", () => {
    expect(fwaiGatewayRouteOf(thread("claudeAgent", "fwai_gateway"))).toBeNull();
    expect(fwaiGatewayRouteOf(thread("codex"))).toBeNull();
    expect(fwaiGatewayRouteOf(undefined)).toBeNull();
  });
});

describe("threadRoutesThroughGateway", () => {
  const on = { fwaiGatewayEnabled: true, fwaiGatewayClaude: true, fwaiGatewayCodex: false };

  it("follows the per-provider switch, and Codex threads keep their starting route", () => {
    expect(threadRoutesThroughGateway(on, { driver: "claudeAgent", codexRoute: null })).toBe(true);
    expect(threadRoutesThroughGateway(on, { driver: "codex", codexRoute: null })).toBe(false);
    expect(threadRoutesThroughGateway(on, { driver: "codex", codexRoute: "gateway" })).toBe(true);
  });

  it("routes nothing while the gateway is off", () => {
    const off = { ...on, fwaiGatewayEnabled: false };
    expect(threadRoutesThroughGateway(off, { driver: "codex", codexRoute: "gateway" })).toBe(false);
  });
});

describe("syncFwaiEnvironmentAttestation", () => {
  const registrationFor = (publicKey: string) => ({
    environmentId: "env-1",
    publicKey,
    name: "laptop",
  });

  const harness = (replies: Array<{ status: number; body: unknown }>, signedIn = true) => {
    const posted: unknown[] = [];
    const reports: FwaiAttestationReport[] = [];
    const keys = ["key-1", "key-2"];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        if (request.body._tag === "Uint8Array") {
          posted.push({
            url: request.url,
            body: JSON.parse(new TextDecoder().decode(request.body.body)),
          });
        }
        const reply = replies.shift() ?? { status: 500, body: {} };
        return HttpClientResponse.fromWeb(request, Response.json(reply.body, reply));
      }),
    );
    const options = {
      gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
      getAccessToken: async () => (signedIn ? "account-token" : null),
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    };
    const environment = {
      accountId: "account-1",
      registration: async (input: { readonly accountId?: string }) =>
        input.accountId === "account-1" ? registrationFor(keys[0]!) : null,
      report: async (report: FwaiAttestationReport) => {
        reports.push(report);
        if (report.outcome.status === "key-rejected") keys.shift();
      },
    };
    return { posted, reports, run: () => syncFwaiEnvironmentAttestation(options, environment) };
  };

  it("registers the environment's key with the account and reports the expiry", async () => {
    const h = harness([
      {
        status: 200,
        body: {
          kid: "k",
          environment_id: "env-1",
          expires_at: "2026-12-25T00:00:00Z",
          status: "current",
        },
      },
    ]);
    await h.run();
    expect(h.posted).toEqual([
      {
        url: "https://gateway.test/v1/me/fwai/environments",
        body: { environment_id: "env-1", public_key: "key-1", name: "laptop" },
      },
    ]);
    expect(h.reports).toEqual([
      {
        accountId: "account-1",
        publicKey: "key-1",
        outcome: { status: "registered", expiresAt: "2026-12-25T00:00:00Z" },
      },
    ]);
  });

  it.each(["key_revoked", "key_in_use"])(
    "replaces a key rejected with %s and registers the new one in the same connect",
    async (code) => {
      const h = harness([
        { status: 409, body: { error: code } },
        {
          status: 200,
          body: {
            kid: "k2",
            environment_id: "env-1",
            expires_at: "2026-12-25T00:00:00Z",
            status: "current",
          },
        },
      ]);
      await h.run();
      expect(h.reports.map((report) => [report.publicKey, report.outcome.status])).toEqual([
        ["key-1", "key-rejected"],
        ["key-2", "registered"],
      ]);
    },
  );

  it("does not take a key kept in its grace period for a registration", async () => {
    const h = harness([
      {
        status: 200,
        body: {
          kid: "k",
          environment_id: "env-1",
          expires_at: "2026-12-25T00:00:00Z",
          status: "grace",
        },
      },
    ]);
    await h.run();
    expect(h.reports).toEqual([]);
  });

  it("asks the account to sign in again on sign_in_again, and clears once a session may register", async () => {
    fwaiSignInAgainNotice.clear();
    const refused = harness([{ status: 403, body: { error: "sign_in_again" } }]);
    await refused.run();
    expect(refused.reports).toEqual([]);
    expect(fwaiSignInAgainNotice.get()).toBe(true);

    // A plain scope refusal is not the account's to fix, so the notice stays as it was.
    await harness([{ status: 403, body: { error: "insufficient_scope", scope: "fwai" } }]).run();
    expect(fwaiSignInAgainNotice.get()).toBe(true);

    // After signing in again the new session registers and the notice goes away.
    const renewed = harness([
      {
        status: 200,
        body: {
          kid: "k",
          environment_id: "env-1",
          expires_at: "2026-12-25T00:00:00Z",
          status: "current",
        },
      },
    ]);
    await renewed.run();
    expect(renewed.reports).toHaveLength(1);
    expect(fwaiSignInAgainNotice.get()).toBe(false);
  });

  it("treats a gateway without the endpoint, or no account, as nothing to do", async () => {
    for (const reply of [
      { status: 404, body: { error: "not_found" } },
      // An account session from before the scope split, or a device-code session, may not register.
      { status: 403, body: { error: "insufficient_scope" } },
      { status: 400, body: { error: "invalid_request" } },
    ]) {
      const refused = harness([reply]);
      await refused.run();
      expect(refused.posted).toHaveLength(1);
      expect(refused.reports).toEqual([]);
    }

    const signedOut = harness([], false);
    await signedOut.run();
    expect(signedOut.posted).toEqual([]);
    expect(signedOut.reports).toEqual([]);
  });
});

describe("organizationQuotaFromResponse", () => {
  const project = {
    id: "proj-a",
    name: "Alpha",
    member: true,
    has_allowance: true,
    five_hour: { used_percent: 12 },
    week: { used_percent: 40 },
  };

  it("reads a gateway that predates personal plans as projects only", () => {
    const quota = organizationQuotaFromResponse({
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [project],
      current_project_id: "proj-a",
    });
    expect(quota).toEqual({
      organizationName: "Acme",
      currentProjectId: "proj-a",
      projects: [
        {
          id: "proj-a",
          kind: "project",
          name: "Alpha",
          usable: true,
          fiveHourPercent: 12,
          weeklyPercent: 40,
          exhausted: false,
        },
      ],
      personal: {
        id: FWAI_PERSONAL_QUOTA_ID,
        kind: "personal",
        name: "Personal plan",
        usable: false,
        fiveHourPercent: null,
        weeklyPercent: null,
        exhausted: false,
      },
    });
  });

  it("still lists a current or saved personal choice when the gateway sends no personal plan", () => {
    const quota = organizationQuotaFromResponse({
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [],
      current_project_id: null,
      effective_source: "personal",
    })!;
    expect(quota.currentProjectId).toBe(FWAI_PERSONAL_QUOTA_ID);
    expect(quota.projects.map((item) => [item.id, item.usable])).toEqual([
      [FWAI_PERSONAL_QUOTA_ID, false],
    ]);
    const older = organizationQuotaFromResponse({
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [],
    })!;
    expect(older.projects).toEqual([]);
    expect(quotaProjectsWith(older, FWAI_PERSONAL_QUOTA_ID).map((item) => item.id)).toEqual([
      FWAI_PERSONAL_QUOTA_ID,
    ]);
  });

  it("lists the personal plan after the projects when the account has one", () => {
    const quota = organizationQuotaFromResponse({
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [project],
      current_project_id: "proj-a",
      current_source: "organization",
      effective_source: "organization",
      organization_unavailable: null,
      personal: {
        has_allowance: true,
        five_hour: null,
        week: { used_percent: 100, exhausted: true },
      },
    });
    expect(quota?.currentProjectId).toBe("proj-a");
    expect(
      quota?.projects.map((item) => [item.id, item.kind, item.usable, item.exhausted]),
    ).toEqual([
      ["proj-a", "project", true, false],
      [FWAI_PERSONAL_QUOTA_ID, "personal", true, true],
    ]);
    expect(formatProjectQuota(quota!.projects[1]!)).toBe("Used up");
    expect(quotaProjectName(quota!.projects[1]!)).toBe("Personal plan");
  });

  it("makes the personal plan current when requests draw on it, even without an allowance", () => {
    const quota = organizationQuotaFromResponse({
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [{ ...project, has_allowance: false }],
      current_project_id: "proj-a",
      current_source: "organization",
      effective_source: "personal",
      organization_unavailable: "no_grants",
      personal: { has_allowance: false, week: { used_percent: 0 } },
    });
    expect(quota?.currentProjectId).toBe(FWAI_PERSONAL_QUOTA_ID);
    expect(quota?.projects.map((item) => [item.id, item.usable])).toEqual([
      ["proj-a", false],
      [FWAI_PERSONAL_QUOTA_ID, false],
    ]);
  });

  it("leaves out a personal plan the account has none of unless a saved choice names it", () => {
    const quota = organizationQuotaFromResponse({
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [project],
      current_project_id: "proj-a",
      current_source: "organization",
      effective_source: "organization",
      personal: { has_allowance: false, week: { used_percent: 0 } },
    })!;
    expect(quota.projects.map((item) => item.id)).toEqual(["proj-a"]);
    expect(quotaProjectsWith(quota, null, "proj-a").map((item) => item.id)).toEqual(["proj-a"]);
    expect(quotaProjectsWith(quota, FWAI_PERSONAL_QUOTA_ID).map((item) => item.id)).toEqual([
      "proj-a",
      FWAI_PERSONAL_QUOTA_ID,
    ]);
  });

  it("is null outside an organization", () => {
    expect(organizationQuotaFromResponse({ organization: null, projects: [] })).toBeNull();
  });
});

describe("hasFwaiGatewayQuota", () => {
  const clientFor = (
    replies: Readonly<Record<string, { readonly status: number; readonly body: unknown }>>,
    signedIn = true,
  ) => {
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const path = new URL(request.url).pathname;
        const reply = replies[path] ?? { status: 500, body: { error: "unexpected" } };
        return HttpClientResponse.fromWeb(request, Response.json(reply.body, reply));
      }),
    );
    return {
      gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
      getAccessToken: async () => (signedIn ? "account-token" : null),
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    };
  };

  it("is false for a signed-out session or an account with neither plan nor organization quota", async () => {
    await expect(hasFwaiGatewayQuota(clientFor({}, false))).resolves.toBe(false);
    await expect(
      hasFwaiGatewayQuota(
        clientFor({
          "/v1/subscription": { status: 200, body: { subscription: { active: false } } },
          "/v1/me/organization": { status: 200, body: { organization: null, projects: [] } },
        }),
      ),
    ).resolves.toBe(false);
    await expect(
      hasFwaiGatewayQuota(
        clientFor({
          "/v1/subscription": { status: 200, body: { subscription: { active: false } } },
          "/v1/me/organization": {
            status: 200,
            body: {
              organization: { id: "org-1", name: "Acme", role: "member" },
              projects: [{ id: "proj-a", name: "Alpha", member: true, has_allowance: false }],
              personal: { has_allowance: false },
            },
          },
        }),
      ),
    ).resolves.toBe(false);
  });

  it("is true with an active personal subscription or a usable organization project", async () => {
    await expect(
      hasFwaiGatewayQuota(
        clientFor({
          "/v1/subscription": { status: 200, body: { subscription: { active: true } } },
          "/v1/me/organization": { status: 200, body: { organization: null, projects: [] } },
        }),
      ),
    ).resolves.toBe(true);
    await expect(
      hasFwaiGatewayQuota(
        clientFor({
          "/v1/subscription": { status: 200, body: { subscription: { active: false } } },
          "/v1/me/organization": {
            status: 200,
            body: {
              organization: { id: "org-1", name: "Acme", role: "member" },
              projects: [{ id: "proj-a", name: "Alpha", member: true, has_allowance: true }],
            },
          },
        }),
      ),
    ).resolves.toBe(true);
  });

  it("rejects when the gateway fails so callers can retry rather than silently drop routing", async () => {
    await expect(
      hasFwaiGatewayQuota(
        clientFor({
          "/v1/subscription": { status: 502, body: { error: "bad_gateway" } },
          "/v1/me/organization": { status: 200, body: { organization: null, projects: [] } },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe("readFwaiGatewayQuota", () => {
  const plan = (active: boolean) => ({ subscription: { active } });
  const noOrganization = { status: 404, error: "not_org_member" };
  const project = (has_allowance: boolean) => ({
    organization: { id: "org-1", name: "Acme", role: "member" },
    projects: [{ id: "proj-a", name: "Alpha", member: true, has_allowance }],
  });
  /** Bodies by path; a failure is its status, or an error code with one. `stale` gets a 401. */
  const read = (subscription: unknown, organization: unknown, tokens: Array<string | null>) => {
    const http = HttpClient.make((request) =>
      request.headers.authorization === "Bearer offline"
        ? Effect.die("no network")
        : Effect.sync(() => {
            const body = request.url.endsWith("/v1/subscription") ? subscription : organization;
            const status =
              request.headers.authorization === "Bearer stale"
                ? 401
                : typeof body === "number"
                  ? body
                  : ((body as { readonly status?: number }).status ?? 200);
            return HttpClientResponse.fromWeb(
              request,
              Response.json(status === 401 ? { error: "invalid_token" } : body, { status }),
            );
          }),
    );
    return readFwaiGatewayQuota({
      gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
      getAccessToken: async () => tokens[0] ?? null,
      refreshAccessToken: async () => tokens[1] ?? null,
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    });
  };

  it.each([
    ["a plan", plan(true), noOrganization, ["token"], "available"],
    ["a plan, the organization unread", plan(true), 502, ["token"], "available"],
    ["an organization project", plan(false), project(true), ["token"], "available"],
    ["neither", plan(false), noOrganization, ["token"], "none"],
    ["a project without allowance", plan(false), project(false), ["token"], "none"],
    ["no plan, the organization unread", plan(false), 502, ["token"], "unknown"],
    ["no plan, a 404 of something else", plan(false), 404, ["token"], "unknown"],
    ["the plan unread", 502, noOrganization, ["token"], "unknown"],
    ["an answer it cannot read", plan(false), { projects: 1 }, ["token"], "unknown"],
    ["no network", plan(true), noOrganization, ["offline"], "unknown"],
    ["no session", plan(true), noOrganization, [null], "unknown"],
    ["an expired token", plan(false), noOrganization, ["stale", "token"], "none"],
    ["an ended session", plan(false), noOrganization, ["stale", null], "unknown"],
  ] as const)("%s", async (_label, subscription, organization, tokens, expected) => {
    expect(await read(subscription, organization, [...tokens])).toBe(expected);
  });
});

describe("runFwaiGatewayAccountClientAction", () => {
  const harness = (
    reply: (
      path: string,
      authorization: string | undefined,
    ) => { readonly status: number; readonly body: unknown },
    signedIn = true,
    refreshTo: string | null = null,
  ) => {
    const asked: Array<{ url: string; authorization: string | undefined }> = [];
    const refreshes: string[] = [];
    const http = HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        asked.push({
          url: url.pathname + url.search,
          authorization: request.headers.authorization,
        });
        const answer = reply(url.pathname, request.headers.authorization);
        return HttpClientResponse.fromWeb(request, Response.json(answer.body, answer));
      }),
    );
    const options = {
      gateway: { gatewayUrl: "https://gateway.test", clientId: "fwai" },
      getAccessToken: async () => (signedIn ? "account-token" : null),
      refreshAccessToken: async (staleToken: string) => {
        refreshes.push(staleToken);
        return refreshTo;
      },
      httpClient: Layer.succeed(HttpClient.HttpClient, http),
    };
    return { asked, options, refreshes };
  };
  const subscriptionPro = {
    status: 200,
    body: { subscription: { active: true, tier: "pro", label: "Pro" } },
  };
  const organizationAlpha = {
    status: 200,
    body: {
      organization: { id: "org-1", name: "Acme", role: "member" },
      projects: [
        {
          id: "proj-alpha",
          name: "Alpha",
          member: true,
          has_allowance: true,
          five_hour: { used_percent: 5 },
          week: { used_percent: 30, exhausted: false },
        },
      ],
      current_project_id: "proj-alpha",
    },
  };
  const alphaProject = {
    id: "proj-alpha",
    kind: "project",
    name: "Alpha",
    usable: true,
    fiveHourPercent: 5,
    weeklyPercent: 30,
    exhausted: false,
  };
  const quota = { action: "gateway_account", operation: "quota" } as const;

  it("reads the plan, its windows and the organization's project quota with the app's account", async () => {
    const { asked, options } = harness((path) => {
      if (path === "/v1/subscription") {
        return { status: 200, body: { subscription: { active: true, tier: "pro", label: "Pro" } } };
      }
      if (path === "/api/oauth/usage") {
        return {
          status: 200,
          body: {
            five_hour: { utilization: 12, resets_at: "2026-12-20T15:00:00Z" },
            seven_day: { utilization: 40, resets_at: "2026-12-24T00:00:00Z" },
          },
        };
      }
      return {
        status: 200,
        body: {
          organization: { id: "org-1", name: "Acme", role: "member" },
          projects: [
            {
              id: "proj-alpha",
              name: "Alpha",
              member: true,
              has_allowance: true,
              five_hour: { used_percent: 5 },
              week: { used_percent: 30, exhausted: false },
            },
          ],
          current_project_id: "proj-alpha",
        },
      };
    });
    expect(await runFwaiGatewayAccountClientAction(options, quota)).toEqual({
      type: "ok",
      result: {
        action: "gateway_account",
        quota: {
          plan: {
            planLabel: "Pro",
            fiveHourPercent: 12,
            weeklyPercent: 40,
            fiveHourResetsAt: "2026-12-20T15:00:00Z",
            weeklyResetsAt: "2026-12-24T00:00:00Z",
          },
          organization: {
            organizationName: "Acme",
            currentProjectId: "proj-alpha",
            projects: [
              {
                id: "proj-alpha",
                kind: "project",
                name: "Alpha",
                usable: true,
                fiveHourPercent: 5,
                weeklyPercent: 30,
                exhausted: false,
              },
            ],
          },
        },
      },
    });
    expect(asked.map((request) => request.url).sort()).toEqual([
      "/api/oauth/usage",
      "/v1/me/organization",
      "/v1/subscription",
    ]);
    expect(asked.every((request) => request.authorization === "Bearer account-token")).toBe(true);
  });

  it("lists colleagues as asked, and none outside an organization", async () => {
    const members = harness(() => ({
      status: 200,
      body: {
        members: [{ user_id: "u-1", username: "ada", role: "owner", project_ids: ["proj-alpha"] }],
        next_cursor: "cursor-2",
      },
    }));
    expect(
      await runFwaiGatewayAccountClientAction(members.options, {
        action: "gateway_account",
        operation: "colleagues",
        query: "ad",
        projectId: "proj-alpha",
        limit: 2,
        cursor: "cursor-1",
      }),
    ).toEqual({
      type: "ok",
      result: {
        action: "gateway_account",
        colleagues: {
          inOrganization: true,
          members: [{ userId: "u-1", username: "ada", role: "owner", projectIds: ["proj-alpha"] }],
          nextCursor: "cursor-2",
        },
      },
    });
    expect(members.asked.map((request) => request.url)).toEqual([
      "/v1/me/organization/members?q=ad&project_id=proj-alpha&limit=2&cursor=cursor-1",
    ]);

    const outside = harness(() => ({ status: 404, body: { error: "not_org_member" } }));
    expect(
      await runFwaiGatewayAccountClientAction(outside.options, {
        action: "gateway_account",
        operation: "colleagues",
      }),
    ).toEqual({
      type: "ok",
      result: {
        action: "gateway_account",
        colleagues: { inOrganization: false, members: [], nextCursor: null },
      },
    });
  });

  it("leaves out a part the gateway could not answer, as Settings does", async () => {
    const { options } = harness((path) => {
      if (path === "/v1/subscription") return subscriptionPro;
      if (path === "/api/oauth/usage") return { status: 503, body: { error: "unavailable" } };
      return organizationAlpha;
    });
    expect(await runFwaiGatewayAccountClientAction(options, quota)).toEqual({
      type: "ok",
      result: {
        action: "gateway_account",
        quota: {
          plan: {
            planLabel: "Pro",
            fiveHourPercent: null,
            weeklyPercent: null,
            fiveHourResetsAt: null,
            weeklyResetsAt: null,
          },
          organization: {
            organizationName: "Acme",
            currentProjectId: "proj-alpha",
            projects: [alphaProject],
          },
        },
      },
    });

    const nothing = harness(() => ({ status: 503, body: { error: "unavailable" } }));
    await expect(runFwaiGatewayAccountClientAction(nothing.options, quota)).rejects.toThrow(
      "fwai Gateway answered 503",
    );
    const forbidden = harness((path) =>
      path === "/v1/me/organization"
        ? { status: 403, body: { error: "insufficient_scope" } }
        : subscriptionPro,
    );
    await expect(runFwaiGatewayAccountClientAction(forbidden.options, quota)).rejects.toThrow(
      "refused this app's account session",
    );
  });

  it("lists the environment's saved personal plan even when it is not usable", async () => {
    const { options } = harness((path) =>
      path === "/v1/me/organization" ? organizationAlpha : subscriptionPro,
    );
    const outcome = await runFwaiGatewayAccountClientAction(options, {
      ...quota,
      projectId: FWAI_PERSONAL_QUOTA_ID,
    });
    expect(
      outcome.type === "ok" && outcome.result.action === "gateway_account"
        ? outcome.result.quota?.organization?.projects.map((project) => [
            project.id,
            project.usable,
          ])
        : null,
    ).toEqual([
      ["proj-alpha", true],
      [FWAI_PERSONAL_QUOTA_ID, false],
    ]);
  });

  it("refreshes the session once after a 401 and retries with the new token", async () => {
    const refreshed = harness(
      (path, authorization) =>
        authorization !== "Bearer fresh-token"
          ? { status: 401, body: { error: "invalid_token" } }
          : path === "/v1/me/organization"
            ? organizationAlpha
            : subscriptionPro,
      true,
      "fresh-token",
    );
    const outcome = await runFwaiGatewayAccountClientAction(refreshed.options, quota);
    expect(outcome.type).toBe("ok");
    expect(refreshed.refreshes).toEqual(["account-token"]);
    expect(
      refreshed.asked.filter((request) => request.authorization === "Bearer fresh-token"),
    ).toHaveLength(3);

    const colleagues = harness(
      (_path, authorization) =>
        authorization === "Bearer fresh-token"
          ? { status: 200, body: { members: [], next_cursor: null } }
          : { status: 401, body: { error: "invalid_token" } },
      true,
      "fresh-token",
    );
    expect(
      await runFwaiGatewayAccountClientAction(colleagues.options, {
        action: "gateway_account",
        operation: "colleagues",
      }),
    ).toEqual({
      type: "ok",
      result: {
        action: "gateway_account",
        colleagues: { inOrganization: true, members: [], nextCursor: null },
      },
    });

    const ended = harness(() => ({ status: 401, body: { error: "invalid_token" } }), true, null);
    await expect(runFwaiGatewayAccountClientAction(ended.options, quota)).rejects.toThrow(
      "Sign in to fwai again.",
    );
    expect(ended.refreshes).toEqual(["account-token"]);

    const stillRefused = harness(
      () => ({ status: 401, body: { error: "invalid_token" } }),
      true,
      "fresh-token",
    );
    await expect(runFwaiGatewayAccountClientAction(stillRefused.options, quota)).rejects.toThrow(
      "Sign in to fwai again.",
    );
    expect(stillRefused.refreshes).toEqual(["account-token"]);
  });

  it("fails clearly when signed out, refused, or in a build without a gateway", async () => {
    const signedOut = harness(() => ({ status: 200, body: {} }), false);
    await expect(runFwaiGatewayAccountClientAction(signedOut.options, quota)).rejects.toThrow(
      "Sign in to fwai in this app first.",
    );
    expect(signedOut.asked).toEqual([]);
    await expect(runFwaiGatewayAccountClientAction(null, quota)).rejects.toThrow(
      "no fwai account sign-in here",
    );
    const refused = harness(() => ({ status: 401, body: { error: "invalid_token" } }));
    await expect(runFwaiGatewayAccountClientAction(refused.options, quota)).rejects.toThrow(
      "refused this app's account session",
    );
  });
});
