import { describe, expect, it } from "@effect/vitest";
import { FWAI_CONFIRM_CARD_ARGUMENTS_MAX } from "@t3tools/contracts";

import { cardArguments, cardSummary } from "./confirmCardText.ts";

describe("a confirm card's arguments", () => {
  it("show every field, cutting long ones to their share and saying how much", () => {
    const shown = cardArguments("t3_thread_send", {
      body: "x".repeat(5_000),
      threadId: "thread-1",
      reason: "the AI's own words",
    });
    expect(shown.arguments).toContain('"threadId": "thread-1"');
    expect(shown.arguments).toContain('"body": "xxx');
    expect(shown.arguments).not.toContain("the AI's own words");
    expect(shown.arguments.length).toBeLessThan(FWAI_CONFIRM_CARD_ARGUMENTS_MAX + 200);
    expect(shown.truncated).toHaveLength(1);
    expect(shown.truncated[0]!.field).toBe("body");
    expect(shown.truncated[0]!.omitted).toBeGreaterThan(3_000);
    expect(shown.note).toBe("the AI's own words");
    expect(
      cardSummary({
        tool: "t3_thread_send",
        permissions: [],
        arguments: shown.arguments,
        truncated: shown.truncated,
      }),
    ).toContain(`Cut short: body (${shown.truncated[0]!.omitted} characters left out)`);
  });

  it("never show a secret's value", () => {
    const pasted = cardArguments("request_secret", { label: "GitHub", value: "ghp_secret" });
    expect(pasted.arguments).not.toContain("ghp_secret");
    expect(pasted.arguments).toContain('"label": "GitHub"');
    expect(pasted.arguments).toContain("[hidden: 10 characters]");
    const nested = cardArguments("t3_mcp_server_update", {
      env: { API_KEY: "k-1", token: "t-1", secret: { value: "s-1" } },
      headers: { authorization: "Bearer a-1" },
      command: "npx server",
    });
    for (const value of ["k-1", "t-1", "s-1", "a-1"]) {
      expect(nested.arguments).not.toContain(value);
    }
    expect(nested.arguments).toContain("npx server");
  });

  it("hide secrets under prefixed names, and show the names that only point at one", () => {
    const shown = cardArguments("t3_mcp_server_update", {
      env: {
        GITHUB_TOKEN: "v-1",
        OPENAI_API_KEY: "v-2",
        WEBHOOK_SECRET: "v-3",
        DB_PASSWORD: "v-4",
      },
      headers: { "X-API-Key": "v-5", Authorization: "Bearer v-6", Cookie: "v-7" },
      accessToken: "v-8",
      clientSecret: "v-9",
      secretRef: "ref-1",
      secretName: "name-1",
      secretId: "id-1",
      tokenCount: "count-1",
    });
    for (let index = 1; index <= 9; index += 1) {
      expect(shown.arguments).not.toContain(`v-${index}`);
    }
    for (const value of ["ref-1", "name-1", "id-1", "count-1"]) {
      expect(shown.arguments).toContain(value);
    }
  });
});
