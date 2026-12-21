import * as Layer from "effect/Layer";

import * as IssueTrackerConnections from "../../src/issue/IssueTrackerConnections.ts";
import * as IssueTrackerRegistry from "../../src/issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../../src/persistence/IssueTrackerBindings.ts";
import * as HandoffImport from "../../src/peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../../src/peer/handoff/ThreadHandoff.ts";
import * as SourceControlProviderRegistry from "../../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlSignIn from "../../src/sourceControl/SourceControlSignIn.ts";
import * as ThreadShareService from "../../src/threadShare/ThreadShareService.ts";
import * as VaultEntrySync from "../../src/vault/sync/VaultEntrySync.ts";
import * as VaultSyncKeys from "../../src/vault/sync/VaultSyncKeys.ts";
import * as VaultService from "../../src/vault/VaultService.ts";

const layerVaultSyncAndSignInUnused = Layer.mergeAll(
  Layer.mock(VaultSyncKeys.VaultSyncKeys)({}),
  Layer.mock(VaultEntrySync.VaultEntrySync)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.succeed(IssueTrackerRegistry.IssueTrackerRegistry, IssueTrackerRegistry.fromTrackers([])),
  Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({}),
);

/** For tests that register every tool and call none of the vault or credentials tools. */
export const layerVaultAndCredentialsUnused = Layer.merge(
  layerVaultSyncAndSignInUnused,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({}),
);

/**
 * fwai: the vault and sharing services fwai's MCP tools declare, for upstream's toolkit tests;
 * the runtime harness provides the other fwai services. These tests exercise upstream's tools only.
 */
export const layer = Layer.mergeAll(
  Layer.mock(VaultService.VaultService)({}),
  Layer.mock(ThreadShareService.ThreadShareService)({}),
  layerVaultSyncAndSignInUnused,
);

/** For fwai toolkit tests that never move a thread: the handoff services its tools declare. */
export const layerUnused = Layer.merge(
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
);
