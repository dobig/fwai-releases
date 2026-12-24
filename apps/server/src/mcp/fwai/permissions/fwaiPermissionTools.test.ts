// fwai: the clients' permission → tools map (`FWAI_PERMISSION_TOOLS` in contracts) is generated
// from the server's table so clients never import it. Regenerate after changing the table, from
// the repo root:
//   FWAI_WRITE_PERMISSION_TOOLS=1 vp test run apps/server/src/mcp/fwai/permissions/fwaiPermissionTools.test.ts
//   vp fmt packages/contracts/src/fwai/permissionTools.ts
// oxlint-disable effecttsgo/node-builtin-import -- regenerating writes the generated source file.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import {
  FWAI_PERMISSION_IDS,
  FWAI_PERMISSION_TOOLS,
  type FwaiPermissionId,
} from "@t3tools/contracts";
import { agentMcpToolName } from "@t3tools/shared/fwaiMcpNames";
import { expect, it } from "vite-plus/test";

import { TOOL_PERMISSIONS, toolRulePermissions } from "./toolPermissions.ts";

const derived = (): Record<string, ReadonlyArray<string>> => {
  const tools = new Map<FwaiPermissionId, Set<string>>();
  for (const [name, rule] of Object.entries(TOOL_PERMISSIONS)) {
    if (rule.outsideIam === true) continue;
    for (const id of toolRulePermissions(rule)) {
      const set = tools.get(id) ?? new Set<string>();
      set.add(agentMcpToolName(name));
      tools.set(id, set);
    }
  }
  return Object.fromEntries(
    FWAI_PERMISSION_IDS.filter((id) => tools.has(id)).map((id) => [id, [...tools.get(id)!].sort()]),
  );
};

const render = (map: Record<string, ReadonlyArray<string>>) =>
  [
    "// fwai: generated from apps/server/src/mcp/fwai/permissions/toolPermissions.ts by",
    "// fwaiPermissionTools.test.ts there; do not edit by hand. Each permission's tools, by the names",
    "// agents see, so the permission editors find a permission by a tool that needs it.",
    'import type { FwaiPermissionId } from "./permissions.ts";',
    "",
    "export const FWAI_PERMISSION_TOOLS: Readonly<",
    "  Partial<Record<FwaiPermissionId, ReadonlyArray<string>>>",
    "> = {",
    ...Object.entries(map).flatMap(([id, tools]) => [
      `  "${id}": [`,
      ...tools.map((tool) => `    "${tool}",`),
      "  ],",
    ]),
    "};",
    "",
  ].join("\n");

it("matches the server's tool table", () => {
  const expected = derived();
  if (process.env.FWAI_WRITE_PERMISSION_TOOLS === "1") {
    NodeFS.writeFileSync(
      NodeURL.fileURLToPath(
        new URL(
          "../../../../../../packages/contracts/src/fwai/permissionTools.ts",
          import.meta.url,
        ),
      ),
      render(expected),
    );
    return;
  }
  expect(FWAI_PERMISSION_TOOLS).toEqual(expected);
});

it("finds the theme tool under the environment's preferences", () => {
  expect(FWAI_PERMISSION_TOOLS["fwai.environment.configure"]).toContain("fwai_code_theme_set");
});
