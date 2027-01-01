import { describe, expect, it } from "vite-plus/test";

import { QUIET_REPLY, withoutQuietReply } from "./fwaiQuietReply.ts";

describe("a reply that has nothing for the user", () => {
  it("is empty from its first character to its last, however it comes in", () => {
    const shown = Array.from({ length: QUIET_REPLY.length }, (_, index) =>
      withoutQuietReply(QUIET_REPLY.slice(0, index + 1), true),
    );
    expect(new Set(shown)).toEqual(new Set([""]));
    expect(
      [QUIET_REPLY, `\n${QUIET_REPLY}\n`, `\`${QUIET_REPLY}\``].map((text) =>
        withoutQuietReply(text, false),
      ),
    ).toEqual(["", "", ""]);
  });

  it("is only the mark itself: anything said stays, also when it says that nothing is new", () => {
    for (const text of ["没有新文件。", "[nothing", "[说明](/tmp/a.md)", `见 ${QUIET_REPLY}`]) {
      expect(withoutQuietReply(text, false)).toBe(text);
    }
    expect(withoutQuietReply("[说明](/tmp/a.md)", true)).toBe("[说明](/tmp/a.md)");
    expect(withoutQuietReply(`有一个新文件。\n\n${QUIET_REPLY}`, false)).toBe("有一个新文件。");
  });
});
