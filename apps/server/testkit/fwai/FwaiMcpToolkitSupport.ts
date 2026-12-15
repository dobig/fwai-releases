import * as Layer from "effect/Layer";

import * as HandoffImport from "../../src/peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../../src/peer/handoff/ThreadHandoff.ts";
import * as ThreadShareService from "../../src/threadShare/ThreadShareService.ts";
import * as VaultService from "../../src/vault/VaultService.ts";

/**
 * fwai: the vault and sharing services fwai's MCP tools declare, for upstream's toolkit tests;
 * the runtime harness provides the other fwai services. These tests exercise upstream's tools only.
 */
export const layer = Layer.merge(
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
);

/** For fwai toolkit tests that never move a thread: the handoff services its tools declare. */
export const layerUnused = Layer.merge(
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
);
