// oxlint-disable effecttsgo/node-builtin-import -- Exercise the CLI with isolated executable fixtures.
import * as NodeStream from "node:stream";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";
import { matchAgentAnswer, pickAgent } from "./triage.ts";

it.each([
  { answer: "2", picked: "codex" },
  { answer: "CLAUDE", picked: "claude" },
  { answer: "3", picked: undefined },
])("the agent picker reads $answer as $picked", ({ answer, picked }) => {
  expect(matchAgentAnswer([{ id: "claude" }, { id: "codex" }], answer)?.id).toBe(picked);
});

it.effect.each([{ label: "Ctrl+C", key: "\x03" }])(
  "returns undefined when the agent picker is cancelled with $label",
  ({ key }) =>
    Effect.gen(function* () {
      const input = new NodeStream.PassThrough();
      const output = Object.assign(new NodeStream.PassThrough(), { isTTY: true });
      output.once("data", () => input.write(key));

      const picked = yield* pickAgent(
        [
          { id: "claude", label: "Claude Code" },
          { id: "codex", label: "Codex" },
        ],
        input,
        output,
      );

      assert.isUndefined(picked);
    }),
);
