import { describe, expect, it } from "vite-plus/test";

import { createArgs } from "../../localSync/mutagenEngine.ts";
import { classify, FWAI_SYNC_EPHEMERAL_IGNORES, loserHandling } from "./fileClasses.ts";

const handling = (path: string) => loserHandling(classify(path));

describe("file classes", () => {
  it("keeps authored files, including generated code and lockfiles, as copies", () => {
    for (const path of ["src/a.ts", "package-lock.json", "src/gen/schema.ts", ".git/config"]) {
      expect([path, classify(path).class, handling(path)]).toEqual([path, "authored", "copy"]);
    }
  });

  it("drops what git rebuilds or only logs", () => {
    for (const path of [".git/FETCH_HEAD", ".git/ORIG_HEAD", ".git/logs/HEAD", "a/.git/logs/x"]) {
      expect([path, handling(path)]).toEqual([path, "drop"]);
    }
  });

  it("treats the index and refs as coordination state, grouped by repository", () => {
    expect(classify(".git/index")).toEqual({ class: "git-index", group: ".git/HEAD", repo: "" });
    expect(classify("lib/.git/refs/heads/main")).toEqual({
      class: "git-ref",
      group: "lib/.git/HEAD",
      repo: "lib",
    });
    expect(classify(".git/packed-refs").class).toBe("git-ref");
    expect(classify(".git/rebase-merge/done").class).toBe("git-state");
    expect(handling(".git/index")).toBe("git-index");
    expect(handling(".git/HEAD")).toBe("git-ref");
  });

  it("groups a SQLite database with its journals", () => {
    expect(classify("db/app.sqlite")).toEqual({
      class: "sqlite",
      group: "db/app.sqlite",
      repo: null,
    });
    expect(classify("db/app.sqlite-wal").group).toBe("db/app.sqlite");
    expect(classify("db/app.sqlite-journal").group).toBe("db/app.sqlite");
    expect(handling("db/app.sqlite")).toBe("copy");
  });

  it("never syncs locks, editor swaps or the cloud server's own git bookkeeping", () => {
    const args = createArgs({
      id: "bindingone",
      localPath: "/Users/me/app",
      environmentId: "env-1" as never,
      remotePath: "/workspace/app",
      ignores: ["node_modules"],
      uploadLimitBytesPerSecond: null,
      paused: false,
      createdAt: "2026-12-17T00:00:00.000Z",
      initialSyncedAt: null,
    });
    const ignores = args.flatMap((arg, index) => (args[index - 1] === "--ignore" ? [arg] : []));
    expect(ignores).toEqual([...FWAI_SYNC_EPHEMERAL_IGNORES, "node_modules"]);
    for (const pattern of [
      ".git/**/*.lock",
      ".*.swp",
      ".#*",
      "*-shm",
      ".git/refs/t3",
      ".git/refs/t3code",
      ".git/index.t3-refresh*",
      ".git/t3-checkpoint-index*",
      ".git/objects/tmp_objdir-t3*",
    ]) {
      expect(ignores).toContain(pattern);
    }
    expect(args).toContain("fwai-ignores=2");
  });
});
