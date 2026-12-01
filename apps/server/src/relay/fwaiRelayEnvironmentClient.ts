import { FwaiRelayApi } from "@t3tools/contracts/fwai/relayApi";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

/** fwai: `makeRelayEnvironmentClient` for the endpoints fwai adds to the relay. */
export const makeFwaiRelayEnvironmentClient = (connection: {
  readonly url: string;
  readonly environmentCredential: string;
}) =>
  HttpApiClient.make(FwaiRelayApi, {
    baseUrl: connection.url,
    transformClient: HttpClient.mapRequest(
      HttpClientRequest.setHeader("authorization", `Bearer ${connection.environmentCredential}`),
    ),
  }).pipe(Effect.provide(FetchHttpClient.layer));
