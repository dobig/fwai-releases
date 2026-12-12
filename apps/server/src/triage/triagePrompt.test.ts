// oxlint-disable effecttsgo/node-builtin-import -- reads the repository playbook synchronously to compare it with the bundled copy
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import { fwaiBrandCopy } from "../../../../scripts/lib/fwai-brand-copy.ts";

import { TRIAGE_PLAYBOOK } from "./triagePrompt.ts";

it("stays byte-identical to .github/triage/PLAYBOOK.md", () => {
  // Older releases fetch the repository playbook.
  const canonicalPath = NodePath.join(
    import.meta.dirname,
    "../../../../.github/triage/PLAYBOOK.md",
  );
  // fwai: the build brands the prompt's copy, not the repository file.
  assert.equal(
    TRIAGE_PLAYBOOK,
    fwaiBrandCopy(NodeFS.readFileSync(canonicalPath, "utf8"), { identity: true }),
  );
});
