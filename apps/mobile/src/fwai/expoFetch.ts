// Metro resolves the app's `expo/fetch` imports here (fwai-cn-edge-metro.js); this file's own
// import is the real module.
import { installedCnEdgeRoute, makeCnEdgeFetch } from "@t3tools/client-runtime/fwai/cn-edge";
import { fetch as expoFetch } from "expo/fetch";

export * from "expo/fetch";

const platformFetch = expoFetch as unknown as typeof globalThis.fetch;

export const fetch = ((input: string | URL, init?: RequestInit) => {
  const route = installedCnEdgeRoute();
  return route === null
    ? platformFetch(input, init)
    : makeCnEdgeFetch(platformFetch, route)(input, init);
}) as unknown as typeof expoFetch;
