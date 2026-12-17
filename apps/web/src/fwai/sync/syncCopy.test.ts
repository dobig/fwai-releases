import type { FwaiSyncEvent } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getMessages } from "gt-react";
import { eventDescription, holdDescription } from "./syncCopy";

const diverged = (repo: string): FwaiSyncEvent =>
  ({
    id: "e1",
    bindingId: "b1",
    at: "2026-12-13T00:00:00.000Z",
    type: "git-diverged",
    repo,
    savedBranches: [{ branch: "fwai-conflict/main-mac", sha: "a".repeat(40) }],
    paths: [],
  }) as unknown as FwaiSyncEvent;

describe("sync copy for the folder's own repository", () => {
  it.each(["", ".", "./"])("does not print %j as a repository name", async (repo) => {
    const m = await getMessages();
    const text = eventDescription(diverged(repo), m);
    expect(text).toBe(
      "Git history diverged; the cloud's was kept and your branch tips saved as fwai-conflict/main-mac.",
    );
  });

  it("names a nested repository", async () => {
    const m = await getMessages();
    expect(eventDescription(diverged("packages/app"), m)).toContain("diverged in packages/app;");
  });

  it("words a local git hold in the folder itself without a path", async () => {
    const m = await getMessages();
    expect(holdDescription({ reason: "git-local", repo: "." }, m)).toBe(
      "A git command is running in this folder. Sync resumes when it ends.",
    );
  });
});
