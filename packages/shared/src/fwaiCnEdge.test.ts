import { describe, expect, it } from "@effect/vitest";

import { cnEdgeEnabled, cnEdgeUrl } from "./fwaiCnEdge.ts";

describe("cnEdgeUrl", () => {
  it("moves only the edge nginx's whitelisted tunnel hosts", () => {
    expect(cnEdgeUrl("https://relay.fwaii-tunnel.com/v1/client/dpop-token?x=1#y")).toBe(
      "https://relay.cn.fwaii.com/v1/client/dpop-token?x=1#y",
    );
    expect(cnEdgeUrl("https://relay-staging.fwaii-tunnel.com")).toBe(
      "https://relay-staging.cn.fwaii.com/",
    );
    expect(cnEdgeUrl("wss://prod-0123456789abcdef.fwaii-tunnel.com:443/ws?token=t")).toBe(
      "wss://prod-0123456789abcdef.cn.fwaii.com/ws?token=t",
    );
    expect(cnEdgeUrl("https://STAGING-0123456789ABCDEF.fwaii-tunnel.com/api")).toBe(
      "https://staging-0123456789abcdef.cn.fwaii.com/api",
    );
    expect(cnEdgeUrl("https://cloud-staging.fwaii-tunnel.com/v1/cloud-environment")).toBe(
      "https://cloud-staging.cn.fwaii.com/v1/cloud-environment",
    );
    expect(cnEdgeUrl("https://cloud.fwaii-tunnel.com/v1/cloud-environment/start")).toBe(
      "https://cloud.cn.fwaii.com/v1/cloud-environment/start",
    );
    for (const url of [
      "https://relay-db-staging.fwaii-tunnel.com/",
      "https://cloud-dev.fwaii-tunnel.com/",
      "https://prod-0123456789abcde.fwaii-tunnel.com/",
      "https://dev-0123456789abcdef.fwaii-tunnel.com/",
      "https://x.relay.fwaii-tunnel.com/",
      "https://relay.fwaii-tunnel.com.evil.example/",
      "https://user@relay.fwaii-tunnel.com/",
      "https://relay.fwaii-tunnel.com:8443/",
      "http://relay.fwaii-tunnel.com/",
      "ws://relay.fwaii-tunnel.com/",
      "https://api.fwaii.com/",
      "https://chat.fwaii.com/",
      "https://relay.cn.fwaii.com/",
    ]) {
      expect(cnEdgeUrl(url)).toBeNull();
    }
  });

  it("is on unless T3CODE_FWAI_CN_EDGE is off", () => {
    expect([undefined, null, "", "on", "1"].map(cnEdgeEnabled)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(["off", " OFF "].map(cnEdgeEnabled)).toEqual([false, false]);
  });
});
