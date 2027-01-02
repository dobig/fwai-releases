// fwai: which plugin review cards a thread shows above its composer. A card stands for a plugin
// whose waiting revision is the one a `create_or_update` call in this thread staged; the plugin
// subscription moves on when the revision is approved, discarded or replaced, and the card goes.
import {
  type FwaiPluginStageCall,
  fwaiPluginReviewCards,
  fwaiPluginStagedRevision,
} from "@t3tools/client-runtime/fwai/plugins/reviewCards";
import type { FwaiPluginSummary } from "@t3tools/contracts";

const NONE: ReadonlyArray<FwaiPluginSummary> = [];

export function fwaiThreadPluginReviewCards(input: {
  /** A shared environment's plugins are its owner's: never carded. */
  readonly sharedEnvironment: boolean;
  /** The environment's plugins, null until it answers or while Labs → Plugins is off. */
  readonly plugins: () => ReadonlyArray<FwaiPluginSummary> | null;
  readonly calls: () => ReadonlyArray<FwaiPluginStageCall>;
  /** The call's full result, fetched on demand when the wire withheld it; undefined until then. */
  readonly fullOutput: (call: FwaiPluginStageCall) => unknown;
}): ReadonlyArray<FwaiPluginSummary> {
  if (input.sharedEnvironment) return NONE;
  const waiting = (input.plugins() ?? []).filter((plugin) => plugin.pendingRevision !== null);
  // Nothing waits, so no call's result is read.
  if (waiting.length === 0) return NONE;
  const staged = input.calls().flatMap((call) => {
    const inline = fwaiPluginStagedRevision(call.output);
    if (inline !== null || !call.outputOmitted) return inline === null ? [] : [inline];
    const fetched = fwaiPluginStagedRevision(input.fullOutput(call));
    return fetched === null ? [] : [fetched];
  });
  const cards = fwaiPluginReviewCards(waiting, staged);
  return cards.length === 0 ? NONE : cards;
}
