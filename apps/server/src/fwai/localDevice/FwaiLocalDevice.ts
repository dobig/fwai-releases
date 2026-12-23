import {
  EnvironmentId,
  type FwaiLocalCloudConnection,
  type FwaiLocalCloudDisconnectReason,
  type FwaiLocalDeviceInfo,
  type FwaiLocalDeviceState,
  type FwaiLocalDeviceStatus,
  type FwaiLocalExecAuditListInput,
  type FwaiLocalExecAuditListResult,
  type FwaiLocalSyncedFolder,
  FwaiLocalDeviceId,
  FWAI_LOCAL_EXEC_CHANNEL_RPCS,
  FWAI_LOCAL_EXEC_WS_METHODS as M,
  FWAI_NOTIFICATION_CHANNEL_RPCS,
  FWAI_SYNC_CHANNEL_RPCS,
  FWAI_SYNC_MANAGE_CHANNEL_RPCS,
  FwaiLocalExecRpcError,
  FwaiSyncRpcError,
} from "@t3tools/contracts";
import * as CloudLink from "@t3tools/shared/fwaiCloudLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { RpcClient, type RpcClientError, RpcGroup, RpcSerialization } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import packageJson from "../../../package.json" with { type: "json" };
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as FwaiGatewayAuth from "../../fwaiGateway/FwaiGatewayAuth.ts";
import * as Settings from "../../serverSettings.ts";
import * as CnEdgeSocket from "../cnEdgeSocket.ts";
import { fwaiCloudLinkConfig } from "../fwaiPublicConfig.ts";
import { linkGraceMs } from "../localExec/linkGrace.ts";
import * as LocalCommandRunner from "./LocalCommandRunner.ts";
import * as LocalExecAgent from "./localExecAgent.ts";
import * as LocalExecAuditLog from "./LocalExecAuditLog.ts";
import * as Platform from "./platform.ts";
import * as ShellCommandRunner from "./shellCommandRunner.ts";

const DEVICE_ID_SECRET = "fwai-local-device-id";
const DPOP_KEY_SECRET = "fwai-cloud-link-dpop-key";

const SOCKET_OPEN_TIMEOUT = Duration.seconds(20);
const AWAITING_APPROVAL_RETRY = Duration.seconds(5);
const NO_ENVIRONMENT_RETRY = Duration.minutes(1);
const FIRST_RETRY = Duration.seconds(2);
const MAX_RETRY = Duration.minutes(1);
/** A link that stayed up this long starts over at the first retry delay. */
const STABLE_AFTER = Duration.minutes(1);
const MIN_RENEW_AFTER = Duration.seconds(30);

/**
 * The local server's own computer and its link to the account's cloud environment:
 * the identity the cloud knows this computer by, and one connection that local execution and,
 * later, sync share. Only a desktop's local server links; elsewhere every call is `unavailable`.
 */
export class FwaiLocalDevice extends Context.Service<
  FwaiLocalDevice,
  {
    readonly state: Effect.Effect<FwaiLocalDeviceState, FwaiLocalExecRpcError>;
    /** The state now, then on every change. */
    readonly changes: Stream.Stream<FwaiLocalDeviceState, FwaiLocalExecRpcError>;
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<FwaiLocalDeviceState, FwaiLocalExecRpcError>;
    /** This computer's id; null where the server does not link (not a desktop's). */
    readonly deviceId: FwaiLocalDeviceId | null;
    /** The live link now, then on every change; null while not connected. */
    readonly links: Stream.Stream<FwaiCloudLinkHandle | null>;
    /**
     * The signed-in account's cloud environment as last found, kept across drops; null signed out
     * or before it is known.
     */
    readonly accountEnvironment: Stream.Stream<EnvironmentId | null>;
    /** The folders cloud sync keeps here, reported in the device's status. */
    readonly setSyncedFolders: (
      folders: ReadonlyArray<FwaiLocalSyncedFolder>,
    ) => Effect.Effect<void>;
    /** How cloud sync re-reads a synced folder around a local command; set by FwaiLocalSync. */
    readonly setSyncRescan: (rescan: LocalExecAgent.SyncRescan) => Effect.Effect<void>;
    /** This computer's audit log of commands from cloud environments, newest first. */
    readonly auditList: (
      input: FwaiLocalExecAuditListInput,
    ) => Effect.Effect<FwaiLocalExecAuditListResult, FwaiLocalExecRpcError>;
  }
>()("t3/fwai/localDevice/FwaiLocalDevice") {}

export type FwaiCloudChannelClient = RpcClient.FromGroup<
  typeof CloudChannelGroup,
  RpcClientError.RpcClientError
>;

/** One connected link to the account's cloud environment, until it drops. */
export interface FwaiCloudLinkHandle {
  readonly environmentId: EnvironmentId;
  readonly deviceId: FwaiLocalDeviceId;
  /** Local execution's, cloud sync's and notifications' methods on the environment, over the link. */
  readonly client: FwaiCloudChannelClient;
  /** The environment's sync agent socket URL with a fresh ticket, for one Mutagen connection. */
  readonly syncAgentUrl: Effect.Effect<string, CloudLink.FwaiCloudLinkRequestError>;
}

/** A random v4 UUID from 16 stored bytes, so the id survives restarts and sign-ins. */
export function deviceIdFromBytes(bytes: Uint8Array): FwaiLocalDeviceId {
  const b = Uint8Array.from(bytes.slice(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (value) => value.toString(16).padStart(2, "0")).join("");
  return FwaiLocalDeviceId.make(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
}

/** Why one attempt to link ended, and how long until the next. */
class LinkStop extends Schema.TaggedError<LinkStop>()("LinkStop", {
  reason: Schema.Literals([
    "gateway-routing-off",
    "signed-out",
    "no-cloud-environment",
    "awaiting-device-approval",
    "network",
    "error",
  ]),
  message: Schema.String,
  environmentId: Schema.optional(Schema.String),
}) {}

const isLinkStop = Schema.is(LinkStop);
const isRequestError = Schema.is(CloudLink.FwaiCloudLinkRequestError);
const isTokenUnavailable = Schema.is(FwaiGatewayAuth.FwaiGatewayTokenUnavailableError);

/** Maps a failed step to what the desktop shows. */
export function classifyLinkFailure(cause: unknown): LinkStop {
  if (isLinkStop(cause)) return cause;
  if (isTokenUnavailable(cause)) {
    return cause.reason === "signed-out"
      ? new LinkStop({ reason: "signed-out", message: cause.message })
      : new LinkStop({ reason: "error", message: cause.message });
  }
  if (isRequestError(cause)) {
    if (CloudLink.isFwaiCloudLinkApprovalPending(cause)) {
      return new LinkStop({
        reason: "awaiting-device-approval",
        message: "Waiting for this computer to be approved in the cloud environment.",
      });
    }
    if (cause.status === undefined || cause.status >= 500) {
      return new LinkStop({ reason: "network", message: cause.message });
    }
    return new LinkStop({ reason: "error", message: cause.message });
  }
  return new LinkStop({
    reason: "error",
    message: cause instanceof Error ? cause.message : "Could not reach the cloud environment.",
  });
}

const retryDelay = (stop: LinkStop, failures: number): Duration.Duration => {
  switch (stop.reason) {
    case "awaiting-device-approval":
      return AWAITING_APPROVAL_RETRY;
    case "no-cloud-environment":
      return NO_ENVIRONMENT_RETRY;
    default:
      return Duration.min(Duration.times(FIRST_RETRY, 2 ** Math.min(failures, 10)), MAX_RETRY);
  }
};

const CloudChannelGroup = RpcGroup.make(
  ...FWAI_LOCAL_EXEC_CHANNEL_RPCS,
  ...FWAI_SYNC_CHANNEL_RPCS,
  ...FWAI_NOTIFICATION_CHANNEL_RPCS,
  ...FWAI_SYNC_MANAGE_CHANNEL_RPCS,
);

/** What approvers in the cloud environment see as this device's OS. */
const OS_LABELS = { macos: "macOS", windows: "Windows", linux: "Linux" } as const;

interface LinkTarget {
  readonly routing: boolean;
  /** The gateway account, or null while signed out. */
  readonly account: string | null;
}

const unavailable = (message: string) =>
  new FwaiLocalExecRpcError({ code: "unavailable", message });

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const adapter =
    (yield* Platform.PlatformAdapterOverride) ?? Platform.adapterFor(yield* HostProcess.Platform);
  if (config.mode !== "desktop" || adapter === null) {
    const refused = unavailable("Only the desktop app's local environment links to the cloud.");
    return FwaiLocalDevice.of({
      state: Effect.fail(refused),
      changes: Stream.fail(refused),
      setEnabled: Effect.fn("FwaiLocalDevice.setEnabled")(function* (_enabled: boolean) {
        return yield* refused;
      }),
      deviceId: null,
      links: Stream.make(null),
      accountEnvironment: Stream.make(null),
      setSyncedFolders: Effect.fn("FwaiLocalDevice.setSyncedFolders")(function* () {}),
      setSyncRescan: Effect.fn("FwaiLocalDevice.setSyncRescan")(function* () {}),
      auditList: Effect.fn("FwaiLocalDevice.auditList")(function* (_input) {
        return yield* refused;
      }),
    });
  }

  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const runner = yield* LocalCommandRunner.LocalCommandRunner;
  const auditLog = yield* LocalExecAuditLog.LocalExecAuditLog;
  const settings = yield* Settings.ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const gateway = yield* FwaiGatewayAuth.FwaiGatewayAuth;
  const power = yield* HostPowerMonitor.HostPowerMonitor;
  const httpClient = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // A malformed URL is the same as none: this build cannot reach a cloud environment.
  const linkConfig = yield* fwaiCloudLinkConfig.pipe(
    Effect.orElseSucceed(() => ({ cloudUrl: null, relayUrl: null })),
  );
  const osLabel = OS_LABELS[adapter.platform];

  const description = yield* adapter.describe.pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.option,
  );
  const deviceId = deviceIdFromBytes(
    yield* secrets.getOrCreateRandom(DEVICE_ID_SECRET, 16).pipe(Effect.orDie),
  );
  const environmentId = yield* serverEnvironment.getEnvironmentId;
  const device: FwaiLocalDeviceInfo | null = Option.match(description, {
    onNone: () => null,
    onSome: (host) => ({
      deviceId,
      name: host.name,
      environmentId,
      platform: adapter.platform,
      osVersion: host.osVersion,
      arch: host.arch,
      shell: host.shell,
      appVersion: packageJson.version,
    }),
  });

  /**
   * The computer goes by its local environment's name, as the user sees it in fwai and may rename
   * it there; the system's own name only while that is empty.
   */
  const nameNow = serverEnvironment.getDescriptor.pipe(
    Effect.map((descriptor) => {
      const label = descriptor.label.trim().slice(0, 256).trim();
      return label.length > 0 ? label : (device?.name ?? label);
    }),
  );
  const deviceNow = Effect.map(nameNow, (name) => (device === null ? null : { ...device, name }));

  const key = yield* Effect.gen(function* () {
    const stored = yield* secrets.getOrCreateRandom(DPOP_KEY_SECRET, 32);
    const existing = CloudLink.fwaiDpopKeyFromPrivate(stored);
    if (existing !== null) return existing;
    const fresh = CloudLink.generateFwaiDpopPrivateKey();
    yield* secrets.set(DPOP_KEY_SECRET, fresh);
    return CloudLink.fwaiDpopKeyFromPrivate(fresh)!;
  }).pipe(Effect.orDie);

  const prove: CloudLink.FwaiDpopProver = Effect.fn("FwaiLocalDevice.prove")(function* (input) {
    const now = yield* Clock.currentTimeMillis;
    return CloudLink.signFwaiDpopProof({
      key,
      ...input,
      jti: yield* random.uuidV4(),
      issuedAtSeconds: Math.floor(now / 1_000),
    });
  });

  const disconnected = (
    reason: FwaiLocalCloudDisconnectReason,
    message: string | null,
    environmentId: EnvironmentId | null,
  ) =>
    Effect.map(DateTime.now, (now): FwaiLocalCloudConnection => ({
      status: "disconnected",
      environmentId,
      reason,
      message,
      since: DateTime.formatIso(now),
    }));

  const connection = yield* SubscriptionRef.make<FwaiLocalCloudConnection>(
    yield* disconnected("gateway-routing-off", null, null),
  );
  const setConnection = (next: FwaiLocalCloudConnection) =>
    SubscriptionRef.update(connection, (current) =>
      current.status === next.status &&
      current.environmentId === next.environmentId &&
      current.reason === next.reason &&
      current.message === next.message
        ? current
        : next,
    );
  const environmentIdNow = SubscriptionRef.get(connection).pipe(
    Effect.map((current) => current.environmentId),
  );
  const link = yield* SubscriptionRef.make<FwaiCloudLinkHandle | null>(null);
  const syncedFolders = yield* SubscriptionRef.make<ReadonlyArray<FwaiLocalSyncedFolder>>([]);
  const syncRescan = yield* Ref.make<LocalExecAgent.SyncRescan>(() =>
    Effect.fail(new FwaiSyncRpcError({ message: "Cloud sync is not running on this computer." })),
  );
  const running = yield* SubscriptionRef.make(0);
  // Outlives each link, so a drop does not end a running command at once (linkGrace.ts).
  const executions = yield* LocalExecAgent.makeExecutions({
    running,
    graceMs: yield* linkGraceMs,
  });
  /** What the cloud is told: the switch, the folders cloud sync keeps here and the name. */
  const enabledNow = settings.getSettings.pipe(
    Effect.map((current) => current.fwaiLocalExecEnabled),
    Effect.orElseSucceed(() => false),
  );
  const switchAndName = <E>(enabled: Effect.Effect<boolean, E>) =>
    Effect.all({ enabled, name: nameNow });
  // A rename is a settings change; the name is read back from the environment's descriptor.
  const switchAndNameChanges = Stream.concat(
    Stream.fromEffect(switchAndName(enabledNow)),
    settings.streamChanges.pipe(
      Stream.mapEffect((current) => switchAndName(Effect.succeed(current.fwaiLocalExecEnabled))),
    ),
  );
  const deviceStatus = Effect.zipWith(
    switchAndName(enabledNow),
    SubscriptionRef.get(syncedFolders),
    ({ enabled, name }, folders): FwaiLocalDeviceStatus => ({
      enabled,
      syncedFolders: folders,
      name,
    }),
  );
  const deviceStatusChanges = Stream.zipLatest(
    switchAndNameChanges,
    SubscriptionRef.changes(syncedFolders),
  ).pipe(
    Stream.map(([{ enabled, name }, folders]): FwaiLocalDeviceStatus => ({
      enabled,
      syncedFolders: folders,
      name,
    })),
  );

  /** Runs `use` with the gateway token; on a 401 refreshes it once and runs again. */
  const withGatewayToken = Effect.fn("FwaiLocalDevice.withGatewayToken")(function* <A, E, R>(
    use: (token: string) => Effect.Effect<A, E, R>,
  ) {
    const token = yield* gateway.accessToken;
    return yield* use(token).pipe(
      Effect.catchIf(
        (error) => isRequestError(error) && error.status === 401,
        () => gateway.refreshAfterUnauthorized(token).pipe(Effect.flatMap(use)),
      ),
    );
  });

  /** One link: find the environment, connect through the relay, hold the socket until it drops. */
  const attempt = (onConnected: Effect.Effect<void>, account: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cloudUrl = linkConfig.cloudUrl;
        const relayUrl = linkConfig.relayUrl;
        if (cloudUrl === null || relayUrl === null) {
          return yield* new LinkStop({
            reason: "no-cloud-environment",
            message: "This build has no cloud environment service.",
          });
        }
        const linkedDevice = yield* deviceNow;
        if (linkedDevice === null) {
          return yield* new LinkStop({
            reason: "error",
            message: "Cloud environments cannot use this computer yet.",
          });
        }
        yield* setConnection({
          status: "connecting",
          environmentId: yield* environmentIdNow,
          reason: null,
          message: null,
          since: DateTime.formatIso(yield* DateTime.now),
        });

        const cloud = yield* withGatewayToken((token) =>
          CloudLink.fetchCloudEnvironment({ cloudUrl, gatewayAccessToken: token }),
        );
        if (!cloud.environmentId || cloud.state !== "running") {
          return yield* new LinkStop({
            reason: "no-cloud-environment",
            message:
              cloud.state === "none"
                ? "This account has no cloud environment."
                : `The cloud environment is ${cloud.state}.`,
          });
        }
        const environmentId = EnvironmentId.make(cloud.environmentId);
        const stopIn = (cause: unknown) => {
          const stop = classifyLinkFailure(cause);
          return new LinkStop({ ...stop, environmentId });
        };

        const linked = yield* Effect.gen(function* () {
          const relay = yield* withGatewayToken((token) =>
            CloudLink.exchangeRelayToken({ relayUrl, gatewayAccessToken: token, prove }),
          );
          const connected = yield* CloudLink.connectEnvironment({
            relayUrl,
            relayAccessToken: relay.access_token,
            environmentId,
            deviceId,
            thumbprint: key.thumbprint,
            prove,
          });
          const token = yield* CloudLink.exchangeEnvironmentToken({
            httpBaseUrl: connected.endpoint.httpBaseUrl,
            subjectToken: connected.credential,
            subjectTokenType: "bootstrap",
            clientLabel: linkedDevice.name,
            clientOs: osLabel,
            prove,
          });
          return { endpoint: connected.endpoint, token };
        }).pipe(Effect.mapError(stopIn));

        const accessToken = yield* Ref.make(linked.token.access_token);
        const mintSocketUrl = Ref.get(accessToken).pipe(
          Effect.flatMap((current) =>
            CloudLink.webSocketUrl({
              httpBaseUrl: linked.endpoint.httpBaseUrl,
              wsBaseUrl: linked.endpoint.wsBaseUrl,
              accessToken: current,
              prove,
              params: { clientSurface: "desktop", clientDeviceType: "desktop" },
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );
        // Minted up front so a refused ticket fails this attempt instead of a silent socket.
        const firstUrl = yield* mintSocketUrl.pipe(Effect.mapError(stopIn));

        const opened = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const hooks = RpcClient.ConnectionHooks.of({
          onConnect: Deferred.succeed(opened, undefined).pipe(Effect.asVoid),
          onDisconnect: Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
        });
        let dialed = false;
        const layerProtocol = RpcClient.layerProtocolSocket({
          retryTransientErrors: false,
          retryPolicy: Schedule.recurs(0),
        }).pipe(
          Layer.provide(
            Socket.layerWebSocket(
              Effect.suspend(() => {
                const first = !dialed;
                dialed = true;
                return first ? Effect.succeed(firstUrl) : Effect.orDie(mintSocketUrl);
              }),
              { openTimeout: SOCKET_OPEN_TIMEOUT },
            ),
          ),
          // Through the China edge where it answers, like the server's fetch.
          Layer.provide(CnEdgeSocket.layerWebSocketConstructor),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(Layer.succeed(RpcClient.ConnectionHooks, hooks)),
        );
        const protocol = yield* Layer.build(layerProtocol);
        // The channel's client for local execution and sync; building it keeps the socket open.
        const client = yield* RpcClient.make(CloudChannelGroup).pipe(Effect.provide(protocol));

        yield* Deferred.await(opened).pipe(
          Effect.raceFirst(
            Deferred.await(closed).pipe(
              Effect.andThen(
                Effect.fail(
                  new LinkStop({
                    reason: "network",
                    message: "The cloud environment closed the connection.",
                    environmentId,
                  }),
                ),
              ),
            ),
          ),
          Effect.timeoutOrElse({
            duration: SOCKET_OPEN_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new LinkStop({
                  reason: "network",
                  message: "The cloud environment did not answer.",
                  environmentId,
                }),
              ),
          }),
        );
        yield* setConnection({
          status: "connected",
          environmentId,
          reason: null,
          message: null,
          since: DateTime.formatIso(yield* DateTime.now),
        });
        yield* SubscriptionRef.set(link, {
          environmentId,
          deviceId,
          client,
          syncAgentUrl: Ref.get(accessToken).pipe(
            Effect.flatMap((current) =>
              CloudLink.syncAgentSocketUrl({
                httpBaseUrl: linked.endpoint.httpBaseUrl,
                accessToken: current,
                prove,
              }),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
        });
        yield* Effect.addFinalizer(() => SubscriptionRef.set(link, null));
        yield* onConnected;

        // Renews the session before it ends, with a proof from the same key.
        const renew = Effect.gen(function* () {
          let expiresIn = linked.token.expires_in;
          while (expiresIn > 0) {
            yield* Effect.sleep(Duration.max(Duration.seconds(expiresIn * 0.8), MIN_RENEW_AFTER));
            const renewed = yield* CloudLink.exchangeEnvironmentToken({
              httpBaseUrl: linked.endpoint.httpBaseUrl,
              subjectToken: yield* Ref.get(accessToken),
              subjectTokenType: "access",
              clientLabel: yield* nameNow,
              clientOs: osLabel,
              prove,
            });
            yield* Ref.set(accessToken, renewed.access_token);
            expiresIn = renewed.expires_in;
          }
          return yield* Effect.never;
        }).pipe(Effect.mapError(stopIn));

        // Local execution on this link; the cloud ending its stream drops the link.
        const serving = LocalExecAgent.serve({
          client: {
            serve: (input) => client[M.localExecServe](input),
            report: (report) => client[M.localExecReport](report),
            updateStatus: (status) => client[M.localExecUpdateStatus](status),
          },
          environmentId,
          device: linkedDevice,
          status: deviceStatus,
          statusChanges: deviceStatusChanges,
          ownEnvironment: Ref.get(lastTarget).pipe(
            Effect.map((target) => target?.routing === true && target.account === account),
          ),
          running,
          executions,
          rescan: (bindingId, mode) =>
            Ref.get(syncRescan).pipe(Effect.flatMap((rescan) => rescan(bindingId, mode))),
          audit: auditLog.append,
        }).pipe(
          Effect.provideService(LocalCommandRunner.LocalCommandRunner, runner),
          Effect.mapError(stopIn),
        );

        yield* Deferred.await(closed).pipe(Effect.raceFirst(renew), Effect.raceFirst(serving));
        return yield* new LinkStop({
          reason: "network",
          message: "The connection to the cloud environment closed.",
          environmentId,
        });
      }),
    ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));

  /** Links for as long as the target holds, retrying after each drop. */
  const run = Effect.fn("FwaiLocalDevice.run")(function* (target: LinkTarget) {
    if (!target.routing) {
      return yield* setConnection(
        yield* disconnected("gateway-routing-off", null, yield* environmentIdNow),
      );
    }
    if (target.account === null) {
      return yield* setConnection(yield* disconnected("signed-out", null, null));
    }
    let failures = 0;
    while (true) {
      const startedAt = yield* Clock.currentTimeMillis;
      const connectedAt = yield* Ref.make<number | null>(null);
      const failure = yield* attempt(
        Clock.currentTimeMillis.pipe(Effect.flatMap((now) => Ref.set(connectedAt, now))),
        target.account,
      ).pipe(Effect.catchCause((cause) => Effect.succeed(Cause.squash(cause))));
      const stop = classifyLinkFailure(failure);
      const upSince = yield* Ref.get(connectedAt);
      const now = yield* Clock.currentTimeMillis;
      failures =
        upSince !== null && now - upSince >= Duration.toMillis(STABLE_AFTER) ? 0 : failures + 1;
      yield* setConnection(
        yield* disconnected(
          stop.reason,
          stop.message,
          stop.environmentId === undefined
            ? yield* environmentIdNow
            : EnvironmentId.make(stop.environmentId),
        ),
      );
      yield* Effect.logDebug("fwai cloud link stopped", {
        reason: stop.reason,
        message: stop.message,
        afterMs: now - startedAt,
      });
      yield* Effect.sleep(retryDelay(stop, failures));
    }
  });

  const linkFiber = yield* FiberHandle.make<void, never>();
  const lastTarget = yield* Ref.make<LinkTarget | null>(null);
  const restart = (target: LinkTarget) =>
    Ref.set(lastTarget, target).pipe(
      Effect.andThen(FiberHandle.run(linkFiber, run(target).pipe(Effect.asVoid))),
    );

  const targets = Stream.zipLatest(
    gateway.state,
    Stream.concat(
      Stream.fromEffect(settings.getSettings.pipe(Effect.orDie)),
      settings.streamChanges,
    ),
  ).pipe(
    Stream.map(([gatewayState, current]): LinkTarget => ({
      routing: current.fwaiGatewayEnabled,
      account: gatewayState.status === "connected" ? (gatewayState.username ?? "") : null,
    })),
    Stream.changesWith(
      (left, right) => left.routing === right.routing && left.account === right.account,
    ),
  );
  yield* targets.pipe(Stream.runForEach(restart), Effect.forkScoped);

  // After sleep the socket is likely dead; link again at once instead of waiting it out.
  yield* power.streamChanges.pipe(
    Stream.map((snapshot) => snapshot.suspended),
    Stream.changes,
    Stream.filter((suspended) => !suspended),
    Stream.runForEach(() =>
      Ref.get(lastTarget).pipe(
        Effect.flatMap((target) => (target === null ? Effect.void : restart(target))),
      ),
    ),
    Effect.forkScoped,
  );

  const stateOf = (
    current: FwaiLocalCloudConnection,
    enabled: boolean,
    name: string,
    syncedFolders: ReadonlyArray<FwaiLocalSyncedFolder>,
    runningExecutions: number,
  ): FwaiLocalDeviceState | null =>
    device === null
      ? null
      : {
          device: { ...device, name },
          status: { enabled, syncedFolders, name },
          connection: current,
          proofKeyThumbprint: key.thumbprint,
          runningExecutions,
        };

  const deviceUnavailable = unavailable("Cloud environments cannot use this computer yet.");
  const readEnabled = settings.getSettings.pipe(
    Effect.map((current) => current.fwaiLocalExecEnabled),
    Effect.mapError(() => unavailable("Could not read this computer's settings.")),
  );
  const state = Effect.gen(function* () {
    const next = stateOf(
      yield* SubscriptionRef.get(connection),
      yield* readEnabled,
      yield* nameNow,
      yield* SubscriptionRef.get(syncedFolders),
      yield* SubscriptionRef.get(running),
    );
    return next ?? (yield* deviceUnavailable);
  });

  const changes = Stream.zipLatestAll(
    SubscriptionRef.changes(connection),
    Stream.concat(
      Stream.fromEffect(switchAndName(readEnabled)),
      settings.streamChanges.pipe(
        Stream.mapEffect((current) => switchAndName(Effect.succeed(current.fwaiLocalExecEnabled))),
      ),
    ),
    SubscriptionRef.changes(syncedFolders),
    SubscriptionRef.changes(running),
  ).pipe(
    Stream.mapEffect(([current, { enabled, name }, folders, runningExecutions]) => {
      const next = stateOf(current, enabled, name, folders, runningExecutions);
      return next === null ? Effect.fail(deviceUnavailable) : Effect.succeed(next);
    }),
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
  );

  const setEnabled = (enabled: boolean) =>
    settings.updateSettings({ fwaiLocalExecEnabled: enabled }).pipe(
      Effect.mapError(() => unavailable("Could not save this computer's settings.")),
      Effect.andThen(state),
    );

  // The environment stays known across drops; only signing out or a new account forgets it.
  const accountEnvironment = SubscriptionRef.changes(connection).pipe(
    Stream.map((current) =>
      current.status === "disconnected" && current.reason === "signed-out"
        ? null
        : current.environmentId,
    ),
    Stream.changes,
  );

  return FwaiLocalDevice.of({
    state,
    changes,
    setEnabled,
    deviceId,
    links: SubscriptionRef.changes(link),
    accountEnvironment,
    setSyncedFolders: Effect.fn("FwaiLocalDevice.setSyncedFolders")(function* (folders) {
      yield* SubscriptionRef.set(syncedFolders, folders);
    }),
    setSyncRescan: Effect.fn("FwaiLocalDevice.setSyncRescan")(function* (rescan) {
      yield* Ref.set(syncRescan, rescan);
    }),
    auditList: auditLog.list,
  });
});

export const layer = Layer.effect(FwaiLocalDevice, make).pipe(
  Layer.provide(Layer.merge(ShellCommandRunner.layerHost, LocalExecAuditLog.layer)),
);
