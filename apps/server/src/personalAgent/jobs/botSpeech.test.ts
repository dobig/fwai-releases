import { expect, it } from "vite-plus/test";

import { withoutNumbers } from "./quietReply.ts";

it("the numbers of questions are not read out, and stay where the cards need them", () => {
  const said = [
    ["要合进正式版吗？（id: i5256）", "要合进正式版吗？"],
    ["两件要你定：`id: i12, i15.2`。", "两件要你定：。"],
    ["就这一件。\nid: i5261", "就这一件。"],
    ["Which one? [id: i7]", "Which one?"],
  ] as const;
  for (const [text, shown] of said) expect(withoutNumbers(text)).toBe(shown);
  for (const same of [
    "```options\nid: i12\nlabel: 合并\n- 合并\n- 先看\n```",
    "订单 id: 5256 找到了",
    "i12 号货架空了",
  ]) {
    expect(withoutNumbers(same)).toBe(same);
  }
});
