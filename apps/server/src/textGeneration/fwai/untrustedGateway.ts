// fwai: the gateway route and attestation key an untrusted text run signs with. The runner runs
// outside the driver's context, so the services are captured when the generator is built.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as FwaiAttestation from "../../fwaiGateway/FwaiAttestation.ts";
import {
  type FwaiGatewayRoute,
  resolveFwaiGatewayRoute,
} from "../../fwaiGateway/FwaiGatewayRoute.ts";
import * as CodexManagedTokenBroker from "../../provider/CodexManagedTokenBroker.ts";

/** How a routed instance reaches the gateway; tests point it at a local gateway. */
export const UntrustedGatewayRoute = Context.Reference<
  Effect.Effect<Option.Option<FwaiGatewayRoute>, never, Path.Path>
>("t3/textGeneration/fwai/UntrustedGatewayRoute", {
  defaultValue: () => resolveFwaiGatewayRoute().pipe(Effect.orElseSucceed(Option.none)),
});

export interface CapturedGateway {
  readonly route: Effect.Effect<Option.Option<FwaiGatewayRoute>>;
  readonly sign: Effect.Effect<Option.Option<string>>;
  /** Runs `effect` with the captured services, as the driver had them. */
  readonly provide: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export const captureGateway = Effect.gen(function* () {
  const resolveRoute = yield* UntrustedGatewayRoute;
  const path = yield* Path.Path;
  const broker = yield* Effect.serviceOption(CodexManagedTokenBroker.CodexManagedTokenBroker);
  const identity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const attestation = yield* Effect.serviceOption(FwaiAttestation.FwaiAttestation);
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
    let provided = effect;
    if (Option.isSome(broker)) {
      provided = Effect.provideService(
        provided,
        CodexManagedTokenBroker.CodexManagedTokenBroker,
        broker.value,
      );
    }
    if (Option.isSome(identity)) {
      provided = Effect.provideService(
        provided,
        ServerEnvironment.ServerEnvironmentIdentity,
        identity.value,
      );
    }
    if (Option.isSome(attestation)) {
      provided = Effect.provideService(
        provided,
        FwaiAttestation.FwaiAttestation,
        attestation.value,
      );
    }
    return provided;
  };
  return {
    route: provide(resolveRoute).pipe(Effect.provideService(Path.Path, path)),
    sign: Option.isNone(attestation)
      ? Effect.succeed(Option.none<string>())
      : attestation.value.sign({}).pipe(Effect.map(Option.map((signed) => signed.token))),
    provide,
  } satisfies CapturedGateway;
});
