import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { PreviewAutomationVaultFillError } from "../previewAutomation.ts";
import { ThreadId } from "../baseSchemas.ts";
import { VAULT_FILL_FAILURE_MESSAGES, vaultFillFailureFromDetail } from "./vault.ts";

const threadId = ThreadId.make("thread-1");

describe("a refused secretRef fill", () => {
  it("says a different next step for each reason", () => {
    const messages = (["domain_mismatch", "page_not_https", "site_not_confirmed"] as const).map(
      (reason) => new PreviewAutomationVaultFillError({ threadId, reason }).message,
    );
    expect(new Set(messages).size).toBe(3);
    expect(messages[2]).toContain("forPage: true");
    expect(VAULT_FILL_FAILURE_MESSAGES.vault_unavailable_on_host).toContain("this secret");
  });

  it("names the page's host and the sites the ref may go to", () => {
    const error = new PreviewAutomationVaultFillError({
      threadId,
      ...Option.getOrThrow(
        vaultFillFailureFromDetail({
          reason: "domain_mismatch",
          pageHost: "evil.test",
          allowedDomains: ["example.com"],
        }),
      ),
    });
    expect(error.message).toContain("evil.test");
    expect(error.message).toContain("pages on example.com");
  });

  it("reads a reason alone, as older hosts report it, and nothing else", () => {
    expect(vaultFillFailureFromDetail("page_not_https")).toEqual(
      Option.some({ reason: "page_not_https" }),
    );
    expect(Option.isNone(vaultFillFailureFromDetail("something_else"))).toBe(true);
    expect(Option.isNone(vaultFillFailureFromDetail({ reason: 1 }))).toBe(true);
  });
});
