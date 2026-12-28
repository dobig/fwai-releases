import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { PersonalAgentWorkspace } from "./PersonalAgentService.ts";
import * as Workspace from "./PersonalAgentWorkspace.ts";

it.effect.each([
  ["Personal agent", ["fwai Bot"]],
  ["fwai Bot", []],
  ["My helper", []],
] as const)("titles the agent's project fwai Bot when it was %s", ([title, updates]) => {
  const updated: Array<string | undefined> = [];
  return Effect.gen(function* () {
    yield* (yield* PersonalAgentWorkspace).nameProject(ProjectId.make("agent-project"));
    expect(updated).toEqual(updates);
  }).pipe(
    Effect.provide(
      Workspace.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.succeed(
              ManagedProjectFolders.ManagedProjectFolders,
              {} as ManagedProjectFolders.ManagedProjectFolders["Service"],
            ),
            Layer.succeed(ProjectStore.ProjectStoreV2, {
              get: () => Effect.succeedSome({ title }),
            } as unknown as ProjectStore.ProjectStoreV2["Service"]),
            Layer.succeed(ProjectService.ProjectService, {
              update: (input: { readonly title?: string }) =>
                Effect.sync(() => updated.push(input.title)),
            } as unknown as ProjectService.ProjectService["Service"]),
          ),
        ),
      ),
    ),
  );
});
