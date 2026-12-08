import { describe, expect, it } from "vite-plus/test";

import { chatSearchSegments } from "./chatSearch.ts";

describe("chatSearchSegments", () => {
  it("marks every term, case-insensitively, Chinese included", () => {
    expect(chatSearchSegments("明天部署到预发布环境", "预发布")).toEqual([
      { text: "明天部署到", match: false, start: 0 },
      { text: "预发布", match: true, start: 5 },
      { text: "环境", match: false, start: 8 },
    ]);
    expect(chatSearchSegments("Deploy the STAGING build", "staging deploy")).toEqual([
      { text: "Deploy", match: true, start: 0 },
      { text: " the ", match: false, start: 6 },
      { text: "STAGING", match: true, start: 11 },
      { text: " build", match: false, start: 18 },
    ]);
  });

  it("joins overlapping matches and leaves text without one plain", () => {
    expect(chatSearchSegments("aaaa", "aa")).toEqual([{ text: "aaaa", match: true, start: 0 }]);
    expect(chatSearchSegments("nothing here", "部署")).toEqual([
      { text: "nothing here", match: false, start: 0 },
    ]);
  });
});
