// fwai-brand-ignore-file: the cases spell upstream's hosts on purpose.
import { describe, expect, it } from "vite-plus/test";

import { upstreamHostHits } from "./fwai-upstream-hosts.ts";

const reasons = (text: string) => upstreamHostHits(text).map((hit) => [hit.host, hit.reason]);

describe("upstreamHostHits", () => {
  it("flags requests to upstream's account and hosted services", () => {
    for (const [text, host] of [
      ["https://api.clerk.com/v1/users", "api.clerk.com"],
      ["https://clerk.t3.codes/v1/client", "clerk.t3.codes"],
      ["https://happy-cat-12.clerk.accounts.dev/oauth/token", "happy-cat-12.clerk.accounts.dev"],
      ["https://t3.chat/api/t3code/link", "t3.chat"],
      ["https://app.t3.codes/approve-agent", "app.t3.codes"],
      ["https://api.t3.codes", "api.t3.codes"],
      ["wss://relay.t3.codes/v1/connect", "relay.t3.codes"],
      ["https://nightly.app.t3.codes", "nightly.app.t3.codes"],
      ["curl -fsSL https://t3.codes/install.sh | sh", "t3.codes"],
    ]) {
      expect(reasons(text!)).toEqual([[host, null]]);
    }
  });

  it("allows the listed strings that never become a request", () => {
    expect(reasons("https://t3.codes/schema/t3.json")[0]?.[1]).toMatch(/never fetched/);
    expect(reasons("You confirm the link on t3.chat.")[0]?.[1]).toMatch(/not a URL/);
    expect(reasons("Outside MCP clients get app.t3.codes thread links")[0]?.[1]).toMatch(/log/);
  });

  it("ignores fwai's hosts and lookalikes", () => {
    for (const text of [
      "https://chat.fwaii.com",
      "https://raw.githubusercontent.com/dobig/fwai-releases/prod/scripts/install.sh",
      "my-t3.codes.example",
      "clerkToken",
      "t3.chatty",
    ]) {
      expect(upstreamHostHits(text)).toEqual([]);
    }
  });
});
