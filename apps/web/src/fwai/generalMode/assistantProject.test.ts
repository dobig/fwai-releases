import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import type { M } from "gt-react";
import { expect, it } from "vite-plus/test";

import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { assistantProjectKeysAtom, assistantProjectTitle } from "./assistantProject";
import { isAssistantProject } from "./assistantProjectKeys";

it("translates only the assistant's own project, not another with the same title", () => {
  const environmentId = EnvironmentId.make("env");
  const title = (id: string, name = "Personal agent") =>
    assistantProjectTitle(
      name,
      { environmentId, id: ProjectId.make(id) },
      new Set(["env:assistant"]),
      (() => "translated") as M,
    );
  expect(title("assistant")).toBe("translated");
  expect(title("mine")).toBe("Personal agent");
  expect(title("assistant", "Renamed")).toBe("Renamed");
});

it.each([
  ["its window", [{ id: "personal-agent-0b0e7b1c-1111-4222-8333-444455556666" }], {}],
  ["the server, once its window is gone", [], { fwaiPersonalAgentProjectId: "assistant" }],
])("knows the assistant's project by %s, with no agent on", (_by, windows, config) => {
  const environmentId = EnvironmentId.make("env");
  // Its approved work and a user's own chat may be in any project.
  const others = [{ id: "personal-agent-work-1" }, { id: "personal-agent-mine" }];
  const registry = AtomRegistry.make({
    initialValues: [
      [
        environmentThreadShells.quietThreadShellsAtom,
        [
          ...windows.map((thread) => ({ ...thread, environmentId, projectId: "assistant" })),
          ...others.map((thread) => ({ ...thread, environmentId, projectId: "mine" })),
        ],
      ],
      [environmentServerConfigsAtom, new Map([[environmentId, config]])],
    ],
  });
  const keys = registry.get(assistantProjectKeysAtom);
  expect(isAssistantProject({ environmentId, id: ProjectId.make("assistant") }, keys)).toBe(true);
  expect(isAssistantProject({ environmentId, id: ProjectId.make("mine") }, keys)).toBe(false);
});
