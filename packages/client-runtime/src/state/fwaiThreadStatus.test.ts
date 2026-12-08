import { describe, expect, it } from "vite-plus/test";

import { resolveThreadListStatus, shouldRecedeThreadListRow } from "./threadStatus.ts";

describe("fwai thread list status", () => {
  const idle = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };

  it("shows an agent's share proposal as a Request, below the agent's own requests", () => {
    expect(resolveThreadListStatus({ ...idle, proposedShareCount: 1 })).toBe("request");
    expect(
      resolveThreadListStatus({ ...idle, hasPendingApprovals: true, proposedShareCount: 1 }),
    ).toBe("approval");
    expect(
      resolveThreadListStatus({ ...idle, hasPendingUserInput: true, proposedShareCount: 1 }),
    ).toBe("input");
    expect(resolveThreadListStatus({ ...idle, proposedShareCount: 0 })).toBe("ready");
  });

  it("keeps a proposed share row forward", () => {
    expect(
      shouldRecedeThreadListRow({
        status: "request",
        isUnread: false,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(false);
  });
});
