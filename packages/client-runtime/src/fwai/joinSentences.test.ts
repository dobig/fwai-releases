import { expect, it } from "vite-plus/test";

import { joinSentences } from "./joinSentences.ts";

it("puts a space between sentences only where the language uses one", () => {
  expect(joinSentences(["Could not load:", null, "Not found. Try again."])).toBe(
    "Could not load: Not found. Try again.",
  );
  expect(joinSentences(["无法加载：", "找不到。", "请重试。"])).toBe("无法加载：找不到。请重试。");
  expect(joinSentences(["불러오지 못했습니다.", "다시 시도하세요."])).toBe(
    "불러오지 못했습니다. 다시 시도하세요.",
  );
});
