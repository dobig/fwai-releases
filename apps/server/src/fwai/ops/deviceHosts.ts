// fwai: the environment's device hosts (SSH, Expo, Simlock) as agents change them. Settings →
// Devices edits the same settings lists from the client; this keeps one environment's lists.
import {
  EasDeviceHostConfig,
  type FwaiDeviceHostEntry,
  type FwaiDeviceHostKind,
  type FwaiDeviceHostsToolResult,
  OrchestratorMcpFailure,
  type ServerSettings,
  type ServerSettingsPatch,
  SimlockDeviceHostConfig,
  SshDeviceHostConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerSettingsService from "../../serverSettings.ts";

type HostConfig = SshDeviceHostConfig | EasDeviceHostConfig | SimlockDeviceHostConfig;

const LISTS = {
  ssh: "deviceHosts",
  eas: "easDeviceHosts",
  simlock: "simlockDeviceHosts",
} as const satisfies Record<FwaiDeviceHostKind, keyof ServerSettings>;

const TOKEN_FIELD = { eas: "accessToken", simlock: "agentToken" } as const;

const decoders = {
  ssh: Schema.decodeUnknownEffect(SshDeviceHostConfig),
  eas: Schema.decodeUnknownEffect(EasDeviceHostConfig),
  simlock: Schema.decodeUnknownEffect(SimlockDeviceHostConfig),
};

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const failed = (error: { readonly message: string }) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

const hostsOf = (settings: ServerSettings, kind: FwaiDeviceHostKind) =>
  settings[LISTS[kind]] as ReadonlyArray<HostConfig>;

const KINDS: ReadonlyArray<FwaiDeviceHostKind> = ["ssh", "eas", "simlock"];

const entryOf = (kind: FwaiDeviceHostKind, host: HostConfig): FwaiDeviceHostEntry => {
  const { id, label, kind: _kind, ...rest } = host;
  if (kind === "ssh") return { kind, id, label, fields: rest };
  const tokenField = TOKEN_FIELD[kind];
  const { [tokenField]: token, ...fields } = rest as Record<string, unknown>;
  return { kind, id, label, fields, tokenSaved: token !== "" && token !== undefined };
};

const findHost = (settings: ServerSettings, hostId: string, kind?: FwaiDeviceHostKind) => {
  for (const candidate of kind === undefined ? KINDS : [kind]) {
    const host = hostsOf(settings, candidate).find((entry) => entry.id === hostId);
    if (host !== undefined) return { kind: candidate, host };
  }
  return undefined;
};

/** The configured hosts, tokens left out, with how every host is doing. */
export const list = Effect.fn("FwaiDeviceHosts.list")(function* () {
  const settings = yield* (yield* ServerSettingsService.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  const state = yield* (yield* DeviceService.DeviceService).state;
  return {
    enabled: settings.enableDeviceSupport,
    agentAccess: settings.enableAgentDeviceAccess,
    simlock: settings.simlockDeviceHostsEnabled,
    hosts: KINDS.flatMap((kind) => hostsOf(settings, kind).map((host) => entryOf(kind, host))),
    status: { hosts: state.hosts, hostStatuses: state.hostStatuses },
  } satisfies FwaiDeviceHostsToolResult;
});

const decodeConfig = (
  kind: FwaiDeviceHostKind,
  input: unknown,
): Effect.Effect<HostConfig, Schema.SchemaError> =>
  kind === "ssh"
    ? decoders.ssh(input)
    : kind === "eas"
      ? decoders.eas(input)
      : decoders.simlock(input);

const decodeHost = (kind: FwaiDeviceHostKind, fields: Record<string, unknown>) =>
  decodeConfig(kind, { ...fields, kind }).pipe(
    Effect.mapError((error) => invalid(`This ${kind} host is not valid: ${error.message}`)),
  );

/** Adds a host, or replaces the one with its id; fields left out keep the saved host's values. */
export const save = Effect.fn("FwaiDeviceHosts.save")(function* (
  kind: FwaiDeviceHostKind,
  fields: Record<string, unknown>,
) {
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.mapError(failed));
  const id = typeof fields.id === "string" ? fields.id.trim() : undefined;
  if (id === undefined || id === "") return yield* invalid("The host needs an `id`.");
  const elsewhere = findHost(settings, id);
  if (elsewhere !== undefined && elsewhere.kind !== kind) {
    return yield* invalid(`Host ${id} is a ${elsewhere.kind} host; remove it first or pick an id.`);
  }
  const hosts = hostsOf(settings, kind);
  const saved = hosts.find((host) => host.id === id);
  const host = yield* decodeHost(kind, { ...saved, ...fields, id });
  const next = saved ? hosts.map((entry) => (entry.id === id ? host : entry)) : [...hosts, host];
  yield* settingsService
    .updateSettings({ [LISTS[kind]]: next } as ServerSettingsPatch)
    .pipe(Effect.mapError(failed));
  return yield* list();
});

export const remove = Effect.fn("FwaiDeviceHosts.remove")(function* (
  hostId: string,
  kind?: FwaiDeviceHostKind,
) {
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const settings = yield* settingsService.getSettings.pipe(Effect.mapError(failed));
  const found = findHost(settings, hostId, kind);
  if (found === undefined) return yield* invalid(`No device host ${hostId}; list shows the ids.`);
  yield* settingsService
    .updateSettings({
      [LISTS[found.kind]]: hostsOf(settings, found.kind).filter((host) => host.id !== hostId),
    } as ServerSettingsPatch)
    .pipe(Effect.mapError(failed));
  return yield* list();
});

/** Checks a saved host (`hostId`) or one not saved yet (`kind` and `fields`). */
export const test = Effect.fn("FwaiDeviceHosts.test")(function* (input: {
  readonly hostId?: string | undefined;
  readonly kind?: FwaiDeviceHostKind | undefined;
  readonly fields?: Record<string, unknown> | undefined;
}) {
  const devices = yield* DeviceService.DeviceService;
  const settings = yield* (yield* ServerSettingsService.ServerSettingsService).getSettings.pipe(
    Effect.mapError(failed),
  );
  const saved = input.hostId === undefined ? undefined : findHost(settings, input.hostId);
  if (input.hostId !== undefined && saved === undefined && input.fields === undefined) {
    return yield* invalid(`No device host ${input.hostId}; list shows the ids.`);
  }
  const kind = input.kind ?? saved?.kind;
  if (kind === undefined) return yield* invalid("Give `hostId`, or `kind` and `host`.");
  const fields: Record<string, unknown> = { ...saved?.host, ...input.fields };
  const result = yield* list();
  if (kind === "ssh") {
    const host = yield* decodeHost("ssh", fields);
    const summary = yield* devices
      .testHost(host as SshDeviceHostConfig)
      .pipe(Effect.mapError(failed));
    return { ...result, test: { kind: "ssh" as const, host: summary } };
  }
  if (kind === "eas") {
    const token = input.fields?.accessToken;
    const account = yield* devices
      .easAccount({
        ...(saved === undefined ? {} : { hostId: saved.host.id }),
        ...(typeof token === "string" && token !== "" ? { accessToken: token } : {}),
      })
      .pipe(Effect.mapError(failed));
    return {
      ...result,
      test: {
        kind: "eas" as const,
        signedInAs: account.signedInAs,
        credentialSource: account.credentialSource,
        apps: account.apps.map((app) => app.fullName),
      },
    };
  }
  const gatewayUrl = fields.gatewayUrl;
  const token = input.fields?.agentToken;
  const identity = yield* devices
    .simlockIdentity({
      ...(typeof gatewayUrl === "string" ? { gatewayUrl } : {}),
      ...(saved === undefined ? {} : { hostId: saved.host.id }),
      ...(typeof token === "string" && token !== "" ? { agentToken: token } : {}),
    })
    .pipe(Effect.mapError(failed));
  return { ...result, test: { kind: "simlock" as const, ...identity } };
});

/** The Device hub, agents' device access and Simlock hosts, each on or off. */
export const configure = Effect.fn("FwaiDeviceHosts.configure")(function* (input: {
  readonly enabled?: boolean | undefined;
  readonly agentAccess?: boolean | undefined;
  readonly simlock?: boolean | undefined;
}) {
  if (
    input.enabled === undefined &&
    input.agentAccess === undefined &&
    input.simlock === undefined
  ) {
    return yield* invalid("Give `enabled`, `agentAccess` or `simlock`.");
  }
  if (input.enabled !== undefined || input.agentAccess !== undefined) {
    yield* (yield* DeviceService.DeviceService)
      .configure({
        ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        ...(input.agentAccess === undefined ? {} : { agentAccessEnabled: input.agentAccess }),
      })
      .pipe(Effect.mapError(failed));
  }
  if (input.simlock !== undefined) {
    yield* (yield* ServerSettingsService.ServerSettingsService)
      .updateSettings({ simlockDeviceHostsEnabled: input.simlock })
      .pipe(Effect.mapError(failed));
  }
  return yield* list();
});
