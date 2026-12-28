import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ClientCapabilities from "../../platform/capabilities.ts";
import * as ManagedRelay from "../../relay/managedRelay.ts";
import { listSeenGuides, markGuideSeen } from "./featureGuideRelay.ts";

const failure = (status?: number) =>
  new ManagedRelay.ManagedRelayRequestFailedError({
    action: "call relay chat",
    cause: new Error("failed"),
    ...(status === undefined ? {} : { status }),
  });

const relayWith = (
  answer: Effect.Effect<unknown, ManagedRelay.ManagedRelayClientError>,
  signedIn: ReadonlyArray<string>,
) => {
  let asked = 0;
  return Layer.mergeAll(
    Layer.succeed(ClientCapabilities.CloudSession, {
      // Who is signed in each time it is asked: an account can change under a request.
      identity: Effect.sync(() =>
        Option.some({ accountId: signedIn[Math.min(asked++, signedIn.length - 1)]! }),
      ),
      clerkToken: Effect.succeed("token"),
    }),
    Layer.succeed(ManagedRelay.ManagedRelayClient, {
      chatCall: () => answer,
    } as unknown as ManagedRelay.ManagedRelayClient["Service"]),
  );
};

const MARK = { guideId: "fwai-bot", end: "phone" } as const;
const seen = Effect.succeed({ seen: [MARK] });

it.effect.each([
  ["the marks", seen, ["alice"], [MARK]],
  ["a relay without the endpoint", Effect.fail(failure(404)), ["alice"], "unsupported"],
  ["a relay with a problem", Effect.fail(failure(500)), ["alice"], "unreachable"],
  ["no network", Effect.fail(failure()), ["alice"], "unreachable"],
  ["another account now", seen, ["alice", "bob"], "unreachable"],
] as const)("reads %s", ([_name, answer, signedIn, expected]) =>
  Effect.gen(function* () {
    expect(yield* listSeenGuides("alice")).toEqual(expected);
  }).pipe(Effect.provide(relayWith(answer, signedIn))),
);

it.effect("keeps a mark another account's session would have sent", () =>
  Effect.gen(function* () {
    expect(yield* markGuideSeen("alice", MARK)).toBe(false);
  }).pipe(Effect.provide(relayWith(seen, ["bob"]))),
);
