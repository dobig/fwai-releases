import * as NodeUtil from "node:util";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import { T3_CLI_COMMANDS } from "../feedback/FeedbackReport.ts";

const help = Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
  "--help",
]).pipe(
  Effect.andThen(TestConsole.logLines),
  // Vite+ task runs set FORCE_COLOR, which colors the command names.
  Effect.map((lines) => NodeUtil.stripVTControlCharacters(lines.join("\n"))),
  Effect.provide(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      FetchHttpClient.layer,
      NetService.layer,
      Layer.fresh(TestConsole.layer),
    ),
  ),
);

const listsCommand = (text: string, name: string) =>
  new RegExp(`^\\s+${name}(\\s|$)`, "m").test(text);

it.effect("fwai --help leaves out the commands of features fwai keeps off", () =>
  Effect.gen(function* () {
    const text = yield* help;
    expect(listsCommand(text, "thread")).toBe(true);
    expect(listsCommand(text, "environment")).toBe(false);
    expect(listsCommand(text, "feedback")).toBe(false);
  }),
);

it("feedback subjects drop the unlisted commands", () => {
  expect(T3_CLI_COMMANDS).toContain("t3 thread");
  expect(T3_CLI_COMMANDS.filter((path) => /^t3 (environment|feedback)\b/.test(path))).toEqual([]);
});
