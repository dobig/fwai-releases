import type {
  FwaiPluginInspection,
  FwaiPluginManifest,
  FwaiPluginSummary,
  FwaiPluginTool,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  fwaiPluginApprovePendingInput,
  fwaiPluginReview,
  fwaiPluginReviewApproval,
  isFwaiPluginReviewOutdated,
} from "./review.ts";

const tool = (name: string, title?: string): FwaiPluginTool => ({
  name,
  ...(title === undefined ? {} : { title }),
  description: `Does ${name}.`,
  inputSchema: { type: "object" },
});

const manifest = (extra: Partial<FwaiPluginManifest> = {}): FwaiPluginManifest =>
  ({
    id: "todo",
    name: "Todo",
    version: "1.0.0",
    entry: "index.html",
    permissions: ["storage:kv"],
    ...extra,
  }) as FwaiPluginManifest;

const installed = (active: FwaiPluginManifest): FwaiPluginSummary =>
  ({
    id: "todo",
    sourceKind: "agent",
    sourceRef: null,
    enabled: true,
    activeRevision: "rev-1",
    manifest: active,
    approvedPermissions: active.permissions,
    approvedCsp: null,
    pendingRevision: "rev-2",
    pendingManifest: null,
    kvSeq: 4,
    integrityError: null,
    installedAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
  }) as FwaiPluginSummary;

const inspection = (
  next: FwaiPluginManifest,
  extra: Partial<FwaiPluginInspection> = {},
): FwaiPluginInspection => ({
  contentRevision: "rev-2",
  manifest: next,
  existingPlugin: null,
  permissionDiff: { added: [], removed: [] },
  agentGuideDiff: { changed: false, before: null, after: null },
  kvSchemaDiff: { added: [], removed: [], changed: [] },
  incompatibleKvKeys: [],
  inspectedKvSeq: null,
  ...extra,
});

describe("fwaiPluginReview", () => {
  it("shows a first install's permissions, warnings, domains, tools and guide without marks", () => {
    const review = fwaiPluginReview(
      inspection(
        manifest({
          permissions: ["threads:read", "model:generate", "storage:kv"],
          csp: { connectDomains: ["https://api.example.com"] },
          agentGuide: "Use add_todo.",
          tools: [tool("add_todo", "Add a todo")],
          toolDomains: ["https://api.example.com"],
        }),
      ),
    );
    expect(review.update).toBe(false);
    expect(review.permissions.map((entry) => entry.added)).toEqual([false, false, false]);
    expect(review.readsThreads && review.usesModel).toBe(true);
    expect(review.cspDomains).toEqual([
      { kind: "connectDomains", list: ["https://api.example.com"] },
    ]);
    expect(review.toolMarks).toBeNull();
    expect(review.toolDomains).toEqual([{ domain: "https://api.example.com", added: false }]);
    expect(review.toolsSendStoredData).toBe(true);
    expect(review.agentGuide).toEqual({ _tag: "text", text: "Use add_todo." });
    expect(review.storedKeys).toBeNull();
    expect(fwaiPluginReviewApproval(inspection(manifest({ tools: [tool("a")] })), "keep")).toEqual({
      reviewedTools: true,
    });
  });

  it("marks what an update adds and lists what it drops", () => {
    const before = manifest({
      permissions: ["storage:kv", "environment:read"],
      tools: [tool("add_todo"), tool("old_tool", "Old tool"), tool("list_todos")],
      toolDomains: ["https://old.example.com"],
    });
    const review = fwaiPluginReview(
      inspection(
        manifest({
          version: "2.0.0",
          permissions: ["storage:kv", "threads:read"],
          tools: [tool("add_todo"), tool("list_todos"), tool("share")],
          toolDomains: ["https://api.example.com"],
          agentGuide: "New guide",
        }),
        {
          existingPlugin: installed(before),
          permissionDiff: { added: ["threads:read"], removed: ["environment:read"] },
          agentGuideDiff: { changed: true, before: "Old guide", after: "New guide" },
          kvSchemaDiff: { added: ["shares"], removed: [], changed: ["todos"] },
          toolsDiff: {
            added: ["share"],
            removed: ["old_tool"],
            changed: ["list_todos"],
            codeChanged: true,
          },
          toolDomainsDiff: {
            added: ["https://api.example.com"],
            removed: ["https://old.example.com"],
          },
        },
      ),
    );
    expect(review.update).toBe(true);
    expect(review.permissions).toEqual([
      { permission: "storage:kv", added: false },
      { permission: "threads:read", added: true },
    ]);
    expect(review.removedPermissions).toEqual(["environment:read"]);
    expect(review.toolMarks).toEqual({ added: ["share"], changed: ["list_todos"] });
    expect(review.toolsCodeChanged).toBe(true);
    expect(review.removedTools).toEqual(["Old tool (old_tool)"]);
    expect(review.toolDomains).toEqual([{ domain: "https://api.example.com", added: true }]);
    expect(review.removedToolDomains).toEqual(["https://old.example.com"]);
    expect(review.agentGuide).toEqual({ _tag: "diff", before: "Old guide", after: "New guide" });
    expect(review.storedKeys).toEqual({ added: ["shares"], removed: [], changed: ["todos"] });
  });

  it("reviews an update from a server that sends no tool diffs", () => {
    const before = manifest({ tools: [tool("add_todo")], toolDomains: ["https://a.example.com"] });
    const review = fwaiPluginReview(
      inspection(
        manifest({
          version: "1.1.0",
          tools: [tool("add_todo"), tool("share")],
          toolDomains: ["https://a.example.com"],
        }),
        { existingPlugin: installed(before) },
      ),
    );
    expect(review.update).toBe(true);
    expect(review.tools.map((entry) => entry.name)).toEqual(["add_todo", "share"]);
    expect(review.toolMarks).toBeNull();
    expect(review.toolsCodeChanged).toBe(false);
    expect(review.removedTools).toEqual([]);
    expect(review.toolDomains).toEqual([{ domain: "https://a.example.com", added: false }]);
    expect(review.removedToolDomains).toEqual([]);
  });

  it("treats an agent's first revision waiting for review as an install", () => {
    const pending = { ...installed(manifest()), activeRevision: null, manifest: null };
    expect(fwaiPluginReview(inspection(manifest(), { existingPlugin: pending })).update).toBe(
      false,
    );
  });
});

describe("fwaiPluginReviewApproval", () => {
  const incompatible = inspection(manifest({ tools: [tool("a")] }), {
    incompatibleKvKeys: ["todos"],
    inspectedKvSeq: 7,
  });

  it("keeps incompatible data unless the owner chose to delete it", () => {
    expect(fwaiPluginReviewApproval(incompatible, "keep")).toEqual({
      incompatibleKvAction: "keep",
      reviewedTools: true,
    });
  });

  it("deletes only the data read at the sequence the owner saw", () => {
    expect(fwaiPluginApprovePendingInput("todo", incompatible, "delete_incompatible")).toEqual({
      pluginId: "todo",
      expectedRevision: "rev-2",
      incompatibleKvAction: "delete_incompatible",
      expectedKvSeq: 7,
      reviewedTools: true,
    });
    const unread = { ...incompatible, inspectedKvSeq: null };
    expect(fwaiPluginReview(unread).incompatibleData).toEqual({
      keys: ["todos"],
      canDelete: false,
    });
    expect(fwaiPluginReviewApproval(unread, "delete_incompatible")).toEqual({
      incompatibleKvAction: "keep",
      reviewedTools: true,
    });
  });

  it("sends nothing extra for a plugin without tools or incompatible data", () => {
    expect(fwaiPluginReviewApproval(inspection(manifest()), "delete_incompatible")).toEqual({});
  });

  it("asks for a new review when the revision or its data moved on", () => {
    expect(isFwaiPluginReviewOutdated({ _tag: "FwaiPluginError", code: "revision_mismatch" })).toBe(
      true,
    );
    expect(isFwaiPluginReviewOutdated({ _tag: "FwaiPluginError", code: "kv_seq_mismatch" })).toBe(
      true,
    );
    expect(isFwaiPluginReviewOutdated({ _tag: "FwaiPluginError", code: "not_found" })).toBe(false);
  });
});
