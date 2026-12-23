import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { threadKey } from "../../state/entities.ts";
import type { EnvironmentProject } from "../../state/models.ts";
import { v2Project } from "../../state/orchestrationV2TestFixtures.ts";
import type { FocusEnvironment, FocusTask } from "./focusClassify.ts";
import { focusProjectTargets, resolveFocusTarget } from "./focusTarget.ts";

const studio = EnvironmentId.make("studio");
const laptop = EnvironmentId.make("laptop");
const offline = EnvironmentId.make("build-box");
const environments: ReadonlyArray<FocusEnvironment> = [
  { environmentId: studio, name: "Mac Studio", connected: true },
  { environmentId: laptop, name: "MacBook Pro", connected: true },
  { environmentId: offline, name: "Build box", connected: false },
];

function project(environmentId: EnvironmentId, id: string, repository: string): EnvironmentProject {
  return {
    ...v2Project,
    environmentId,
    id: ProjectId.make(id),
    title: repository,
    repositoryIdentity: {
      canonicalKey: `github.com/dobig/${repository}`,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: repository },
    },
  };
}

const projects = [
  project(studio, "studio-fwai", "fwai_code"),
  project(studio, "studio-empty", "llm_gateway"),
  project(laptop, "laptop-fwai", "fwai_code"),
  project(offline, "offline-fwai", "fwai_code"),
];

function task(environmentId: EnvironmentId, id: string, projectId: string): FocusTask {
  const ref = { environmentId, threadId: ThreadId.make(id) };
  return {
    ref,
    key: threadKey(ref),
    title: id,
    projectId: ProjectId.make(projectId),
  };
}

const tasks = [task(studio, "a", "studio-fwai"), task(studio, "b", "studio-fwai")];
const context = { tasks, projects, environments };

describe("Focus input target", () => {
  it("cannot send without a target or to a disconnected computer", () => {
    expect(resolveFocusTarget(null, context)).toEqual({ kind: "none" });
    expect(
      resolveFocusTarget(
        { kind: "project", environmentId: offline, projectId: ProjectId.make("offline-fwai") },
        context,
      ),
    ).toEqual({ kind: "offline" });
  });

  it("sends to a task, starts one in an idle project, and asks when the project has tasks", () => {
    const ref = tasks[0]!.ref;
    expect(resolveFocusTarget({ kind: "task", ref }, context)).toEqual({ kind: "send", ref });
    const empty = { environmentId: studio, projectId: ProjectId.make("studio-empty") };
    expect(resolveFocusTarget({ kind: "project", ...empty }, context)).toEqual({
      kind: "newTask",
      ...empty,
    });
    const busy = { environmentId: studio, projectId: ProjectId.make("studio-fwai") };
    expect(resolveFocusTarget({ kind: "project", ...busy }, context)).toEqual({
      kind: "choose",
      candidates: tasks,
      newTask: busy,
    });
  });

  it("names the computer when one repository is on two of them", () => {
    expect(
      focusProjectTargets(projects, environments).map((target) => [
        target.projectId,
        target.environmentName,
      ]),
    ).toEqual([
      ["studio-fwai", "Mac Studio"],
      ["studio-empty", null],
      ["laptop-fwai", "MacBook Pro"],
    ]);
  });
});
