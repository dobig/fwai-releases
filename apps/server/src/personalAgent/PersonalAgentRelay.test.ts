import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RELAY_ENVIRONMENT_CREDENTIAL_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as PersonalAgentRelay from "./PersonalAgentRelay.ts";

const REFUSED = {
  _tag: "RelayAuthInvalidError",
  code: "auth_invalid",
  reason: "invalid_bearer",
  traceId: "trace",
};
const SYNCED = { agent: null, inbox: [], outbox: [] };

type Secrets = Map<string, string> | "unreadable";
const linked = (credential = "credential"): Secrets =>
  new Map([
    [RELAY_URL_SECRET, "https://relay.test"],
    [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, credential],
  ]);

/** One sync against a relay that answers `respond`, which may change the stored link meanwhile. */
const sync = (
  initial: Secrets,
  respond: (store: { secrets: Secrets }) => Response | Promise<Response>,
) => {
  const store = { secrets: initial };
  const get = (name: string) =>
    Effect.suspend(() =>
      store.secrets === "unreadable"
        ? Effect.fail(
            new ServerSecretStore.SecretStoreReadError({ resource: name, cause: "locked" }),
          )
        : Effect.succeed(
            Option.map(Option.fromNullishOr(store.secrets.get(name)), (value) =>
              new TextEncoder().encode(value),
            ),
          ),
    );
  const unused = () => Effect.die("unused");
  const secretStore = ServerSecretStore.ServerSecretStore.of({
    get,
    set: unused,
    create: unused,
    getOrCreateRandom: unused,
    remove: unused,
  });
  return PersonalAgentRelay.PersonalAgentRelay.pipe(
    Effect.flatMap((relay) => relay.sync),
    Effect.provide(
      PersonalAgentRelay.layer.pipe(
        Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secretStore)),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, async () => respond(store)),
  );
};

it.effect.each([
  ["a relay that answers", linked(), () => Response.json(SYNCED), SYNCED],
  ["no link", new Map<string, string>(), () => Response.json(SYNCED), "unlinked"],
  ["a refused link", linked(), () => Response.json(REFUSED, { status: 401 }), "unlinked"],
  [
    "a link replaced while the relay refused the old one",
    linked(),
    (store: { secrets: Secrets }) => {
      store.secrets = linked("newer");
      return Response.json(REFUSED, { status: 401 });
    },
    null,
  ],
  [
    "a refusal after which the link cannot be read",
    linked(),
    (store: { secrets: Secrets }) => {
      store.secrets = "unreadable";
      return Response.json(REFUSED, { status: 401 });
    },
    null,
  ],
  ["secrets it cannot read", "unreadable", () => Response.json(SYNCED), null],
  ["a 401 from something else", linked(), () => new Response("", { status: 401 }), null],
  ["a failing relay", linked(), () => new Response("", { status: 500 }), null],
  ["a relay without the endpoint", linked(), () => new Response("", { status: 404 }), null],
  ["no network", linked(), () => Promise.reject(new TypeError("fetch failed")), null],
] as const)("sync says only what it knows about the link: %s", ([, secrets, respond, expected]) =>
  Effect.gen(function* () {
    expect(yield* sync(secrets, respond)).toEqual(expected);
  }),
);

it.effect("sync says nothing about the link when the relay never answers", () =>
  Effect.gen(function* () {
    const answer = yield* Effect.forkChild(
      sync(linked(), () => new Promise<Response>(() => {})),
      { startImmediately: true },
    );
    yield* TestClock.adjust("15 seconds");
    expect(yield* Fiber.join(answer)).toBeNull();
  }),
);
