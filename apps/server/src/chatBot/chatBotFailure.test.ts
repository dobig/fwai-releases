import { assert, it } from "@effect/vitest";
import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";

import { runFailure } from "./chatBotFailure.ts";

const detailOf = (message: string) =>
  runFailure(
    { id: "run-1", status: "failed" } as Pick<OrchestrationV2Run, "id" | "status">,
    [
      { id: "error-1", type: "error", runId: "run-1", ordinal: 1, failure: { message } },
    ] as unknown as ReadonlyArray<OrchestrationV2TurnItem>,
  ).detail;

// Every input an earlier rule cleaned stays here, so a broader rule cannot drop one unseen.
const cleaned: ReadonlyArray<readonly [string, string]> = [
  ["open /Users/alice/acme/src/x.ts failed", "open [path] failed"],
  ["open /home/alice/acme/x.ts failed", "open [path] failed"],
  ["open /root/.codex/config.toml failed", "open [path] failed"],
  ["open /var/folders/x/y failed", "open [path] failed"],
  ["open /tmp/run-1/out.json failed", "open [path] failed"],
  ["open /private/var/x failed", "open [path] failed"],
  ["open /opt/acme/bin failed", "open [path] failed"],
  ["open /etc/acme/secret.conf failed", "open [path] failed"],
  ["open /mnt/data/x failed", "open [path] failed"],
  ["open /Volumes/Work/acme failed", "open [path] failed"],
  ["open ~/.codex/config.toml failed", "open [path] failed"],
  ["open C:\\Users\\alice\\acme\\x.ts failed", "open [path] failed"],
  ["open '/workspace/acme-internal/.env' failed", "open '[path]' failed"],
  ["at /srv/app/index.js and /usr/local/bin/codex", "at [path] and [path]"],
  ["cache /Library/Caches/acme failed", "cache [path] failed"],
  ["import file:///Users/alice/acme-secret/src/x.mjs failed", "import [path] failed"],
  ["at (file:///home/alice/x.js:10:3)", "at ([path])"],
  ["Bearer abc.def.ghi rejected", "Bearer [redacted] rejected"],
  ["api_key=sk-live-0123456789abcdef, retry", "api_key=[redacted], retry"],
  [
    "POST https://api.example.com/v1/models?key=abc failed",
    "POST https://api.example.com/v1/models failed",
  ],
];

it("cleans paths, file URLs and keys from a provider's error, and keeps URL paths", () => {
  for (const [input, expected] of cleaned) assert.strictEqual(detailOf(input), expected, input);
  assert.strictEqual(
    detailOf("unknown provider for model gpt-6-astra"),
    "unknown provider for model gpt-6-astra",
  );
});
