import { assert, it } from "@effect/vitest";
import { ChatBotDeliveryId } from "@t3tools/contracts";
import { FwaiRelayApi } from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { isMissingRoute } from "./ChatBotRelay.ts";

const askFailure = (response: Response) =>
  HttpApiClient.make(FwaiRelayApi, { baseUrl: "https://relay.test" }).pipe(
    Effect.flatMap((relay) =>
      relay.fwaiChatBotPermissions.askChatBotPermissions({
        params: { deliveryId: ChatBotDeliveryId.make("d1") },
        payload: { items: [{ permission: "fwai.pulls.merge" }], reason: "merge" },
      }),
    ),
    Effect.flip,
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, response.clone())),
      ),
    ),
  );

it.effect("tells a relay without the route from one that failed", () =>
  Effect.gen(function* () {
    const missing = yield* askFailure(new Response("Not Found", { status: 404 }));
    assert.isTrue(isMissingRoute(missing));
    // The relay's own fallback for an unknown route answers 404 with no body.
    assert.isTrue(isMissingRoute(yield* askFailure(new Response(null, { status: 404 }))));
    const broken = yield* askFailure(new Response("Bad Gateway", { status: 502 }));
    assert.isFalse(isMissingRoute(broken));
    const gone = yield* askFailure(
      Response.json(
        { _tag: "RelayChatBotNotFoundError", code: "chat_bot_not_found", traceId: "t" },
        {
          status: 404,
        },
      ),
    );
    assert.isFalse(isMissingRoute(gone));
  }),
);
