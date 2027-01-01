import { withJobNames } from "@t3tools/shared/fwaiJobCards";
import { assert, it } from "@effect/vitest";

import { plainWords } from "./jobWords.ts";

it("takes away Markdown marks and nothing of a file's name", () => {
  for (const [text, words] of [
    ["请**合并**吧，__重要__：~~旧的~~ `a_b`", "请合并吧，重要：旧的 a_b"],
    ["**改 `__init__` 吧**。", "改 __init__ 吧。"],
    ["看 __FILE__ 和 __MAX_SIZE__，__很重要__", "看 __FILE__ 和 __MAX_SIZE__，很重要"],
    ["改 __init__.py 和 pkg/__main__.py", "改 __init__.py 和 pkg/__main__.py"],
    ["src/**/*.ts 和 test/**/*.ts", "src/**/*.ts 和 test/**/*.ts"],
    ["**/*.ts、**/*.tsx", "**/*.ts、**/*.tsx"],
    ["2**3 和 4**5", "2**3 和 4**5"],
  ] as const) {
    assert.equal(plainWords(text), words);
  }
});

it("names jobs by their number, but not files that are called like one", () => {
  const names = new Map([
    [4, "写日志"],
    [5, "改字"],
  ]);
  for (const [text, words] of [
    ["J4 好了，见J5。", "“写日志” 好了，见“改字”。"],
    ["J4/J5 都好了", "“写日志”/“改字” 都好了"],
    ["J4_config.json、J4.json、J4-old", "J4_config.json、J4.json、J4-old"],
    ["/tmp/J4/a.txt 和 out/J5", "/tmp/J4/a.txt 和 out/J5"],
  ] as const) {
    assert.equal(withJobNames(text, names), words);
  }
});
