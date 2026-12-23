import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  type FwaiThreadCopyClient,
  fwaiThreadCopyTargets,
  runFwaiThreadCopyClientAction,
} from "./fwaiThreadCopyAction.ts";
import { ThreadCopyFailure, type ThreadCopyRequest } from "./fwaiThreadCopy.ts";
import type { EnvironmentProject } from "./models.ts";

const laptop = EnvironmentId.make("environment:laptop");
const cloud = EnvironmentId.make("environment:cloud");
const shop = ProjectId.make("project:shop");

const project = (
  environmentId: EnvironmentId,
  id: string,
  patch: {
    readonly repository?: string;
    readonly isScratch?: true;
    readonly archivedAt?: string;
  } = {},
): EnvironmentProject =>
  ({
    environmentId,
    id: ProjectId.make(id),
    title: id,
    archivedAt: patch.archivedAt ?? null,
    repositoryIdentity: { canonicalKey: patch.repository ?? "github.com/acme/shop" },
    ...(patch.isScratch ? { isScratch: true } : {}),
  }) as unknown as EnvironmentProject;

const PROJECTS = [
  project(laptop, "project:shop"),
  project(cloud, "project:cloud-shop"),
  project(cloud, "project:docs", { repository: "github.com/acme/docs" }),
  project(cloud, "project:scratch", { isScratch: true }),
  project(cloud, "project:old", { archivedAt: "2026-01-01T00:00:00.000Z" }),
];

const fakeClient = (patch: Partial<FwaiThreadCopyClient> = {}) => {
  const copies: Array<ThreadCopyRequest> = [];
  const client: FwaiThreadCopyClient = {
    targets: (source) => (source === laptop ? [cloud] : []),
    label: (id) => (id === cloud ? "Cloud" : null),
    projects: () => PROJECTS,
    canCopyCode: () => true,
    copy: async (request) => {
      copies.push(request);
      return { threadId: ThreadId.make("thread:copied"), codeSkipped: false };
    },
    ...patch,
  };
  return { client, copies };
};

const copyRequest = (patch: Partial<Parameters<typeof runFwaiThreadCopyClientAction>[2]> = {}) => ({
  threadId: ThreadId.make("thread:1"),
  sourceProjectId: shop,
  targetEnvironmentId: cloud,
  projectId: ProjectId.make("project:cloud-shop"),
  withCode: true,
  copyId: "copy-1",
  ...patch,
});

describe("fwaiThreadCopyTargets", () => {
  it("lists the dialog's targets and projects, code only into the same repository", () => {
    expect(fwaiThreadCopyTargets(fakeClient().client, laptop, shop)).toEqual([
      {
        environmentId: cloud,
        label: "Cloud",
        projects: [
          { projectId: "project:cloud-shop", title: "project:cloud-shop", withCode: true },
          { projectId: "project:docs", title: "project:docs", withCode: false },
        ],
      },
    ]);
    // An app that may not move code between them copies the conversation only.
    const noCode = fakeClient({ canCopyCode: () => false }).client;
    expect(fwaiThreadCopyTargets(noCode, laptop, shop)[0]?.projects[0]?.withCode).toBe(false);
  });
});

describe("runFwaiThreadCopyClientAction", () => {
  it("copies as the dialog does and answers the new thread", async () => {
    const { client, copies } = fakeClient();
    expect(await runFwaiThreadCopyClientAction(client, laptop, copyRequest())).toEqual({
      type: "ok",
      result: { action: "thread_copy", threadId: "thread:copied" },
    });
    expect(copies).toEqual([
      {
        source: { environmentId: laptop, threadId: "thread:1" },
        targetEnvironmentId: cloud,
        projectId: "project:cloud-shop",
        withCode: true,
        copyId: "copy-1",
      },
    ]);
  });

  it("refuses what the dialog would not offer, and nothing is copied", async () => {
    const { client, copies } = fakeClient();
    for (const request of [
      copyRequest({ targetEnvironmentId: EnvironmentId.make("environment:someone-else") }),
      copyRequest({ projectId: ProjectId.make("project:scratch") }),
      copyRequest({ projectId: ProjectId.make("project:docs") }),
    ]) {
      expect(await runFwaiThreadCopyClientAction(client, laptop, request)).toMatchObject({
        type: "error",
      });
    }
    expect(copies).toEqual([]);
    // The conversation alone may go into another repository's project.
    expect(
      await runFwaiThreadCopyClientAction(
        client,
        laptop,
        copyRequest({ projectId: ProjectId.make("project:docs"), withCode: false }),
      ),
    ).toMatchObject({ type: "ok" });
  });

  it("answers a failed copy with the dialog's message", async () => {
    const { client } = fakeClient({
      copy: async () => {
        throw new ThreadCopyFailure({ reason: "bundle_too_large" });
      },
    });
    expect(await runFwaiThreadCopyClientAction(client, laptop, copyRequest())).toEqual({
      type: "error",
      message: "The code changes are too large to copy.",
    });
  });
});
