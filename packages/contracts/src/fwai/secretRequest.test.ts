import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SecretRequestAnswerInput } from "../secretRequest.ts";

const decode = Schema.decodeUnknownSync(SecretRequestAnswerInput);
const base = { threadId: "thread-1", turnItemId: "item-1" };

describe("SecretRequestAnswerInput with the vault", () => {
  it("keeps Save to vault on a typed answer, and a plain answer stays plain", () => {
    const saveToVault = { name: "GitHub", kind: "token", scope: "global", domains: [] };
    expect(decode({ ...base, answer: { type: "save", secret: "s", saveToVault } }).answer).toEqual({
      type: "save",
      secret: "s",
      saveToVault,
    });
    expect(decode({ ...base, answer: { type: "save", secret: "s" } }).answer).toEqual({
      type: "save",
      secret: "s",
    });
  });

  it("keeps the site the user left on the card, a host or null for any site", () => {
    for (const site of ["login.example.com", null]) {
      expect(decode({ ...base, answer: { type: "save", secret: "s", site } }).answer).toEqual({
        type: "save",
        secret: "s",
        site,
      });
    }
  });

  it("answers with a vault entry", () => {
    expect(
      decode({ ...base, answer: { type: "vault", entryId: "entry-1", alsoAllowProject: true } })
        .answer,
    ).toEqual({ type: "vault", entryId: "entry-1", alsoAllowProject: true });
  });
});
