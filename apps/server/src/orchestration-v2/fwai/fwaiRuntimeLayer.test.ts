import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import {
  environmentId,
  layerEnvironment,
  seedThread,
  sendUserMessage,
} from "./fwaiRuntime.testkit.ts";

const causeChain = (error: unknown): string => {
  const messages: Array<string> = [];
  let current = error;
  while (current instanceof Error) {
    messages.push(current.message);
    current = current.cause;
  }
  if (typeof current === "string") messages.push(current);
  return messages.join(" <- ");
};

it.layer(layerEnvironment(environmentId))("fwai runtime layers", (it) => {
  it.effect("holds a colleague's request thread to the personal agent's read-only policy", () =>
    Effect.gen(function* () {
      // A request thread resolves through PersonalAgentRuntimePolicy; with no agent directory set,
      // it refuses the turn instead of running it under the thread's full-access mode.
      const request = yield* seedThread(
        "personal-agent-request",
        "Requests",
        ThreadId.make("personal-agent-req-wiring"),
      );
      const refused = yield* sendUserMessage(request, "request", "Read the release notes").pipe(
        Effect.flip,
      );
      assert.include(causeChain(refused), "cannot enforce read-only triage");

      const ordinary = yield* seedThread("personal-agent-ordinary", "Ordinary");
      const started = yield* sendUserMessage(ordinary, "ordinary", "Read the release notes");
      assert.isDefined(started);
    }),
  );
});
