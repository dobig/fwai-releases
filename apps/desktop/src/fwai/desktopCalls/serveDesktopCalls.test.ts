import { assert, describe, it } from "@effect/vitest";
import {
  type FwaiDesktopRequest,
  ThreadId,
  FwaiDesktopRequestId,
  type FwaiDesktopResponse,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { handleDesktopCall } from "./desktopCallHandlers.ts";
import { layerNetwork } from "./desktopCalls.testkit.ts";
import { serveDesktopCalls } from "./serveDesktopCalls.ts";

class UpdatesDisabled extends Schema.TaggedError<UpdatesDisabled>()("UpdatesDisabled", {
  message: Schema.String,
}) {}

const request = (id: string): FwaiDesktopRequest => ({
  requestId: FwaiDesktopRequestId.make(id),
  call: { action: "read" },
});

/** The server's side of a link: requests go in, answers are recorded. */
const makeLink = Effect.gen(function* () {
  const requests = yield* Queue.unbounded<FwaiDesktopRequest, Cause.Done>();
  const responses: Array<FwaiDesktopResponse> = [];
  const answered = yield* Queue.unbounded<FwaiDesktopResponse>();
  return {
    requests,
    responses,
    answered,
    client: {
      serve: Stream.fromQueue(requests),
      respond: (response: FwaiDesktopResponse) =>
        Effect.sync(() => responses.push(response)).pipe(
          Effect.andThen(Queue.offer(answered, response)),
          Effect.asVoid,
        ),
    },
  };
});

describe("serveDesktopCalls", () => {
  it.effect("answers a read with this app's version, platform and architecture", () =>
    Effect.gen(function* () {
      const link = yield* makeLink;
      yield* serveDesktopCalls(link.client, handleDesktopCall, yield* Effect.scope).pipe(
        Effect.provide(layerNetwork()),
        Effect.forkScoped,
      );
      yield* Queue.offer(link.requests, request("request-1"));
      assert.deepStrictEqual(yield* Queue.take(link.answered), {
        requestId: FwaiDesktopRequestId.make("request-1"),
        outcome: {
          type: "ok",
          result: {
            action: "read",
            desktop: { appVersion: "1.0.21", platform: "darwin", arch: "arm64" },
          },
        },
      });
    }).pipe(Effect.scoped),
  );

  it.effect("logs each call with who asked, and a request from an older server without", () =>
    Effect.gen(function* () {
      const logged: Array<Record<string, unknown>> = [];
      const capture = Logger.make(({ fiber }) => {
        logged.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
      });
      const link = yield* makeLink;
      yield* serveDesktopCalls(link.client, handleDesktopCall, yield* Effect.scope).pipe(
        Effect.provide(Layer.mergeAll(layerNetwork(), Logger.layer([capture]))),
        Effect.forkScoped,
      );
      const threadId = ThreadId.make("thread-1");
      yield* Queue.offer(link.requests, {
        ...request("request-1"),
        origin: { caller: "thread", threadId, startedBy: "message" },
      });
      yield* Queue.take(link.answered);
      yield* Queue.offer(link.requests, request("request-2"));
      yield* Queue.take(link.answered);
      assert.deepStrictEqual(logged, [
        {
          component: "fwai-desktop-calls",
          action: "read",
          caller: "thread",
          threadId,
          startedBy: "message",
        },
        { component: "fwai-desktop-calls", action: "read" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("answers a failed call with its message", () =>
    Effect.gen(function* () {
      const link = yield* makeLink;
      yield* serveDesktopCalls(
        link.client,
        () => Effect.fail(new UpdatesDisabled({ message: "Updates are disabled by policy." })),
        yield* Effect.scope,
      ).pipe(Effect.forkScoped);
      yield* Queue.offer(link.requests, request("request-1"));
      assert.deepStrictEqual((yield* Queue.take(link.answered)).outcome, {
        type: "error",
        message: "Updates are disabled by policy.",
      });
    }).pipe(Effect.scoped),
  );
});
