import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  chatBotGroupTarget,
  chatBotProjectOrder,
  chatBotThreadChoice,
  chatBotThreadRowDetail,
  chatBotThreadOptions,
  chatBotThreadProjectTitle,
  type ChatBotCandidateThread,
  resolveChatBotProjectChoice,
} from "./fwaiChatBotPickers.ts";

const env = EnvironmentId.make("env-1");
const otherEnv = EnvironmentId.make("env-2");
const at = (minute: number) => `2026-12-23T10:${String(minute).padStart(2, "0")}:00.000Z`;

function thread(
  id: string,
  minute: number,
  overrides: Partial<Omit<ChatBotCandidateThread, "id">> & { readonly title?: string } = {},
) {
  return {
    environmentId: env,
    id: ThreadId.make(id),
    title: overrides.title ?? `Thread ${id}`,
    branch: null,
    createdAt: at(0),
    updatedAt: at(minute),
    latestUserMessageAt: at(minute),
    latestUserAuthoredMessageAt: at(minute),
    opens: null,
    lineage: { relationshipToParent: null },
    ...overrides,
  } as const;
}

const options = (threads: ReadonlyArray<ReturnType<typeof thread>>, query = "") =>
  chatBotThreadOptions(threads, { environmentId: env, boundThreadIds: new Set(["bound"]), query });

describe("chatBotThreadOptions", () => {
  it("greys shared and bound threads and leaves out what can never be bound", () => {
    const listed = options([
      thread("ok", 9),
      thread("fork", 8, { lineage: { relationshipToParent: "fork" } }),
      thread("shared", 7, { shareCount: 1 }),
      thread("bound", 6),
      thread("subagent", 5, { lineage: { relationshipToParent: "subagent" } }),
      thread("delegated", 5, { delegatedFrom: { environmentId: "e" } }),
      thread("personal-agent-1", 5),
      thread("personal-agent-work-1", 5),
      thread("archived", 5, { archivedAt: at(1) }),
      thread("deleted", 5, { deletedAt: at(1) }),
      thread("side", 5, { lineage: { relationshipToParent: "fork", sideChat: true } }),
      thread("chat-bot-delivery-d1", 5),
      thread("chat-bot-topic-t1", 5),
      thread("step", 5, { lineage: { relationshipToParent: null, workflowStep: true } }),
      { ...thread("elsewhere", 9), environmentId: otherEnv },
    ]);
    expect(listed.map(({ thread, blocked }) => [thread.id, blocked])).toEqual([
      ["ok", null],
      ["fork", null],
      ["shared", "thread_shared"],
      ["bound", "thread_bound"],
    ]);
  });

  it("lists the most recently used first and matches titles", () => {
    const threads = [
      thread("old", 1, { title: "Fix the login page" }),
      thread("new", 30, { title: "Write release notes" }),
      thread("mid", 10, { title: "Fix the sidebar" }),
    ];
    expect(options(threads).map((option) => option.thread.id)).toEqual(["new", "mid", "old"]);
    expect(options(threads, "fix").map((option) => option.thread.id)).toEqual(["mid", "old"]);
  });
});

describe("chatBotThreadChoice", () => {
  const listed = options([
    thread("bound", 30),
    thread("shared", 20, { shareCount: 2 }),
    thread("ok", 10),
  ]);

  it("defaults to the first thread that can be bound, never a greyed one", () => {
    expect(chatBotThreadChoice(listed, null)?.id).toBe("ok");
    expect(chatBotThreadChoice(listed, "shared")?.id).toBe("ok");
    expect(chatBotThreadChoice(listed, "gone")?.id).toBe("ok");
  });

  it("keeps a choice that can be bound, and has none when nothing can", () => {
    expect(chatBotThreadChoice(listed, "ok")?.id).toBe("ok");
    expect(chatBotThreadChoice(options([thread("bound", 1)]), null)).toBeNull();
  });
});

describe("chatBotProjectOrder", () => {
  it("puts pinned projects first and keeps the order within each part", () => {
    const projects = [
      { id: "a", pinned: false },
      { id: "b", pinned: true },
      { id: "c", pinned: false },
      { id: "d", pinned: true },
    ];
    expect(chatBotProjectOrder(projects).map((project) => project.id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
  });
});

describe("chatBotGroupTarget", () => {
  const checkout = (id: string, workspaceRoot: string, rootPath = workspaceRoot) =>
    ({
      id: ProjectId.make(id),
      workspaceRoot,
      repositoryIdentity: {
        canonicalKey: "github.com/acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "git@github.com:acme/app",
        },
        rootPath,
      },
    }) as const;
  // Two folders of one repository share a row in the default grouping.
  const members = [checkout("nested", "/src/app/web", "/src/app"), checkout("p1", "/src/app")];
  const sameRepo = [...members, checkout("p2", "/src/app-2")];

  it("stands for the chosen folder when it is one of the group's", () => {
    expect(chatBotGroupTarget(sameRepo, "p2")?.id).toBe("p2");
    expect(chatBotGroupTarget(sameRepo, "nested")?.id).toBe("nested");
  });

  it("else stands for the group's default checkout, its repository root", () => {
    expect(chatBotGroupTarget(sameRepo, null)?.id).toBe("p1");
    expect(chatBotGroupTarget(sameRepo, "elsewhere")?.id).toBe("p1");
    expect(chatBotGroupTarget([], "p1")).toBeUndefined();
  });
});

describe("resolveChatBotProjectChoice", () => {
  const p1 = ProjectId.make("p1");
  const added = ProjectId.make("added");
  const available = { projectIds: new Set(["p1"]), firstProjectId: p1, scratchAvailable: true };

  it("keeps an offered choice, and an unknown one only while it is being handed back", () => {
    expect(
      resolveChatBotProjectChoice({ kind: "project", projectId: p1 }, available, null),
    ).toEqual({ kind: "project", projectId: p1 });
    expect(
      resolveChatBotProjectChoice({ kind: "project", projectId: added }, available, added),
    ).toEqual({ kind: "project", projectId: added });
    // Archived while the dialog is open, say: not stuck loading.
    expect(
      resolveChatBotProjectChoice({ kind: "project", projectId: added }, available, null),
    ).toEqual({ kind: "project", projectId: p1 });
  });

  it("falls back to the first project, then to no project, then to nothing", () => {
    expect(resolveChatBotProjectChoice(null, available, null)).toEqual({
      kind: "project",
      projectId: p1,
    });
    expect(
      resolveChatBotProjectChoice(
        null,
        { ...available, projectIds: new Set(), firstProjectId: null },
        null,
      ),
    ).toEqual({ kind: "scratch" });
    expect(
      resolveChatBotProjectChoice(
        { kind: "scratch" },
        { projectIds: new Set(), firstProjectId: null, scratchAvailable: false },
        null,
      ),
    ).toBeNull();
  });
});

describe("thread row detail", () => {
  const scratchRoot = "/home/me/scratch";

  it("names the scratch folder No project and an unknown project not at all", () => {
    const scratch = { title: "No project", workspaceRoot: scratchRoot, isScratch: true } as const;
    expect(chatBotThreadProjectTitle(scratch, scratchRoot)).toBe("No project");
    expect(
      chatBotThreadProjectTitle({ title: "No project", workspaceRoot: scratchRoot }, scratchRoot),
    ).toBe("No project");
    expect(
      chatBotThreadProjectTitle({ title: "Payments", workspaceRoot: "/src/payments" }, scratchRoot),
    ).toBe("Payments");
    expect(chatBotThreadProjectTitle(undefined, scratchRoot)).toBe("");
  });

  it("joins only the parts that are known", () => {
    expect(chatBotThreadRowDetail("Payments", "thread_shared")).toBe("Payments · Shared");
    expect(chatBotThreadRowDetail("", "thread_shared")).toBe("Shared");
    expect(chatBotThreadRowDetail("Payments", null)).toBe("Payments");
    expect(chatBotThreadRowDetail("", null)).toBe("");
  });
});
