/**
 * fwai: the environment's credentials as Settings shows and saves them, for agents. Reads
 * report whether a secret is saved, never what it is; writes go through the settings patch the
 * Settings page sends, so the settings service keeps moving secrets to the secret store.
 */
import {
  type FwaiCredentialsView,
  type FwaiSpeechProvider,
  type FwaiTextGeneratorFields,
  type FwaiUsageLimitSourceFields,
  type IssueTrackerAccountId,
  type IssueTrackerKind,
  isSecretReference,
  ProviderInstanceId,
  type ServerSettingsPatch,
  TextGeneratorConfig,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { isStandaloneIssueTracker } from "@t3tools/source-control-core/server/IssueTracker";
import {
  HostCredentialSettings,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as IssueTrackerConnections from "../../issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../../persistence/IssueTrackerBindings.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { sourceControlDefinitions } from "../../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";

export class FwaiCredentialsError extends Schema.TaggedError<FwaiCredentialsError>()(
  "FwaiCredentialsError",
  {
    reason: Schema.Literals(["invalid", "failed"]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * A secret the caller passes, spent only after every check a write makes, so a call that fails
 * never uses up a one-use `request_secret` ref.
 */
export type SecretInput<R> = Effect.Effect<string, FwaiCredentialsError, R>;

const invalid = (detail: string) => new FwaiCredentialsError({ reason: "invalid", detail });
const failed = (detail: string) => (cause: unknown) =>
  new FwaiCredentialsError({ reason: "failed", detail, cause });
// Agents get `detail` only: the settings error's cause can quote the value that failed to decode.
const settingsFailed = failed("Could not save the settings.");

const stored = (value: unknown) => ({
  stored: typeof value === "string" ? value !== "" : isSecretReference(value),
});

/**
 * A saved secret a patch keeps: the marker `withoutRedirectedSecrets` clears when the URL it is
 * sent to changes. Resending the saved value would count as newly entered and follow the URL.
 */
const keptSecret = (saved: unknown) => (stored(saved).stored ? SECRET_REDACTED : "");

/** Source control kinds that take a token, a CLI login per host or an app sign-in. */
const tokenKinds = new Set(
  sourceControlDefinitions.definitions.flatMap((definition) =>
    definition.credentials === undefined ? [] : [definition.kind as string],
  ),
);

const credentialKind = (kind: string, action: string) =>
  tokenKinds.has(kind)
    ? Effect.void
    : Effect.fail(
        invalid(
          `\`${action}\` works for ${[...tokenKinds].join(", ")}; \`${kind}\` keeps its credentials in \`settings\`.`,
        ),
      );

const normalizeHost = (host: string) => host.trim().toLowerCase();

/** The settings a host shows in its own form, as `read` reports them. */
const settingFields = (kind: string) => {
  const settings = sourceControlDefinitions.find(kind)?.settings;
  if (settings === undefined) return [];
  return Object.entries(settings.fields).flatMap(([key, field]) => {
    const annotations = Schema.resolveAnnotationsKey(field) ?? Schema.resolveAnnotations(field);
    const form = annotations?.providerSettingsForm ?? {};
    return form.hidden ? [] : [{ key, secret: form.control === "password" }];
  });
};

const storedHosts = (map: unknown) =>
  Predicate.isObject(map)
    ? Object.entries(map).flatMap(([host, value]) => (stored(value).stored ? [host] : []))
    : [];

/** Every other host's saved entry as the redaction marker, so a whole-map patch keeps it. */
const keptHosts = (map: unknown) =>
  Predicate.isObject(map)
    ? Object.fromEntries(Object.entries(map).map(([host, value]) => [host, keptSecret(value)]))
    : {};

const hostSettingsOf = (
  settings: { readonly sourceControlHosts: Readonly<Record<string, unknown>> },
  kind: string,
): Readonly<Record<string, unknown>> => {
  const saved = settings.sourceControlHosts[kind];
  return Predicate.isObject(saved) ? saved : {};
};

const currentSettings = Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
  settings.getSettings.pipe(Effect.mapError(failed("Could not read the settings."))),
);

const save = (patch: ServerSettingsPatch) =>
  Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
    settings.updateSettings(patch).pipe(Effect.mapError(settingsFailed), Effect.asVoid),
  );

const discover = Effect.flatMap(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  (registry) => registry.discover,
);

export const view = Effect.fn("FwaiCredentials.view")(function* () {
  const settings = yield* currentSettings;
  const providers = yield* discover;
  const issueTrackers = yield* (yield* IssueTrackerConnections.IssueTrackerConnections).list.pipe(
    Effect.mapError(
      (error) => new FwaiCredentialsError({ reason: "failed", detail: error.detail }),
    ),
  );
  return {
    sourceControl: providers.map((provider) => {
      const saved = hostSettingsOf(settings, provider.kind);
      const fields = settingFields(provider.kind);
      const { auth } = provider;
      return {
        kind: provider.kind,
        label: provider.label,
        cli: provider.status,
        auth: {
          status: auth.status,
          ...(auth.account._tag === "Some" ? { account: auth.account.value } : {}),
          ...(auth.host._tag === "Some" ? { host: auth.host.value } : {}),
          ...(auth.detail._tag === "Some" ? { detail: auth.detail.value } : {}),
        },
        appSignIn: provider.appSignIn === true,
        accounts: (auth.accounts ?? []).map((account) => ({
          host: account.host,
          account: account.account,
          active: account.active,
          authenticated: account.authenticated,
          ...(account.error === undefined ? {} : { error: account.error }),
          ...(account.environmentVariable === undefined
            ? {}
            : { environmentVariable: account.environmentVariable }),
        })),
        ...(tokenKinds.has(provider.kind)
          ? {
              tokenHosts: storedHosts(saved.tokens),
              signInHosts: storedHosts(saved.signIns),
              hosts: readSourceControlHostSettings(HostCredentialSettings, { hosts: saved.hosts })
                .hosts,
            }
          : {}),
        ...(fields.length === 0
          ? {}
          : {
              settings: Object.fromEntries(
                fields.map(({ key, secret }) => {
                  const value = saved[key];
                  return [key, secret ? stored(value) : typeof value === "string" ? value : ""];
                }),
              ),
            }),
      };
    }),
    speech: Object.fromEntries(
      Object.entries(settings.cloudSpeechCredentials).map(([provider, key]) => [
        provider,
        stored(key),
      ]),
    ),
    textGenerators: Object.fromEntries(
      Object.entries(settings.textGenerators).map(([id, generator]) => [
        id,
        {
          kind: generator.kind,
          ...(generator.label === undefined ? {} : { label: generator.label }),
          baseUrl: generator.baseUrl,
          enabled: generator.enabled,
          apiKey: stored(generator.apiKey),
        },
      ]),
    ),
    usageLimitSources: Object.fromEntries(
      Object.entries(settings.usageLimitSources).map(([id, source]) => [
        id,
        {
          kind: source.kind,
          ...(source.label === undefined ? {} : { label: source.label }),
          url: source.url,
          enabled: source.enabled,
          managementKey: stored(source.managementKey),
        },
      ]),
    ),
    issueTrackers,
  } satisfies FwaiCredentialsView;
});

/** Saves or, with `token: null`, removes the token Settings keeps for one host. */
export const setSourceControlToken = Effect.fn("FwaiCredentials.setSourceControlToken")(function* <
  R,
>(input: { readonly kind: string; readonly host: string; readonly token: SecretInput<R> | null }) {
  yield* credentialKind(input.kind, "source_control_token");
  const host = normalizeHost(input.host);
  const token = input.token === null ? "" : (yield* input.token).trim();
  // A patch's token map merges per host, so one host is enough.
  yield* save({ sourceControlHosts: { [input.kind]: { tokens: { [host]: token } } } });
});

/** Signs the server out of the forge's app on one host, as Settings' Sign out does. */
export const signOut = Effect.fn("FwaiCredentials.signOut")(function* (input: {
  readonly kind: string;
  readonly host: string;
}) {
  const appSignIn = sourceControlDefinitions.find(input.kind)?.credentials?.appSignIn;
  const host = normalizeHost(input.host);
  if (appSignIn === undefined || !appSignIn.hosts.includes(host)) {
    return yield* invalid(`\`${input.kind}\` has no app sign-in on \`${host}\`.`);
  }
  const saved = hostSettingsOf(yield* currentSettings, input.kind);
  // The map is replaced whole; the other hosts' markers keep their sessions.
  yield* save({
    sourceControlHosts: { [input.kind]: { signIns: { ...keptHosts(saved.signIns), [host]: "" } } },
  });
});

/**
 * Picks which CLI login a host uses (`account: null` follows the CLI's active one) or turns the
 * host off and on, as Settings' account list does.
 */
export const setHostAccount = Effect.fn("FwaiCredentials.setHostAccount")(function* (input: {
  readonly kind: string;
  readonly host: string;
  readonly account: string | null | undefined;
  readonly enabled: boolean | undefined;
}) {
  yield* credentialKind(input.kind, "source_control_account");
  const host = normalizeHost(input.host);
  if (input.account === undefined && input.enabled === undefined) {
    return yield* invalid("`source_control_account` needs `account`, `enabled` or both.");
  }
  if (typeof input.account === "string") {
    const provider = (yield* discover).find((candidate) => candidate.kind === input.kind);
    // An account a token variable signs in is not one Settings can pick.
    const choices = (provider?.auth.accounts ?? []).flatMap((entry) =>
      entry.host === host && entry.authenticated && entry.environmentVariable === undefined
        ? [entry.account]
        : [],
    );
    if (!choices.includes(input.account)) {
      return yield* invalid(
        choices.length === 0
          ? `No CLI login on \`${host}\` can be picked.`
          : `Pick one of ${choices.join(", ")} for \`${host}\`.`,
      );
    }
  }
  const { hosts } = readSourceControlHostSettings(HostCredentialSettings, {
    hosts: hostSettingsOf(yield* currentSettings, input.kind).hosts,
  });
  const previous = hosts[host];
  const enabled = input.enabled ?? previous?.enabled ?? true;
  const account = input.account === undefined ? previous?.account : (input.account ?? undefined);
  const { [host]: _replaced, ...rest } = hosts;
  // The map is replaced whole, so it carries every other host's choice.
  yield* save({
    sourceControlHosts: {
      [input.kind]: {
        hosts:
          enabled && account === undefined
            ? rest
            : { ...rest, [host]: { enabled, ...(account === undefined ? {} : { account }) } },
      },
    },
  });
});

/** Sets or, with null, clears one of a host's own settings, such as Bitbucket's access token. */
export const setHostSetting = Effect.fn("FwaiCredentials.setHostSetting")(function* <R>(input: {
  readonly kind: string;
  readonly field: string;
  readonly value: string | null | undefined;
  readonly secret: SecretInput<R> | null | undefined;
}) {
  const fields = settingFields(input.kind);
  const field = fields.find((candidate) => candidate.key === input.field);
  if (field === undefined) {
    return yield* invalid(
      fields.length === 0
        ? `\`${input.kind}\` has no settings of its own.`
        : `\`${input.kind}\` settings are ${fields.map(({ key }) => key).join(", ")}.`,
    );
  }
  const refuse = () =>
    invalid(
      `\`${input.field}\` takes ${field.secret ? "`secret`" : "`value`"}, or null to clear it.`,
    );
  if ((field.secret ? input.value : input.secret) !== undefined) return yield* refuse();
  let value: string;
  if (field.secret) {
    const secret = input.secret;
    if (secret === undefined) return yield* refuse();
    value = secret === null ? "" : (yield* secret).trim();
  } else {
    const given = input.value;
    if (given === undefined) return yield* refuse();
    value = given ?? "";
  }
  // Fields merge per host kind, so the other settings stay as saved.
  yield* save({ sourceControlHosts: { [input.kind]: { [input.field]: value } } });
});

export const setSpeechKey = Effect.fn("FwaiCredentials.setSpeechKey")(function* <R>(input: {
  readonly provider: FwaiSpeechProvider;
  readonly key: SecretInput<R> | null;
}) {
  const key = input.key === null ? "" : (yield* input.key).trim();
  yield* save({ cloudSpeechCredentials: { [input.provider]: key } });
});

const decodeTextGenerator = Schema.decodeUnknownEffect(TextGeneratorConfig);
const decodeProviderInstanceId = Schema.decodeUnknownEffect(ProviderInstanceId);

/**
 * Adds, changes or, with `fields: null`, removes a text generator. On a change an omitted `apiKey`
 * keeps the saved one while `baseUrl` stays the same.
 */
export const setTextGenerator = Effect.fn("FwaiCredentials.setTextGenerator")(function* <R>(input: {
  readonly id: string;
  readonly fields: FwaiTextGeneratorFields | null;
  readonly apiKey: SecretInput<R> | undefined;
}) {
  const id = yield* decodeProviderInstanceId(input.id).pipe(
    Effect.mapError(() =>
      invalid("A text generator `id` is lower-case letters, digits and dashes."),
    ),
  );
  if (input.fields === null) return yield* save({ textGenerators: { [id]: null } });
  const current = yield* currentSettings;
  if (Object.hasOwn(current.providerInstances, id)) {
    return yield* invalid(`\`${id}\` already names a provider instance; pick another id.`);
  }
  const existing = Object.hasOwn(current.textGenerators, id)
    ? current.textGenerators[id]
    : undefined;
  // Decoded without the key, so a decoding error can never quote it.
  const config = yield* decodeTextGenerator({
    kind: input.fields.kind,
    ...(input.fields.label === undefined ? {} : { label: input.fields.label }),
    baseUrl: input.fields.baseUrl,
    enabled: input.fields.enabled ?? existing?.enabled ?? true,
  }).pipe(
    Effect.mapError(() =>
      invalid("`baseUrl` must be an http(s) URL without a login, query or fragment."),
    ),
  );
  const apiKey =
    input.apiKey === undefined ? keptSecret(existing?.apiKey) : (yield* input.apiKey).trim();
  yield* save({
    textGenerators: {
      [id]: existing === undefined ? { ...config, apiKey } : { update: { ...config, apiKey } },
    },
  });
});

const decodeUsageLimitSourceId = Schema.decodeUnknownEffect(UsageLimitSourceId);

/**
 * Adds, changes or, with `fields: null`, removes a usage limit source. On a change an omitted
 * `managementKey` keeps the saved one while `url` stays the same.
 */
export const setUsageLimitSource = Effect.fn("FwaiCredentials.setUsageLimitSource")(function* <
  R,
>(input: {
  readonly id: string;
  readonly fields: FwaiUsageLimitSourceFields | null;
  readonly managementKey: SecretInput<R> | undefined;
}) {
  const id = yield* decodeUsageLimitSourceId(input.id).pipe(
    Effect.mapError(() => invalid("A usage limit source needs an `id`.")),
  );
  if (input.fields === null) return yield* save({ usageLimitSources: { [id]: null } });
  const current = yield* currentSettings;
  const existing = Object.hasOwn(current.usageLimitSources, id)
    ? current.usageLimitSources[id]
    : undefined;
  const managementKey =
    input.managementKey === undefined
      ? keptSecret(existing?.managementKey)
      : (yield* input.managementKey).trim();
  yield* save({
    usageLimitSources: {
      [id]: {
        kind: input.fields.kind,
        ...(input.fields.label === undefined ? {} : { label: input.fields.label }),
        url: input.fields.url,
        managementKey,
        enabled: input.fields.enabled ?? existing?.enabled ?? true,
      },
    },
  });
});

/**
 * Connects or, with `token: null`, disconnects an issue tracker account. The checks the
 * connection makes before asking the tracker run first, so they never spend the token.
 */
export const connectIssueTracker = Effect.fn("FwaiCredentials.connectIssueTracker")(function* <
  R,
>(input: {
  readonly tracker: IssueTrackerKind;
  readonly accountId: IssueTrackerAccountId | undefined;
  readonly addAccount: boolean | undefined;
  readonly fields: Readonly<Record<string, string>> | undefined;
  readonly token: SecretInput<R> | null;
}) {
  const api = yield* (yield* IssueTrackerRegistry.IssueTrackerRegistry).get(input.tracker);
  if (api === null || !isStandaloneIssueTracker(api)) {
    return yield* invalid(`This server has no issue tracker \`${input.tracker}\`.`);
  }
  if (input.addAccount === true && input.token === null) {
    return yield* invalid("A new account needs a credential.");
  }
  if (input.addAccount !== true && input.accountId !== undefined) {
    const accounts =
      yield* (yield* IssueTrackerBindings.IssueTrackerBindingsRepository).listAccounts.pipe(
        Effect.mapError(failed("The saved accounts could not be read.")),
      );
    const known = accounts.some(
      (account) => account.tracker === api.kind && account.accountId === input.accountId,
    );
    if (!known) return yield* invalid("This account is not saved on the server.");
  }
  const missing = (api.standalone.credential.fields ?? []).find(
    (field) => input.fields?.[field.key] === undefined,
  );
  if (input.token !== null && missing !== undefined) {
    return yield* invalid(
      `${api.standalone.displayName} needs \`fields.${missing.key}\` (${missing.label}) too.`,
    );
  }
  const token = input.token === null ? null : (yield* input.token).trim();
  return yield* (yield* IssueTrackerConnections.IssueTrackerConnections)
    .connect({
      tracker: input.tracker,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.addAccount === undefined ? {} : { addAccount: input.addAccount }),
      token,
      ...(input.fields === undefined ? {} : { fields: input.fields }),
    })
    .pipe(Effect.mapError((error) => invalid(error.detail)));
});
