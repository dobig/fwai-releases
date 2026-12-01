import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  SecretProviderId,
  SecretProviderKind,
  WS_METHODS,
} from "@t3tools/contracts";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ThreadAccessPolicy from "../threadShare/ThreadAccessPolicy.ts";
import * as SecretProvidersOff from "./secretProvidersOff.ts";
import * as FwaiCallAuthorization from "./ws/FwaiCallAuthorization.ts";

const personal = SecretProviderId.make("personal");
const onePassword = {
  kind: SecretProviderKind.make("one_password"),
  label: "Personal",
  config: { account: "my" },
};

const allowAll = Layer.mock(ThreadAccessPolicy.ThreadAccessPolicy)({
  authorizeCall: () => Effect.void,
});

const guard = (method: string, payload: unknown) =>
  FwaiCallAuthorization.guard(Effect.void, method, payload).pipe(
    FwaiCallAuthorization.provide(undefined),
    Effect.provide(allowAll),
  );

describe("secret provider RPCs", () => {
  it.effect("refuse the secret check, reference answers and adding a provider", () =>
    Effect.gen(function* () {
      const refused = [
        [
          WS_METHODS.serverCheckSecretSource,
          { source: { provider: personal, reference: "op://a/b/c" } },
        ],
        [
          WS_METHODS.secretsAnswerRequest,
          { requestId: "r", answer: { type: "reference", reference: { provider: personal } } },
        ],
        [
          WS_METHODS.serverUpdateSettings,
          { patch: { secretProviders: { [personal]: onePassword } } },
        ],
      ] as const;
      for (const [method, payload] of refused) {
        expect((yield* guard(method, payload).pipe(Effect.flip)).message, method).toBe(
          SecretProvidersOff.SECRET_PROVIDERS_NOT_ENABLED_MESSAGE,
        );
      }
    }),
  );

  it.effect("let typed and vault answers, removing a provider and other settings through", () =>
    Effect.gen(function* () {
      yield* guard(WS_METHODS.secretsAnswerRequest, { requestId: "r", answer: { type: "value" } });
      yield* guard(WS_METHODS.serverUpdateSettings, {
        patch: { secretProviders: { [personal]: null } },
      });
      yield* guard(WS_METHODS.serverUpdateSettings, { patch: { enableAssistantStreaming: true } });
    }),
  );
});

describe("secret resolver", () => {
  it.effect("never runs the 1Password driver for a configured provider", () =>
    Effect.gen(function* () {
      const spawned: Array<string> = [];
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        secretProviders: { [personal]: onePassword },
      };
      const layer = SecretResolver.layer.pipe(
        Layer.provide(
          Layer.mock(ServerSettingsService.ServerSettingsService)({
            getSettings: Effect.succeed(settings),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) =>
                Effect.sync(() => spawned.push(String(command))).pipe(
                  Effect.andThen(Effect.die("spawned")),
                ),
              ),
            ),
            NodeFileSystem.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      const values = yield* Effect.gen(function* () {
        const resolver = yield* SecretResolverCore.SecretResolver;
        return yield* resolver.read(
          [{ provider: personal, reference: "op://Private/token/password" }],
          { fresh: true },
        );
      }).pipe(Effect.provide(layer));
      expect(values).toEqual([undefined]);
      expect(spawned).toEqual([]);
    }),
  );
});

describe("secret provider switches", () => {
  it.effect("hold the secret_providers feature flag off", () =>
    Effect.gen(function* () {
      const flags = yield* Effect.service(FeatureFlags.FeatureFlags).pipe(
        Effect.provide(
          SecretProvidersOff.withFeatureFlags(
            FeatureFlags.layerTest({ secretProviders: true, tanstackSource: true }),
          ),
        ),
      );
      expect(flags.secretProviders).toBe(false);
      expect(flags.tanstackSource).toBe(true);
    }),
  );

  it("report no secret request references, so no client card offers a provider source", () => {
    // The mobile card does not check the feature flag; it reads `secretRequestReferences`.
    expect(SecretProvidersOff.FWAI_SECRET_REQUEST_REFERENCES).toBe(false);
  });
});
