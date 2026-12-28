import { expect, it } from "@effect/vitest";
import { type AuthAccountPrincipal, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { fwaiServerConfigFields } from "../fwai/cliDownloadSource/fwaiServerConfig.ts";
import { PersonalAgentService } from "./PersonalAgentService.ts";

it.effect("names the agent's project to the owner, never to a collaborator", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("agent-project");
    const service = {
      getState: Effect.succeed({ projectId }),
    } as unknown as PersonalAgentService["Service"];
    const fields = (principal?: AuthAccountPrincipal) =>
      fwaiServerConfigFields({ principal }).pipe(
        Effect.provideService(PersonalAgentService, service),
      );
    const account = { accountId: "bob" } as AuthAccountPrincipal;
    expect(yield* fields()).toEqual({ fwaiPersonalAgentProjectId: projectId });
    expect(yield* fields(account)).toEqual({ fwaiPersonalAgentProjectId: projectId });
    expect(yield* fields({ ...account, shareIds: [] })).toEqual({});
  }),
);
