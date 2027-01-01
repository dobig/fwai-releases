import type {
  FwaiAttestationRegistration,
  FwaiAttestationRegistrationInput,
  FwaiAttestationReport,
  FwaiClientAction,
  FwaiClientActionResponse,
  FwaiClientActionResult,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as FwaiGateway from "@t3tools/shared/fwaiGateway";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Layer from "effect/Layer";
import type * as HttpClient from "effect/http/HttpClient";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/**
 * Client side of fwai Gateway routing, shared by web and mobile: the signed-in account approves
 * an environment's sign-in, and reads plan and organization project quota for display.
 */
export interface FwaiGatewayClientOptions {
  readonly gateway: FwaiGateway.FwaiGatewayConfig;
  readonly getAccessToken: () => Promise<string | null>;
  readonly httpClient: Layer.Layer<HttpClient.HttpClient>;
  /** After a 401 on `staleToken`: a refreshed token, or null once the session has ended. */
  readonly refreshAccessToken?: (staleToken: string) => Promise<string | null>;
}

/** The provider id Codex threads routed through fwai Gateway start on (see the server's route). */
const CODEX_GATEWAY_PROVIDER_ID = "fwai_gateway";

export type FwaiGatewayThreadRoute = "gateway" | "direct";

/** Null for non-Codex threads and for Codex threads started before fwai recorded the provider. */
export function fwaiGatewayRouteOf(
  providerThread: OrchestrationV2ProviderThread | undefined,
): FwaiGatewayThreadRoute | null {
  if (providerThread?.driver !== "codex") return null;
  const providerId = providerThread.nativeMetadata?.modelProviderId;
  if (providerId === undefined) return null;
  return providerId === CODEX_GATEWAY_PROVIDER_ID ? "gateway" : "direct";
}

/**
 * Approves an environment's fwai Gateway sign-in code with this app's own account, so turning on
 * gateway routing never asks the user to sign in again. Rejects when no account is signed in.
 */
export async function approveFwaiDeviceCode(
  options: FwaiGatewayClientOptions,
  userCode: string,
): Promise<void> {
  const accessToken = await options.getAccessToken();
  if (accessToken === null) throw new Error("Sign in to fwai first.");
  await Effect.runPromise(
    FwaiGateway.approveDeviceCode(options.gateway, accessToken, userCode).pipe(
      Effect.provide(options.httpClient),
    ),
  );
}

let signInAgain = false;
const signInAgainListeners = new Set<() => void>();
const setSignInAgain = (value: boolean) => {
  if (signInAgain === value) return;
  signInAgain = value;
  for (const listener of signInAgainListeners) listener();
};

/**
 * True while the gateway refuses to register environment keys until this account signs in
 * again (its session predates device approval). The account card shows it; signing out clears it.
 */
export const fwaiSignInAgainNotice = {
  get: () => signInAgain,
  subscribe: (listener: () => void) => {
    signInAgainListeners.add(listener);
    return () => {
      signInAgainListeners.delete(listener);
    };
  },
  clear: () => setSignInAgain(false),
};

const linkListeners = new Map<string, Set<() => void>>();

/** An environment this app just linked or unlinked may now register its key under this account. */
export const fwaiEnvironmentLinked = {
  notify: (environmentId: string) => {
    for (const listener of linkListeners.get(environmentId) ?? []) listener();
  },
  subscribe: (environmentId: string, listener: () => void) => {
    const listeners = linkListeners.get(environmentId) ?? new Set();
    linkListeners.set(environmentId, listeners.add(listener));
    return () => {
      listeners.delete(listener);
    };
  },
};

/** The environment side of attestation key registration: the server's two RPCs. */
export interface FwaiAttestationEnvironment {
  readonly accountId: string;
  readonly registration: (
    input: FwaiAttestationRegistrationInput,
  ) => Promise<FwaiAttestationRegistration | null>;
  readonly report: (report: FwaiAttestationReport) => Promise<void>;
}

/**
 * Registers a connected environment's attestation key under this app's account (llm_gateway#760)
 * on every connect; a rejected key is replaced at once. Never throws: when the gateway cannot
 * register it (signed out, unreachable, no endpoint yet, 403) the environment sends no header.
 */
export async function syncFwaiEnvironmentAttestation(
  options: FwaiGatewayClientOptions,
  environment: FwaiAttestationEnvironment,
): Promise<void> {
  const { accountId } = environment;
  // A rejected key is replaced once per connect; the replacement registers on the second pass.
  for (let attempt = 0; attempt < 2; attempt++) {
    const accessToken = await options.getAccessToken();
    if (accessToken === null) return;
    const registration = await environment.registration({ accountId });
    if (registration === null) return;
    const result = await Effect.runPromise(
      FwaiGateway.registerEnvironmentKey(options.gateway, accessToken, registration).pipe(
        Effect.provide(options.httpClient),
        Effect.option,
      ),
    );
    if (Option.isNone(result)) return;
    if (result.value._tag === "SignInAgain") {
      setSignInAgain(true);
      return;
    }
    // Any other answer means the session itself may register.
    setSignInAgain(false);
    if (result.value._tag === "Registered") {
      await environment.report({
        accountId,
        publicKey: registration.publicKey,
        outcome: { status: "registered", expiresAt: result.value.expiresAt },
      });
      return;
    }
    if (result.value._tag === "NotCurrent") {
      // Only an old key in its grace period answers this; the environment keeps its current key.
      await Effect.runPromise(
        Effect.logWarning("fwai attestation: the gateway kept this key in a non-current state", {
          status: result.value.status,
        }),
      );
      return;
    }
    await environment.report({
      accountId,
      publicKey: registration.publicKey,
      outcome: { status: "key-rejected" },
    });
  }
}

export type { FwaiPlanSummary } from "@t3tools/shared/fwaiGateway";

/** The signed-in account's plan and quota use, or null when signed out or unreachable. */
export async function fetchFwaiPlanSummary(
  options: FwaiGatewayClientOptions,
): Promise<FwaiGateway.FwaiPlanSummary | null> {
  const accessToken = await options.getAccessToken();
  if (accessToken === null) return null;
  const exit = await Effect.runPromiseExit(
    Effect.all(
      [
        FwaiGateway.getSubscription(options.gateway, accessToken).pipe(Effect.option),
        FwaiGateway.getUsage(options.gateway, accessToken).pipe(Effect.option),
      ],
      { concurrency: 2 },
    ).pipe(Effect.provide(options.httpClient)),
  );
  if (exit._tag === "Failure") return null;
  const [subscription, usage] = exit.value;
  return FwaiGateway.fwaiPlanSummary(Option.getOrNull(subscription), Option.getOrNull(usage));
}

/**
 * Whether the signed-in account has usable model allowance on fwai Gateway: an active personal
 * plan or pack (`GET /v1/subscription`), or an organization project with an allowance
 * (`GET /v1/me/organization`). Rejects on transport or server failures so callers can retry.
 */
export async function hasFwaiGatewayQuota(options: FwaiGatewayClientOptions): Promise<boolean> {
  const accessToken = await options.getAccessToken();
  if (accessToken === null) return false;
  const [subscription, organization] = await Effect.runPromise(
    Effect.all(
      [
        FwaiGateway.getSubscription(options.gateway, accessToken),
        FwaiGateway.getOrganization(options.gateway, accessToken).pipe(Effect.option),
      ],
      { concurrency: 2 },
    ).pipe(Effect.provide(options.httpClient)),
  );
  if (subscription.subscription.active) return true;
  return Option.isSome(organization) && organizationAllows(organization.value);
}

const organizationAllows = (response: FwaiGateway.FwaiGatewayOrganizationResponse) =>
  FwaiGateway.organizationQuotaFromResponse(response)?.projects.some(({ usable }) => usable) ===
  true;

/** The gateway's answer for an account outside any organization; a bare 404 is not one. */
const isNotOrganizationMember = (error: FwaiGateway.FwaiGatewayError) =>
  error.status === 404 && error.code === "not_org_member";

export type FwaiGatewayQuota = "available" | "none" | "unknown";

/**
 * `hasFwaiGatewayQuota` for callers that act on its absence: `none` only when the gateway answered
 * for both the plan and the organization. Never rejects; anything it could not read is `unknown`.
 */
export async function readFwaiGatewayQuota(
  options: FwaiGatewayClientOptions,
): Promise<FwaiGatewayQuota> {
  const read = async (accessToken: string) => {
    const [plan, organization] = await Effect.runPromise(
      Effect.all(
        [
          Effect.result(FwaiGateway.getSubscription(options.gateway, accessToken)),
          FwaiGateway.getOrganization(options.gateway, accessToken).pipe(
            Effect.map(organizationAllows),
            Effect.catchIf(isNotOrganizationMember, () => Effect.succeed(false)),
            Effect.result,
          ),
        ],
        { concurrency: 2 },
      ).pipe(Effect.provide(options.httpClient)),
    );
    const allowed =
      (Result.isSuccess(plan) && plan.success.subscription.active) ||
      (Result.isSuccess(organization) && organization.success);
    const failures = [
      ...(Result.isFailure(plan) ? [plan.failure] : []),
      ...(Result.isFailure(organization) ? [organization.failure] : []),
    ];
    return {
      quota: allowed ? "available" : failures.length === 0 ? "none" : "unknown",
      unauthorized: failures.some((failure) => failure.status === 401),
    } as const;
  };
  try {
    const accessToken = await options.getAccessToken();
    if (accessToken === null) return "unknown";
    const first = await read(accessToken);
    if (first.quota !== "unknown" || !first.unauthorized) return first.quota;
    const refreshed = (await options.refreshAccessToken?.(accessToken)) ?? null;
    return refreshed === null ? "unknown" : (await read(refreshed)).quota;
  } catch {
    return "unknown";
  }
}

export {
  FWAI_PERSONAL_QUOTA_ID,
  type FwaiOrganizationQuota,
  type FwaiQuotaProject,
  organizationQuotaFromResponse,
} from "@t3tools/shared/fwaiGateway";

const FWAI_QUOTA_COPY = {
  personalPlan: msg({
    context: "the account's own fwai plan, not an organization project",
  })`Personal plan`,
  usedUp: msg({ context: "a quota window spent to its limit" })`Used up`,
};

/**
 * `quota.projects`, plus the personal plan when one of `selectedIds` (an environment or thread
 * choice) names it, so a saved choice still shows after the plan runs out.
 */
export function quotaProjectsWith(
  quota: FwaiGateway.FwaiOrganizationQuota,
  ...selectedIds: ReadonlyArray<string | null>
): ReadonlyArray<FwaiGateway.FwaiQuotaProject> {
  const { personal } = quota;
  if (quota.projects.includes(personal)) return quota.projects;
  return selectedIds.includes(FwaiGateway.FWAI_PERSONAL_QUOTA_ID)
    ? [...quota.projects, personal]
    : quota.projects;
}

/** The name a quota project shows: the project's own, or the translated personal plan. */
export function quotaProjectName(
  project: FwaiGateway.FwaiQuotaProject,
  resolve: M = mSource,
): string {
  return project.kind === "personal" ? resolve(FWAI_QUOTA_COPY.personalPlan) : project.name;
}

/** The account's organization projects and their quota use; null outside an organization. */
export async function fetchFwaiOrganizationQuota(
  options: FwaiGatewayClientOptions,
): Promise<FwaiGateway.FwaiOrganizationQuota | null> {
  const accessToken = await options.getAccessToken();
  if (accessToken === null) return null;
  const exit = await Effect.runPromiseExit(
    FwaiGateway.getOrganization(options.gateway, accessToken).pipe(
      Effect.provide(options.httpClient),
    ),
  );
  return exit._tag === "Failure" ? null : FwaiGateway.organizationQuotaFromResponse(exit.value);
}

/** A project's window use ("5h 12% · week 40%"), "Used up" once a window is spent. */
export function formatProjectQuota(
  project: {
    readonly fiveHourPercent: number | null;
    readonly weeklyPercent: number | null;
    readonly exhausted?: boolean;
  },
  resolve: M = mSource,
): string | null {
  if (project.exhausted === true) return resolve(FWAI_QUOTA_COPY.usedUp);
  const parts = [
    project.fiveHourPercent === null ? null : `5h ${Math.round(project.fiveHourPercent)}%`,
    project.weeklyPercent === null ? null : `week ${Math.round(project.weeklyPercent)}%`,
  ].filter((part): part is string => part !== null);
  return parts.length === 0 ? null : parts.join(" · ");
}

export type FwaiRoutedDriver = "claudeAgent" | "codex";

/** Whether a thread's requests go through fwai Gateway under the environment's settings. */
export function threadRoutesThroughGateway(
  settings: {
    readonly fwaiGatewayEnabled: boolean;
    readonly fwaiGatewayClaude: boolean;
    readonly fwaiGatewayCodex: boolean;
  },
  thread: { readonly driver: string; readonly codexRoute: FwaiGatewayThreadRoute | null },
): boolean {
  if (!settings.fwaiGatewayEnabled) return false;
  if (thread.driver === "claudeAgent") return settings.fwaiGatewayClaude;
  if (thread.driver === "codex") {
    // A Codex thread keeps the provider it started on; before it starts it follows the switch.
    return thread.codexRoute === null ? settings.fwaiGatewayCodex : thread.codexRoute === "gateway";
  }
  return false;
}

type FwaiClientActionOutcome = FwaiClientActionResponse["outcome"];
type FwaiGatewayAccountRequest = Extract<FwaiClientAction, { readonly action: "gateway_account" }>;

const isGatewayError = Schema.is(FwaiGateway.FwaiGatewayError);

const SIGN_IN_AGAIN = "fwai Gateway refused this app's account session. Sign in to fwai again.";

const gatewayAccountError = (error: unknown): Error => {
  if (!isGatewayError(error)) return error instanceof Error ? error : new Error(String(error));
  if (error.status === 401 || error.status === 403) return new Error(SIGN_IN_AGAIN);
  return new Error(
    error.status === undefined
      ? "Could not reach fwai Gateway. Try again."
      : `fwai Gateway answered ${error.status}${error.code ? ` (${error.code})` : ""}.`,
  );
};

type FwaiGatewayAccountResult = Extract<
  FwaiClientActionResult,
  { readonly action: "gateway_account" }
>;

const refusesSession = (error: FwaiGateway.FwaiGatewayError) =>
  error.status === 401 || error.status === 403;

/**
 * As Settings: each part is read on its own and a failed one is left out (null), unless the
 * gateway refused the session or nothing could be read.
 */
const readQuota = Effect.fn("FwaiGatewayAccount.readQuota")(function* (
  gateway: FwaiGateway.FwaiGatewayConfig,
  accessToken: string,
  savedProjectId: string | null,
) {
  const [subscription, usage, organization] = yield* Effect.all(
    [
      Effect.exit(FwaiGateway.getSubscription(gateway, accessToken)),
      Effect.exit(FwaiGateway.getUsage(gateway, accessToken)),
      Effect.exit(FwaiGateway.getOrganization(gateway, accessToken)),
    ],
    { concurrency: 3 },
  );
  const exits: ReadonlyArray<Exit.Exit<unknown, FwaiGateway.FwaiGatewayError>> = [
    subscription,
    usage,
    organization,
  ];
  const failures = exits.filter((exit) => Exit.isFailure(exit));
  const refused = failures.find((exit) => {
    const error = Option.getOrUndefined(Exit.findErrorOption(exit));
    return error !== undefined && refusesSession(error);
  });
  if (refused !== undefined) return yield* Effect.failCause(refused.cause);
  const [first] = failures;
  if (failures.length === 3 && first !== undefined) return yield* Effect.failCause(first.cause);
  const success = <A>(exit: Exit.Exit<A, unknown>) => (Exit.isSuccess(exit) ? exit.value : null);
  const organizationResponse = success(organization);
  const quota =
    organizationResponse === null
      ? null
      : FwaiGateway.organizationQuotaFromResponse(organizationResponse);
  return {
    action: "gateway_account" as const,
    quota: {
      plan: FwaiGateway.fwaiPlanSummary(success(subscription), success(usage)),
      organization:
        quota === null
          ? null
          : {
              organizationName: quota.organizationName,
              currentProjectId: quota.currentProjectId,
              projects: quotaProjectsWith(quota, savedProjectId),
            },
    },
  };
});

const readColleagues = (
  gateway: FwaiGateway.FwaiGatewayConfig,
  accessToken: string,
  request: FwaiGatewayAccountRequest,
) =>
  FwaiGateway.listOrganizationMembers(gateway, accessToken, {
    ...(request.query === undefined ? {} : { q: request.query }),
    ...(request.projectId === undefined ? {} : { projectId: request.projectId }),
    ...(request.limit === undefined ? {} : { limit: request.limit }),
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
  }).pipe(
    Effect.map((page) => ({
      inOrganization: true,
      members: page.members.map((member) => ({
        userId: member.user_id,
        username: member.username,
        role: member.role,
        projectIds: member.project_ids,
      })),
      nextCursor: page.next_cursor,
    })),
    Effect.catchIf(isNotOrganizationMember, () =>
      Effect.succeed({ inOrganization: false, members: [], nextCursor: null }),
    ),
    Effect.map((colleagues) => ({ action: "gateway_account" as const, colleagues })),
  );

const NO_ACCOUNT_SIGN_IN =
  "This app has no fwai account sign-in here (a build without fwai Gateway, or a local or LAN address). Ask from a fwai app signed in to the account.";

/**
 * The signed-in account's plan and organization quota, or its organization's members, read with
 * this app's own account session for the agent of a run this app started. A 401 refreshes the
 * session once and retries.
 */
export async function runFwaiGatewayAccountClientAction(
  options: FwaiGatewayClientOptions | null,
  request: FwaiGatewayAccountRequest,
): Promise<FwaiClientActionOutcome> {
  if (options === null) throw new Error(NO_ACCOUNT_SIGN_IN);
  const accessToken = await options.getAccessToken();
  if (accessToken === null) throw new Error("Sign in to fwai in this app first.");
  const attempt = (token: string) => {
    const read: Effect.Effect<
      FwaiGatewayAccountResult,
      FwaiGateway.FwaiGatewayError,
      HttpClient.HttpClient
    > =
      request.operation === "quota"
        ? readQuota(options.gateway, token, request.projectId ?? null)
        : readColleagues(options.gateway, token, request);
    return Effect.runPromiseExit(read.pipe(Effect.provide(options.httpClient)));
  };
  let exit = await attempt(accessToken);
  const unauthorized = (candidate: typeof exit) =>
    Exit.isFailure(candidate) &&
    Option.getOrUndefined(Exit.findErrorOption(candidate))?.status === 401;
  if (unauthorized(exit) && options.refreshAccessToken !== undefined) {
    let refreshed: string | null;
    try {
      refreshed = await options.refreshAccessToken(accessToken);
    } catch (error) {
      throw gatewayAccountError(error);
    }
    if (refreshed === null) throw new Error(SIGN_IN_AGAIN);
    exit = await attempt(refreshed);
  }
  if (Exit.isFailure(exit)) {
    throw gatewayAccountError(
      Option.getOrUndefined(Exit.findErrorOption(exit)) ?? Cause.squash(exit.cause),
    );
  }
  return { type: "ok", result: exit.value };
}
