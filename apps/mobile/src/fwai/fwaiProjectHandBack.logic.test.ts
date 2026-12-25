import type { NavigationState, ParamListBase } from "@react-navigation/native";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { startProjectHandBack, takeProjectHandBack } from "./fwaiProjectHandBack.logic";

const env = EnvironmentId.make("env-1");
const project = { environmentId: env, projectId: ProjectId.make("p1") };

const stackOf = (keys: ReadonlyArray<string>): NavigationState<ParamListBase> =>
  ({
    index: keys.length - 1,
    routes: keys.map((key) => ({ key, name: key })),
  }) as unknown as NavigationState<ParamListBase>;

describe("takeProjectHandBack", () => {
  it("hands the project back once and returns to the asking screen", () => {
    const onProject = vi.fn();
    startProjectHandBack({ routeKey: "add-bot", environmentId: env, onProject });
    const stack = stackOf(["chat", "add-bot", "add-project", "add-project-new"]);

    expect(takeProjectHandBack(stack, project)).toBe(2);
    expect(onProject).toHaveBeenCalledWith(project.projectId);
    // A later add-project flow opens a new task as usual.
    expect(takeProjectHandBack(stackOf(["chat", "add-bot", "add-project"]), project)).toBeNull();
  });

  it("serves no flow once the asking screen is on top again", () => {
    const onProject = vi.fn();
    startProjectHandBack({ routeKey: "add-bot", environmentId: env, onProject });
    expect(takeProjectHandBack(stackOf(["chat", "add-bot"]), project)).toBeNull();

    const release = startProjectHandBack({ routeKey: "add-bot", environmentId: env, onProject });
    release();
    expect(takeProjectHandBack(stackOf(["chat", "add-bot", "add-project"]), project)).toBeNull();
    expect(onProject).not.toHaveBeenCalled();
  });

  it("returns without a project of another environment", () => {
    const onProject = vi.fn();
    startProjectHandBack({ routeKey: "add-bot", environmentId: env, onProject });
    const elsewhere = { ...project, environmentId: EnvironmentId.make("env-2") };

    expect(takeProjectHandBack(stackOf(["add-bot", "add-project"]), elsewhere)).toBe(1);
    expect(onProject).not.toHaveBeenCalled();
  });
});
