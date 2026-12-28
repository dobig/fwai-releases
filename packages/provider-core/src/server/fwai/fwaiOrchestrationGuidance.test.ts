import { assert, describe, it } from "@effect/vitest";

import { t3CodeOrchestrationSections } from "../orchestrationInstructions.ts";
import {
  FWAI_DELEGATE_LONG_WORK_LINE,
  FWAI_INLINE_OPTIONS_SECTION,
  FWAI_NATIVE_SUBAGENT_LINE,
  FWAI_PLUGINS_LINE,
  FWAI_SCHEDULING_LINE,
  FWAI_SECRET_SENTENCE,
} from "./fwaiOrchestrationGuidance.ts";

describe("fwai orchestration guidance", () => {
  it("replaces upstream's native-first subagent rule and adds delegation and scheduling", () => {
    const [orchestration] = t3CodeOrchestrationSections(true);
    assert.include(orchestration, FWAI_NATIVE_SUBAGENT_LINE);
    assert.include(orchestration, FWAI_DELEGATE_LONG_WORK_LINE);
    assert.include(orchestration, FWAI_SCHEDULING_LINE);
    assert.notInclude(orchestration, "use your native tool when the child uses your provider");
    assert.notInclude(orchestration, "never a background `Agent`");
    assert.include(orchestration, "Workflow only when asked.");
    assert.include(orchestration, "As a subagent or child, do the work yourself.");
  });

  it("keeps the delegate-only rule where native subagents are off, and still adds fwai's lines", () => {
    const [orchestration] = t3CodeOrchestrationSections(false);
    assert.include(orchestration, "Use `delegate_task` for subagents, including when the child");
    assert.notInclude(orchestration, FWAI_NATIVE_SUBAGENT_LINE);
    assert.include(orchestration, FWAI_DELEGATE_LONG_WORK_LINE);
    assert.include(orchestration, FWAI_SCHEDULING_LINE);
  });

  it("points timed work at schedule_task, not the provider's scheduler", () => {
    for (const tool of ["`schedule_task`", "`CronCreate`", "`RemoteTrigger`", "`/loop`"]) {
      assert.include(FWAI_SCHEDULING_LINE, tool);
    }
  });

  it("sends a plugin request to the fwai plugin guide, under the agent-facing tool name", () => {
    for (const native of [true, false]) {
      const [orchestration] = t3CodeOrchestrationSections(native);
      assert.include(orchestration, FWAI_PLUGINS_LINE.split("`")[0]);
      assert.include(orchestration, "`fwai_code_plugins` `guide`");
    }
  });

  // A silent no-op after an upstream rewording would put the chat ask back.
  it("sends agents to the vault before a request_secret card", () => {
    for (const native of [true, false]) {
      const text = t3CodeOrchestrationSections(native).join("\n");
      assert.include(text, FWAI_SECRET_SENTENCE);
      assert.notInclude(text, "only the user can give");
    }
  });

  // Every provider reads these sections; a silent no-op after an upstream rewording would bring
  // back the duplicate question card.
  it("tells every provider to offer a reply's choices as options blocks, once", () => {
    for (const native of [true, false]) {
      const text = t3CodeOrchestrationSections(native).join("\n");
      assert.strictEqual(text.split(FWAI_INLINE_OPTIONS_SECTION).length, 2);
    }
  });

  it("keeps every section under Codex's 4,000-byte entry limit", () => {
    for (const native of [true, false]) {
      for (const section of t3CodeOrchestrationSections(native)) {
        assert.isBelow(Buffer.byteLength(section), 4000);
      }
    }
  });
});
